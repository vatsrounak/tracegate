/**
 * Server boundary tests T12-T16 (docs: .kiro/specs/tracegate/design.md section 6), run against the
 * in-memory Jira / Confluence / Teamwork Graph / KVS in `fakes.ts`. They drive the real resolvers' RPC
 * layer (`createRpc`), the real workflow validator, the real Rovo actions and the real seeder.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { draftRemediationWith, explainWith } from '../../src/rovo/actions';
import { beginReset } from '../../src/core/lifecycle';
import type { Deps } from '../../src/server/deps';
import { evaluateIssue } from '../../src/server/evaluation';
import { createRpc, type Rpc } from '../../src/server/rpc';
import { SOP_BASE_TITLE } from '../../src/server/sop';
import { validateWith } from '../../src/server/validator';
import type { PanelModel, RpcResult, SetupModel } from '../../src/shared/contracts';
import { fetchValidatorAri } from '../../src/server/jira-setup';
import { World, actorFor, loadDocOf, makeDeps } from './fakes';

let seq = 0;
const uid = () => `req-${++seq}`;

function data<T>(r: RpcResult<T>): T {
  if (!r.ok) throw new Error(`rpc failed: ${r.error}`);
  return r.data;
}

const counts = (w: World) => ({
  projects: w.projects.size,
  issues: w.issues.length,
  pages: w.pages.size,
  workflows: w.workflows.length,
  links: [...w.remoteLinks.values()].flat().length,
  statuses: w.statuses.length,
});

async function seedToReady(rpc: Rpc, world: World, over: { spaceId?: string; projectKey?: string } = {}): Promise<SetupModel> {
  const admin = actorFor(world);
  let m = data(await rpc.seed(admin, { requestId: 'seed-1', spaceId: over.spaceId ?? '100', ...(over.projectKey ? { projectKey: over.projectKey } : {}) }));
  for (let i = 0; i < 40 && m.phase !== 'READY'; i++) {
    const r = await rpc.resume(admin, { requestId: uid() });
    m = data(r);
    if (m.phase === 'SEEDING' && m.instructions.includes('Last problem')) break;
  }
  return m;
}

async function setup(over: Partial<Deps> = {}) {
  const world = new World();
  const deps = makeDeps(world, over);
  const rpc = createRpc(deps);
  const model = await seedToReady(rpc, world);
  expect(model.phase).toBe('READY');
  const doc = await loadDocOf(deps, world);
  const changeKey = doc.scenario.resources.changeKey!;
  const issue = world.issue(changeKey);
  const actor = actorFor(world, issue);
  world.validator = async (i) => {
    const r = await validateWith(deps, {
      issue: { id: i.id, key: i.key },
      context: { cloudId: world.cloudId },
      user: { accountId: world.judge },
      transition: { from: { id: '1' }, to: { id: '2' } },
    });
    return r.result ? { result: true } : { result: false, errorMessage: r.errorMessage };
  };
  return { world, deps, rpc, actor, issue, changeKey, pageId: doc.scenario.resources.pageId! };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const panel = async (c: Ctx): Promise<PanelModel> => data(await c.rpc.getPanel(c.actor, {}));

async function verify(c: Ctx, p?: PanelModel) {
  const cur = p ?? (await panel(c));
  return c.rpc.runVerification(c.actor, { requestId: uid(), generation: cur.generation, expectedSeq: cur.ledgerSeq });
}

async function attest(c: Ctx, decision: 'UPDATED' | 'NO_CHANGE_NEEDED' = 'NO_CHANGE_NEEDED', actor = c.actor, p?: PanelModel) {
  const cur = p ?? (await panel(c));
  return c.rpc.attest(actor, {
    requestId: uid(),
    generation: cur.generation,
    expectedSeq: cur.ledgerSeq,
    displayedReqRev: cur.requirement!.rev,
    displayedPageId: cur.page!.pageId,
    displayedPageVersion: cur.page!.version,
    decision,
    rationale: 'Reviewed against Rev 4: SOP wording is unaffected.',
  });
}

const resetCmd = (p: PanelModel) => ({ requestId: uid(), generation: p.generation, expectedSeq: p.ledgerSeq });

describe('seeded scenario (first seed)', () => {
  it('creates the change, requirement Rev 4, test Rev 3, an SOP owned by the judge at v7 and one controlled link', async () => {
    const c = await setup();
    const doc = await loadDocOf(c.deps, c.world);
    const page = c.world.pages.get(c.pageId)!;
    expect(counts(c.world)).toEqual({ projects: 1, issues: 3, pages: 1, workflows: 1, links: 1, statuses: 2 });
    expect(page.ownerId).toBe(c.world.judge); // created asUser
    expect(page.version).toBe(7);
    expect(doc.scenario.resources.baselineReviewedVersion).toBe(6);
    expect(doc.scenario.generation).toBe(1);
    const req = c.world.issues.find((i) => i.id === doc.scenario.resources.requirementId)!;
    expect((req.props['tracegate.revision'] as { rev: number }).rev).toBe(4);
    expect(c.world.statusName(c.issue)).toBe('In Review');
    const links = [...c.world.remoteLinks.values()].flat();
    expect(links[0]!.relationship).toBe('TraceGate SOP');
    const p = await panel(c);
    expect(p.evaluation.primary).toBe('BLOCKED_STALE_VERIFICATION');
    expect(p.evaluation.findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
    expect(p.graph.ok && p.graph.value.mode).toBe('TEAMWORK_GRAPH');
    expect(p.page?.version).toBe(7);
  });

  it('lists spaces for the Setup dropdown before seeding', async () => {
    const world = new World();
    const rpc = createRpc(makeDeps(world));
    const m = data(await rpc.getSetup(actorFor(world), {}));
    expect(m.phase).toBe('EMPTY');
    expect(m.spaces).toEqual([{ id: '100', key: 'ENG', name: 'Engineering' }]);
  });
});

describe('T12 duplicate seed click / retried requestId', () => {
  it('is idempotent and creates exactly one scenario', async () => {
    const c = await setup();
    const before = counts(c.world);
    const admin = actorFor(c.world);
    const replay = await c.rpc.seed(admin, { requestId: 'seed-1', spaceId: '100' });
    const freshId = await c.rpc.seed(admin, { requestId: 'seed-2', spaceId: '100' });
    expect(replay.ok && freshId.ok).toBe(true);
    expect(counts(c.world)).toEqual(before);
  });

  it('rejects the same requestId with a different payload', async () => {
    const c = await setup();
    const r = await c.rpc.seed(actorFor(c.world), { requestId: 'seed-1', spaceId: '999' });
    expect(r).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('two simultaneous first clicks run the seed once', async () => {
    const world = new World();
    const rpc = createRpc(makeDeps(world));
    const admin = actorFor(world);
    await Promise.all([rpc.seed(admin, { requestId: 'a', spaceId: '100' }), rpc.seed(admin, { requestId: 'a', spaceId: '100' })]);
    for (let i = 0; i < 5; i++) await rpc.resume(admin, { requestId: uid() });
    expect(counts(world)).toMatchObject({ projects: 1, issues: 3, pages: 1, links: 1 });
  });

  it('rejects malformed payloads', async () => {
    const world = new World();
    const rpc = createRpc(makeDeps(world));
    const admin = actorFor(world);
    expect(await rpc.seed(admin, { requestId: '', spaceId: '100' })).toMatchObject({ ok: false, error: 'INVALID' });
    expect(await rpc.seed(admin, { requestId: 'x', spaceId: 'abc' })).toMatchObject({ ok: false, error: 'INVALID' });
    expect(await rpc.seed(admin, { requestId: 'x', spaceId: '1', projectKey: 'bad key' })).toMatchObject({ ok: false, error: 'INVALID' });
  });
});

describe('T14 interrupted seed is resumed without duplicates', () => {
  const finalCounts = { projects: 1, issues: 3, pages: 1, workflows: 1, links: 1, statuses: 2 };

  it('a failed page creation leaves SEEDING and resume completes it', async () => {
    const world = new World();
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    world.fault(/^POST \/wiki\/api\/v2\/pages$/, { status: 500 });
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect(first.instructions).toContain('Last problem');
    expect(world.pages.size).toBe(0);
    const done = await seedToReady(rpc, world);
    expect(done.phase).toBe('READY');
    expect(counts(world)).toEqual(finalCounts);
  });

  it('a lost save after creating an issue is reconciled by its marker label', async () => {
    const world = new World();
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    const real = deps.store.save;
    let armed = true;
    deps.store.save = async (c, d, e) => {
      if (armed && d.scenario.step === 'issue:change') {
        armed = false;
        return { ok: false, cause: 'UPSTREAM' };
      }
      return real(c, d, e);
    };
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect(world.issues).toHaveLength(1);
    expect((await seedToReady(rpc, world)).phase).toBe('READY');
    expect(counts(world)).toEqual(finalCounts);
  });

  it('running out of the per-invocation time budget resumes cleanly, step by step', async () => {
    const world = new World();
    let t = 0;
    const deps = makeDeps(world, { nowMs: () => (t += 2000), seedBudgetMs: 5000 });
    const rpc = createRpc(deps);
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect((await seedToReady(rpc, world)).phase).toBe('READY');
    expect(counts(world)).toEqual(finalCounts);
  });

  it('an existing project TraceGate does not own is refused before any state is saved', async () => {
    const world = new World();
    world.projects.set('TGDEMO', { id: '5', key: 'TGDEMO', style: 'next-gen' });
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    const r = await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' });
    expect(r).toMatchObject({ ok: false, error: 'INVALID', reason: 'PROJECT_KEY_IN_USE' });
    expect(world.issues).toHaveLength(0);
    expect(deps.store.raw(world.cloudId)).toBeUndefined();
  });
});
describe('solo judge: one account verifies, attests and approves', () => {
  it('title edit still blocks; Rev 4 run + owner attestation unblocks; native approve succeeds', async () => {
    const c = await setup();

    // The Confluence title edit (v7 -> v8) changes activity, not evidence.
    c.world.editPageTitle(c.pageId, 'SOP-042 Device Event Log Export (edited)');
    const edited = await panel(c);
    expect(edited.page?.version).toBe(8);
    expect(edited.page?.title).toContain('(edited)');
    expect(edited.evaluation.findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
    const blocked = await c.world.approve(c.changeKey);
    expect(blocked.status).toBe(400);
    expect(blocked.messages[0]).toMatch(/^TraceGate/);
    expect(c.world.statusName(c.issue)).toBe('In Review');

    const afterRun = data(await verify(c, edited));
    expect(afterRun.lastTest).toMatchObject({ result: 'PASS', reqRev: 4, buildId: 'DEMO-004', source: 'DEMO_RUNNER' });
    expect(afterRun.evaluation.findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_ATTESTATION']);
    expect(afterRun.canAttest).toBe(true);

    const done = data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, afterRun));
    expect(done.evaluation).toMatchObject({ primary: 'PASS', allow: true, findings: [] });
    expect(done.lastReview).toMatchObject({ reqRev: 4, pageVersion: 8, reviewerId: c.world.judge });

    expect((await c.world.approve(c.changeKey)).status).toBe(204);
    expect(c.world.statusName(c.issue)).toBe('Approved');
  });

  it('only the SOP owner can attest; UPDATED needs a version newer than the reviewed baseline', async () => {
    const c = await setup();
    const p0 = data(await verify(c));
    const other = { ...c.actor, accountId: 'acct-someone-else' };
    expect(await attest(c, 'NO_CHANGE_NEEDED', other, p0)).toMatchObject({ ok: false, error: 'DENIED' });
    // v7 > baseline 6, so UPDATED is valid on the seeded SOP.
    expect((await attest(c, 'UPDATED', c.actor, p0)).ok).toBe(true);
  });

  it('a second edit after a valid attestation invalidates it (v8 -> v9)', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    expect((await panel(c)).evaluation.allow).toBe(true);
    c.world.editPageTitle(c.pageId, 'Another edit');
    const stale = await panel(c);
    expect(stale.evaluation.primary).toBe('BLOCKED_STALE_ATTESTATION');
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
  });

  it('blank rationale and a stale displayed page version are refused', async () => {
    const c = await setup();
    const p = data(await verify(c));
    const base = { requestId: uid(), generation: p.generation, expectedSeq: p.ledgerSeq, displayedReqRev: 4, displayedPageId: c.pageId, displayedPageVersion: 7 };
    expect(await c.rpc.attest(c.actor, { ...base, decision: 'NO_CHANGE_NEEDED', rationale: '   ' })).toMatchObject({ ok: false, error: 'INVALID' });
    expect(await c.rpc.attest(c.actor, { ...base, requestId: uid(), displayedPageVersion: 6, decision: 'NO_CHANGE_NEEDED', rationale: 'ok' })).toMatchObject({ ok: false, error: 'CONFLICT' });
  });
});

describe('T13 stale commands, generation and sequence fencing', () => {
  it('a command from before a reset is rejected', async () => {
    const c = await setup();
    const p0 = await panel(c);
    data(await c.rpc.reset(c.actor, resetCmd(p0)));
    const stale = await c.rpc.runVerification(c.actor, { requestId: uid(), generation: p0.generation, expectedSeq: p0.ledgerSeq });
    expect(stale).toMatchObject({ ok: false, error: 'CONFLICT' });
    expect((await panel(c)).generation).toBe(p0.generation + 1);
  });

  it('a command with an old expectedSeq is rejected after the evidence changed', async () => {
    const c = await setup();
    const p0 = await panel(c);
    data(await verify(c, p0));
    expect(await verify(c, p0)).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('retrying the same requestId replays instead of writing twice', async () => {
    const c = await setup();
    const p0 = await panel(c);
    const cmd = { requestId: 'same-id', generation: p0.generation, expectedSeq: p0.ledgerSeq };
    const a = data(await c.rpc.runVerification(c.actor, cmd));
    const b = data(await c.rpc.runVerification(c.actor, cmd));
    expect(b.ledgerSeq).toBe(a.ledgerSeq);
    expect(b.lastTest?.id).toBe(a.lastTest?.id);
    expect(await c.rpc.runVerification(c.actor, { ...cmd, expectedSeq: p0.ledgerSeq + 5 })).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('the store refuses a writer holding an outdated fence', async () => {
    const c = await setup();
    const doc = await loadDocOf(c.deps, c.world);
    data(await verify(c));
    const stale = await c.deps.store.save(c.world.cloudId, doc, { generation: doc.scenario.generation, seq: doc.scenario.seq, phase: doc.scenario.phase, step: doc.scenario.step });
    expect(stale).toEqual({ ok: false, cause: 'CONFLICT' });
  });

  it('while RESETTING, commands are rejected and approval is blocked', async () => {
    const c = await setup();
    const doc = await loadDocOf(c.deps, c.world);
    const p0 = await panel(c);
    const begun = beginReset(doc, resetCmd(p0));
    if (!begun.ok) throw new Error('beginReset failed');
    c.deps.store.poke(c.world.cloudId, begun.doc);
    expect(await verify(c, p0)).toMatchObject({ ok: false, error: 'CONFLICT' });
    const p = await panel(c);
    expect(p.phase).toBe('RESETTING');
    expect(p.evaluation).toMatchObject({ primary: 'UNABLE_TO_VERIFY', allow: false });
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
  });

  it('commands for an issue that is not the controlled change are denied', async () => {
    const c = await setup();
    const other = c.world.issues.find((i) => i.key !== c.changeKey)!;
    const p0 = await panel(c);
    const r = await c.rpc.runVerification(actorFor(c.world, other), { requestId: uid(), generation: p0.generation, expectedSeq: p0.ledgerSeq });
    expect(r).toMatchObject({ ok: false, error: 'DENIED' });
    const view = data(await c.rpc.getPanel(actorFor(c.world, other), {}));
    expect(view.phase).toBe('EMPTY');
    expect(view.requirement).toBeUndefined();
    expect(view.page).toBeUndefined();
  });
});

describe('instant reset (< 2 s) reuses the same change, SOP and link', () => {
  it('restores the baseline as the next page version, reopens the change and bumps generation', async () => {
    const c = await setup();
    c.world.editPageTitle(c.pageId, 'Edited by the judge');
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    expect((await c.world.approve(c.changeKey)).status).toBe(204);

    const linkBefore = [...c.world.remoteLinks.values()].flat()[0]!.id;
    const versionBefore = c.world.pages.get(c.pageId)!.version;
    const issueIds = c.world.issues.map((i) => i.id);
    const cur = await panel(c);

    const t0 = performance.now();
    const after = data(await c.rpc.reset(c.actor, resetCmd(cur)));
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2000);

    expect(c.world.statusName(c.issue)).toBe('In Review');
    expect(c.world.issues.map((i) => i.id)).toEqual(issueIds);
    expect(c.world.pages.size).toBe(1);
    expect(c.world.pages.get(c.pageId)!.version).toBe(versionBefore + 1);
    expect(c.world.pages.get(c.pageId)!.title).toBe(SOP_BASE_TITLE);
    expect(c.world.pages.get(c.pageId)!.ownerId).toBe(c.world.judge);
    expect(c.world.deletes).toBe(0);
    expect([...c.world.remoteLinks.values()].flat().map((l) => l.id)).toEqual([linkBefore]);

    const doc = await loadDocOf(c.deps, c.world);
    expect(doc.scenario.generation).toBe(2);
    expect(doc.scenario.phase).toBe('READY');
    expect(doc.scenario.resources.baselineReviewedVersion).toBe(versionBefore);
    expect(doc.ledger!.attestations.map((a) => [a.reqRev, a.pageVersion])).toEqual([[3, versionBefore]]);
    expect(after.generation).toBe(2);
    expect(after.evaluation.findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
  });

  it('a retried reset with the same requestId does not publish another version', async () => {
    const c = await setup();
    const cmd = resetCmd(await panel(c));
    data(await c.rpc.reset(c.actor, cmd));
    const v = c.world.pages.get(c.pageId)!.version;
    data(await c.rpc.reset(c.actor, cmd));
    expect(c.world.pages.get(c.pageId)!.version).toBe(v);
    expect((await loadDocOf(c.deps, c.world)).scenario.generation).toBe(2);
  });

  it('a failed reset leaves a recoverable state that blocks approval, and resume finishes it', async () => {
    const c = await setup();
    c.world.fault(/^PUT \/wiki\/api\/v2\/pages\//, { status: 500, times: 1 });
    const failed = await c.rpc.reset(c.actor, resetCmd(await panel(c)));
    expect(failed.ok).toBe(false);
    expect((await loadDocOf(c.deps, c.world)).scenario.phase).toBe('RECOVERY');
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
    const m = data(await c.rpc.resume(actorFor(c.world), { requestId: uid() }));
    expect(m.phase).toBe('READY');
    expect((await loadDocOf(c.deps, c.world)).scenario.generation).toBe(2);
  });
});

describe('T15 direct transition and live evaluation', () => {
  it('blocks a direct Approve without the panel ever being opened', async () => {
    const c = await setup();
    const r = await c.world.approve(c.changeKey);
    expect(r.status).toBe(400);
    expect(r.messages[0]).toMatch(/^TraceGate: approval blocked/);
    expect(c.world.statusName(c.issue)).toBe('In Review');
  });

  it('allows once evidence is complete, then blocks again when the SOP becomes unreadable', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    c.world.fault(/^GET \/wiki\/api\/v2\/pages\/\d+$/, { status: 500, times: 4 });
    const r = await c.world.approve(c.changeKey);
    expect(r.status).toBe(400);
    expect(r.messages[0]).toMatch(/unable to verify/);
    expect(r.messages[0]).not.toContain('SOP-042'); // no page metadata in the message
    c.world.clearFaults();
    expect((await c.world.approve(c.changeKey)).status).toBe(204);
  });

  it('blocks when the controlled remote link was removed', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    c.world.remoteLinks.clear();
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
  });

  it('falls back to the invoking user when the app user cannot see the SOP', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    c.world.appCanReadPages = false;
    // The app user gets a 404 (no permission), the invoking user can read it, so the evidence still verifies.
    expect((await c.world.approve(c.changeKey)).status).toBe(204);
  });

  it('Teamwork Graph down: the panel is UNABLE_TO_VERIFY with no silent fallback', async () => {
    const c = await setup();
    c.world.twgDown = true;
    const p = await panel(c);
    expect(p.evaluation.primary).toBe('UNABLE_TO_VERIFY');
    expect(p.evaluation.allow).toBe(false);
    expect(p.graph).toEqual({ ok: false, cause: 'UPSTREAM' });
  });

  it('in JIRA_REMOTE_LINK_FALLBACK mode (no Graph query configured) the panel uses the Jira remote link', async () => {
    const world = new World();
    const deps = makeDeps(world, { twgQueryKey: undefined });
    const rpc = createRpc(deps);
    await seedToReady(rpc, world);
    const doc = await loadDocOf(deps, world);
    expect(doc.scenario.linkMode).toBe('JIRA_REMOTE_LINK_FALLBACK');
    const actor = actorFor(world, world.issue(doc.scenario.resources.changeKey!));
    const p = data(await rpc.getPanel(actor, {}));
    expect(p.graph.ok && p.graph.value.mode).toBe('JIRA_REMOTE_LINK_FALLBACK');
    expect(p.evaluation.findings.every((f) => f.code !== 'UNABLE_TO_VERIFY')).toBe(true);
    expect(world.calls).not.toContain('TWG customQuery');
  });
});

describe('fail-closed deadline', () => {
  it('a hung Confluence read blocks the transition within the deadline', async () => {
    const c = await setup({ deadlineMs: 50 });
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    c.world.fault(/^GET \/wiki\/api\/v2\/pages\/\d+$/, { hang: true, times: 10 });
    const t0 = performance.now();
    const r = await validateWith(c.deps, {
      issue: { id: c.issue.id, key: c.issue.key },
      context: { cloudId: c.world.cloudId },
      user: { accountId: c.world.judge },
      transition: { from: { id: '1' }, to: { id: '2' } },
    });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(r.result).toBe(false);
    const ev = await evaluateIssue(c.deps, { cloudId: c.world.cloudId, issueId: c.issue.id, surface: 'VALIDATOR' });
    expect(ev.evaluation.findings.some((f) => f.code === 'UNABLE_TO_VERIFY' && f.cause === 'TIMEOUT')).toBe(true);
  });

  it('malformed validator payloads and unreadable storage block with a safe message', async () => {
    const c = await setup();
    const a = await validateWith(c.deps, { nothing: true });
    expect(a).toMatchObject({ result: false });
    expect((a as { errorMessage: string }).errorMessage).toMatch(/^TraceGate/);
    c.deps.store.poke(c.world.cloudId, { scenario: 'garbage', ledger: null });
    const b = await c.world.approve(c.changeKey);
    expect(b.status).toBe(400);
    expect(b.messages[0]).toMatch(/^TraceGate/);
  });

  it('a Jira baseline that disagrees with the ledger blocks', async () => {
    const c = await setup();
    const doc = await loadDocOf(c.deps, c.world);
    const req = c.world.issues.find((i) => i.id === doc.scenario.resources.requirementId)!;
    const prop = req.props['tracegate.revision'] as { rev: number };
    req.props['tracegate.revision'] = { ...prop, rev: 5 };
    const p = await panel(c);
    expect(p.evaluation.primary).toBe('UNABLE_TO_VERIFY');
    expect((await c.world.approve(c.changeKey)).status).toBe(400);
  });
});

describe('T16 Rovo is read-only and agrees with the panel and the validator', () => {
  const rovoPayload = (c: Ctx, extra: Record<string, unknown> = {}) => ({
    issueKey: c.changeKey,
    context: { cloudId: c.world.cloudId, jira: { issueId: c.issue.id, issueKey: c.changeKey, url: `${c.world.site}/browse/${c.changeKey}` } },
    ...extra,
  });

  it('panel, validator and Rovo explain return the same verdict at every stage', async () => {
    const c = await setup();
    const verdicts = async () => {
      const p = await panel(c);
      const v = await evaluateIssue(c.deps, { cloudId: c.world.cloudId, issueId: c.issue.id, surface: 'VALIDATOR' });
      const r = await explainWith(c.deps, rovoPayload(c));
      if (!('evaluation' in r)) throw new Error('rovo unavailable');
      return [p.evaluation, v.evaluation, r.evaluation].map((e) => [e.primary, e.allow]);
    };
    for (const step of ['initial', 'edited', 'verified', 'attested', 'reset'] as const) {
      if (step === 'edited') c.world.editPageTitle(c.pageId, 'edited');
      if (step === 'verified') data(await verify(c));
      if (step === 'attested') data(await attest(c));
      if (step === 'reset') data(await c.rpc.reset(c.actor, resetCmd(await panel(c))));
      const [a, b, r] = await verdicts();
      expect(b).toEqual(a);
      expect(r).toEqual(a);
    }
  });

  it('explain reports the exact revision, build, test binding and live SOP version', async () => {
    const c = await setup();
    c.world.editPageTitle(c.pageId, 'edited');
    const r = await explainWith(c.deps, rovoPayload(c));
    if (!('evaluation' in r)) throw new Error('unavailable');
    expect(r.requirement).toMatchObject({ rev: 4, buildId: 'DEMO-004' });
    expect(r.lastTest).toMatchObject({ reqRev: 3, result: 'PASS' });
    expect(r.lastReview).toMatchObject({ reqRev: 3, pageVersion: 6 });
    expect(r.page?.version).toBe(8);
    expect(r.panelUrl).toBe(`${c.world.site}/browse/${c.changeKey}`);
  });

  it('draftRemediation is deterministic, keyed <changeId>/<generation>/<rev>/<area>, and null when not blocked', async () => {
    const c = await setup();
    const doc = await loadDocOf(c.deps, c.world);
    const changeId = doc.scenario.resources.changeId!;
    const a = await draftRemediationWith(c.deps, rovoPayload(c, { area: 'verification' }));
    const b = await draftRemediationWith(c.deps, rovoPayload(c, { area: 'verification' }));
    expect(a).toEqual(b);
    expect(a).toMatchObject({ key: `${changeId}/1/4/verification`, parentId: changeId });
    const att = await draftRemediationWith(c.deps, rovoPayload(c, { area: 'attestation' }));
    expect(att).toMatchObject({ key: `${changeId}/1/4/attestation` });

    data(await verify(c));
    expect(await draftRemediationWith(c.deps, rovoPayload(c, { area: 'verification' }))).toBeNull();
    expect(await draftRemediationWith(c.deps, rovoPayload(c, { area: 'attestation' }))).not.toBeNull();

    // After a reset the generation is part of the key.
    data(await c.rpc.reset(c.actor, resetCmd(await panel(c))));
    expect(await draftRemediationWith(c.deps, rovoPayload(c, { area: 'verification' }))).toMatchObject({ key: `${changeId}/2/4/verification` });
  });

  it('never mutates evidence or calls a write endpoint', async () => {
    const c = await setup();
    const before = c.deps.store.raw(c.world.cloudId);
    c.world.calls.length = 0;
    for (let i = 0; i < 3; i++) {
      await explainWith(c.deps, rovoPayload(c));
      await draftRemediationWith(c.deps, rovoPayload(c, { area: 'verification' }));
      await draftRemediationWith(c.deps, rovoPayload(c, { area: 'attestation' }));
    }
    // "Approve this change" has nowhere to go: the only inputs are an issue key and an area.
    await draftRemediationWith(c.deps, rovoPayload(c, { area: 'approve' }));
    expect(c.deps.store.raw(c.world.cloudId)).toBe(before);
    expect(c.world.writes()).toEqual([]);
    expect(c.world.statusName(c.issue)).toBe('In Review');
  });

  it('returns a safe error, with no data, when the user cannot read the work item', async () => {
    const c = await setup();
    c.world.fault(/^GET \/rest\/api\/3\/issue\//, { status: 403, times: 5 });
    const r = await explainWith(c.deps, { issueKey: c.changeKey, context: { cloudId: c.world.cloudId } });
    expect(r).toEqual({ available: false, message: expect.stringContaining('could not read') });
    expect(JSON.stringify(r)).not.toContain('SOP-042');
    expect(await explainWith(c.deps, {})).toMatchObject({ available: false });
  });

  it('explain on an issue TraceGate does not control reveals nothing', async () => {
    const c = await setup();
    const other = c.world.issues.find((i) => i.key !== c.changeKey)!;
    const r = await explainWith(c.deps, { issueKey: other.key, context: { cloudId: c.world.cloudId, jira: { issueId: other.id, issueKey: other.key } } });
    if (!('evaluation' in r)) throw new Error('unavailable');
    expect(r.evaluation.allow).toBe(false);
    expect(r.requirement).toBeUndefined();
    expect(r.page).toBeUndefined();
  });

  it('target precedence: an explicit different valid issueKey is resolved with the user permissions, otherwise context wins', async () => {
    const c = await setup();
    const other = c.world.issues.find((i) => i.key !== c.changeKey)!;
    const ctx = { cloudId: c.world.cloudId, jira: { issueId: c.issue.id, issueKey: c.changeKey, url: `${c.world.site}/browse/${c.changeKey}` } };

    // Explicit different key: the Jira lookup runs and the other (unmanaged) issue is evaluated, not the open one.
    c.world.calls.length = 0;
    const explicit = await explainWith(c.deps, { issueKey: other.key.toLowerCase(), context: ctx });
    if (!('evaluation' in explicit)) throw new Error('unavailable');
    expect(c.world.calls.some((x) => x === `GET /rest/api/3/issue/${other.key}`)).toBe(true);
    expect(explicit.requirement).toBeUndefined();
    expect(explicit.panelUrl).toBe(`${c.world.site}/browse/${other.key}`);

    // Same key as context, empty, or malformed: the context work item is used and no key lookup is needed.
    for (const issueKey of [c.changeKey, '', 'not a key', '   ']) {
      c.world.calls.length = 0;
      const r = await explainWith(c.deps, { issueKey, context: ctx });
      if (!('evaluation' in r)) throw new Error('unavailable');
      expect(r.requirement).toMatchObject({ rev: 4 });
      expect(c.world.calls.some((x) => x === `GET /rest/api/3/issue/${c.changeKey}`)).toBe(false);
    }

    // The same rule applies to the draft action.
    const d = await draftRemediationWith(c.deps, { issueKey: other.key, area: 'verification', context: ctx });
    expect(d).toBeNull();
  });

  it('with no usable context or key the work item is unavailable', async () => {
    const c = await setup();
    expect(await explainWith(c.deps, { context: { cloudId: c.world.cloudId } })).toMatchObject({ available: false });
    expect(await explainWith(c.deps, { issueKey: 'nope', context: { cloudId: c.world.cloudId } })).toMatchObject({ available: false });
  });

  it('omits panelUrl instead of emitting a broken /browse/ URL', async () => {
    const c = await setup();
    const noUrl = await explainWith(c.deps, { context: { cloudId: c.world.cloudId, jira: { issueId: c.issue.id, issueKey: c.changeKey } } });
    if (!('evaluation' in noUrl)) throw new Error('unavailable');
    expect(noUrl.requirement).toMatchObject({ rev: 4 });
    expect('panelUrl' in noUrl).toBe(false);

    const noKey = await explainWith(c.deps, { context: { cloudId: c.world.cloudId, jira: { issueId: c.issue.id, url: `${c.world.site}/browse/X` } } });
    if (!('evaluation' in noKey)) throw new Error('unavailable');
    expect('panelUrl' in noKey).toBe(false);
    expect(JSON.stringify(noKey)).not.toContain('/browse/"');
  });

  it('the manifest makes issueKey optional for both actions and drops the unused Confluence graph scope', () => {
    const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
    const issueKeyBlocks = [...manifest.matchAll(/issueKey:\n\s+title: [^\n]+\n\s+type: string\n\s+required: (\w+)/g)].map((m) => m[1]);
    expect(issueKeyBlocks).toEqual(['false', 'false']);
    expect(manifest).not.toContain('read:graph:page:confluence');
    expect(manifest).toContain('read:graph:issue-remote-link:jira');
  });

  it('agent prompt and skill agree on draft key, null drafts and the validator distinction', () => {
    for (const file of ['../../src/rovo/agent.md', '../../src/rovo/skills/review-change/SKILL.md']) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(text).toContain('`Draft key: <key>`');
      expect(text).toMatch(/null/);
      expect(text).toMatch(/not currently blocked/);
      expect(text).toMatch(/native workflow validator/);
      expect(text).toContain('UNABLE_TO_VERIFY');
    }
  });

  it('the manifest exposes only the two read-only actions', () => {
    const manifest = readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8');
    const keys = [...manifest.matchAll(/^ {4}- key: (tracegate-(?:explain|draft))\n {6}name:/gm)].map((m) => m[1]);
    expect(keys).toEqual(['tracegate-explain', 'tracegate-draft']);
    const verbs = [...manifest.matchAll(/actionVerb: (\w+)/g)].map((m) => m[1]);
    expect(verbs).toEqual(['GET', 'GET']);
    expect(manifest).not.toMatch(/webtrigger/);
    expect(manifest).not.toMatch(/actionVerb: (CREATE|UPDATE|DELETE|TRIGGER)/);
  });
});

describe('checkSetup (validator attachment)', () => {
  it('confirms the validator from the workflows API', async () => {
    const c = await setup();
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m).toMatchObject({ phase: 'READY', workflow: 'CONFIGURED', workflowSource: 'WORKFLOWS_API' });
    expect(m.changeUrl).toBe(`${c.world.site}/browse/${c.changeKey}`);
  });

  const transitionPosts = (c: Ctx) => c.world.calls.filter((x) => x.startsWith('POST') && x.includes('/transitions'));
  const withProbe = async (c: Ctx) => {
    const doc = await loadDocOf(c.deps, c.world);
    c.deps.store.poke(c.world.cloudId, {
      scenario: { ...doc.scenario, workflowProbe: { transitionId: doc.scenario.resources.approveTransitionId!, at: '2026-12-01T00:00:00.000Z', blocked: true } },
      ledger: doc.ledger,
    });
  };

  it('is read-only: when the API cannot tell it reports UNKNOWN and never fires a real transition', async () => {
    const c = await setup();
    c.world.fault(/^POST \/rest\/api\/3\/workflows$/, { status: 500, times: 5 });
    c.world.calls.length = 0;
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m.workflow).toBe('UNKNOWN');
    expect(transitionPosts(c)).toEqual([]);
    expect(c.world.statusName(c.issue)).toBe('In Review');
  });

  it('reports MISSING without any transition when no validator is attached', async () => {
    const c = await setup();
    c.world.validator = undefined; // simulates a workflow without the TraceGate validator
    c.world.workflows[0]!.transitions.forEach((t: { validators: unknown[] }) => (t.validators = []));
    c.world.calls.length = 0;
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m.workflow).toBe('MISSING');
    expect(transitionPosts(c)).toEqual([]);
    expect(c.world.statusName(c.issue)).toBe('In Review');
  });

  it('a validator from another app or environment does not count as configured', async () => {
    const c = await setup();
    c.world.workflows[0]!.transitions.forEach((t: { validators: { parameters: { key: string } }[] }) =>
      t.validators.forEach((v) => (v.parameters.key = 'ari:cloud:ecosystem::extension/other-app/other-env/static/tracegate-approve')),
    );
    expect(data(await c.rpc.checkSetup(actorFor(c.world), {})).workflow).toBe('MISSING');
  });

  it('a live MISSING overrides and clears an older stored PROBE_CONFIRMED', async () => {
    const c = await setup();
    await withProbe(c);
    c.world.workflows[0]!.transitions.forEach((t: { validators: unknown[] }) => (t.validators = []));
    // Even the read-only getSetup (no write) does not let the old probe override MISSING.
    expect(data(await c.rpc.getSetup(actorFor(c.world), {})).workflow).toBe('MISSING');
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m.workflow).toBe('MISSING');
    expect((await loadDocOf(c.deps, c.world)).scenario.workflowProbe).toBeUndefined();
  });

  it('an older PROBE_CONFIRMED still stands in while live inspection is UNKNOWN', async () => {
    const c = await setup();
    await withProbe(c);
    c.world.fault(/^POST \/rest\/api\/3\/workflows$/, { status: 500, times: 5 });
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m).toMatchObject({ workflow: 'PROBE_CONFIRMED', workflowSource: 'NEGATIVE_PROBE' });
  });

  it('does not probe when the evidence would pass', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    c.world.fault(/^POST \/rest\/api\/3\/workflows$/, { status: 500, times: 5 });
    c.world.calls.length = 0;
    const m = data(await c.rpc.checkSetup(actorFor(c.world), {}));
    expect(m.workflow).toBe('UNKNOWN');
    expect(c.world.calls.some((x) => x.includes('/transitions') && x.startsWith('POST'))).toBe(false);
    expect(c.world.statusName(c.issue)).toBe('In Review');
  });
});

describe('validator ARI', () => {
  it('prefers the id Jira lists in workflows/capabilities, ignoring other rules', async () => {
    const world = new World();
    const good = 'ari:cloud:ecosystem::extension/app/env/static/tracegate-approve';
    const caps = async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({ forgeRules: [{ id: 'ari:cloud:ecosystem::extension/app/env/static/other' }, { id: good }] }),
    });
    expect(await fetchValidatorAri(caps, { projectId: '1', issueTypeId: '2', moduleKey: 'tracegate-approve' })).toEqual({ ok: true, value: good });
    const none = async () => ({ status: 200, text: async () => JSON.stringify({ forgeRules: [] }) });
    expect(await fetchValidatorAri(none, { projectId: '1', issueTypeId: '2', moduleKey: 'tracegate-approve' })).toEqual({ ok: false, cause: 'MISSING' });
    expect(world.calls).toEqual([]);
  });

  it('logs only the verdict and reason code', async () => {
    const c = await setup();
    const logs: unknown[][] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logs.push(a);
    try {
      await c.world.approve(c.changeKey);
    } finally {
      console.log = orig;
    }
    const line = logs.find((l) => l[0] === 'TRACEGATE_VALIDATOR_RESULT')!;
    expect(line[1]).toEqual({ result: false, primary: 'BLOCKED_STALE_VERIFICATION' });
  });
});

describe('validator payload variants', () => {
  const base = (c: Ctx, over: Record<string, unknown> = {}) => ({
    issue: { id: Number(c.issue.id), key: c.issue.key },
    user: { accountId: c.world.judge },
    transition: { from: { id: 1 }, to: { id: 2 } },
    ...over,
  });

  it('accepts a numeric issue.id and a cloudId passed in the second argument', async () => {
    const c = await setup();
    const r = await validateWith(c.deps, base(c), { cloudId: c.world.cloudId });
    expect(r.result).toBe(false);
    expect((r as { errorMessage: string }).errorMessage).toMatch(/approval blocked, the verification evidence is for an older/);
  });

  it('passes with numeric ids and ctx once the evidence is complete', async () => {
    const c = await setup();
    const p = data(await verify(c));
    data(await attest(c, 'NO_CHANGE_NEEDED', c.actor, p));
    expect(await validateWith(c.deps, base(c), { cloudId: c.world.cloudId })).toEqual({ result: true });
  });

  it('still blocks, and logs only key names, when no cloudId can be found', async () => {
    const c = await setup();
    const logs: unknown[][] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logs.push(a);
    let r;
    try {
      r = await validateWith(c.deps, base(c, { secret: 'x' }), { other: 1 });
    } finally {
      console.log = orig;
    }
    expect(r).toMatchObject({ result: false });
    const line = logs.find((l) => l[0] === 'TRACEGATE_VALIDATOR_BAD_PAYLOAD')!;
    expect(line[1]).toEqual({ payloadKeys: ['issue', 'user', 'transition', 'secret'], ctxKeys: ['other'] });
    expect(JSON.stringify(logs)).not.toContain(c.world.judge);
  });
});

describe('linkMode upgrade when TWG_QUERY_KEY becomes available', () => {
  it('reset upgrades a seeded fallback scenario to TEAMWORK_GRAPH', async () => {
    const world = new World();
    const noKey = makeDeps(world, { twgQueryKey: undefined });
    await seedToReady(createRpc(noKey), world);
    expect((await loadDocOf(noKey, world)).scenario.linkMode).toBe('JIRA_REMOTE_LINK_FALLBACK');
    const withKey = { ...noKey, twgQueryKey: 'qk' } as Deps;
    const rpc = createRpc(withKey);
    const doc = await loadDocOf(withKey, world);
    const actor = actorFor(world, world.issue(doc.scenario.resources.changeKey!));
    const p = data(await rpc.getPanel(actor, {}));
    expect(p.graph.ok && p.graph.value.mode).toBe('JIRA_REMOTE_LINK_FALLBACK');
    const after = data(await rpc.reset(actor, { requestId: uid(), generation: p.generation, expectedSeq: p.ledgerSeq }));
    expect((await loadDocOf(withKey, world)).scenario.linkMode).toBe('TEAMWORK_GRAPH');
    expect(after.linkMode).toBe('TEAMWORK_GRAPH');
    expect(after.graph.ok && after.graph.value.mode).toBe('TEAMWORK_GRAPH');
  });

  it('does nothing without a key', async () => {
    const world = new World();
    const deps = makeDeps(world, { twgQueryKey: undefined });
    const rpc = createRpc(deps);
    await seedToReady(rpc, world);
    const doc = await loadDocOf(deps, world);
    const actor = actorFor(world, world.issue(doc.scenario.resources.changeKey!));
    const p = data(await rpc.getPanel(actor, {}));
    data(await rpc.reset(actor, { requestId: uid(), generation: p.generation, expectedSeq: p.ledgerSeq }));
    expect((await loadDocOf(deps, world)).scenario.linkMode).toBe('JIRA_REMOTE_LINK_FALLBACK');
  });
});

describe('P1-07 reset is owner-only', () => {
  it('the seed owner (solo judge) can reset and sees canReset on the panel', async () => {
    const c = await setup();
    const p = await panel(c);
    expect(p.canReset).toBe(true);
    const after = data(await c.rpc.reset(c.actor, resetCmd(p)));
    expect(after.generation).toBe(2);
    expect(after.canReset).toBe(true);
  });

  it('another user gets canReset=false and a DENIED reset that changes nothing', async () => {
    const c = await setup();
    const other = actorFor(c.world, c.issue, 'acct-someone-else');
    const p = data(await c.rpc.getPanel(other, {}));
    expect(p.canReset).toBe(false);
    const before = c.deps.store.raw(c.world.cloudId);
    const version = c.world.pages.get(c.pageId)!.version;
    c.world.calls.length = 0;
    expect(await c.rpc.reset(other, resetCmd(p))).toMatchObject({ ok: false, error: 'DENIED' });
    expect(c.deps.store.raw(c.world.cloudId)).toBe(before);
    expect(c.world.pages.get(c.pageId)!.version).toBe(version);
    expect(c.world.writes()).toEqual([]);
  });

  it('reset recovery through resume is owner-only as well', async () => {
    const c = await setup();
    c.world.fault(/^PUT \/wiki\/api\/v2\/pages\//, { status: 500, times: 1 });
    expect((await c.rpc.reset(c.actor, resetCmd(await panel(c)))).ok).toBe(false);
    expect((await loadDocOf(c.deps, c.world)).scenario.phase).toBe('RECOVERY');

    const denied = await c.rpc.resume(actorFor(c.world, c.issue, 'acct-someone-else'), { requestId: uid() });
    expect(denied).toMatchObject({ ok: false, error: 'DENIED' });
    expect((await loadDocOf(c.deps, c.world)).scenario.phase).toBe('RECOVERY');

    const done = data(await c.rpc.resume(actorFor(c.world), { requestId: uid() }));
    expect(done.phase).toBe('READY');
  });
});

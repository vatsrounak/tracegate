/**
 * Red-team v2 hardening: project key collision, exact validator ARI, link host binding, metadata
 * withholding on denied reads, and sanitized seed error logs.
 */
import { describe, expect, it, vi } from 'vitest';
import { draftRemediationWith, explainWith } from '../../src/rovo/actions';
import { createRpc } from '../../src/server/rpc';
import type { Deps } from '../../src/server/deps';
import type { PanelModel, RpcResult, SetupModel } from '../../src/shared/contracts';
import { World, actorFor, loadDocOf, makeDeps } from './fakes';

const EXACT = 'ari:cloud:ecosystem::extension/app/env/static/tracegate-approve';
let n = 0;
const uid = () => `rt-${++n}`;

function data<T>(r: RpcResult<T>): T {
  if (!r.ok) throw new Error(`rpc failed: ${r.error}`);
  return r.data;
}

async function seedAll(rpc: ReturnType<typeof createRpc>, world: World, projectKey?: string): Promise<SetupModel> {
  const admin = actorFor(world);
  let m = data(await rpc.seed(admin, { requestId: 'seed-1', spaceId: '100', ...(projectKey ? { projectKey } : {}) }));
  for (let i = 0; i < 40 && m.phase !== 'READY'; i++) {
    m = data(await rpc.resume(admin, { requestId: uid() }));
    if (m.phase === 'SEEDING' && m.instructions.includes('Last problem')) break;
  }
  return m;
}

async function ready() {
  const world = new World();
  const deps = makeDeps(world);
  const rpc = createRpc(deps);
  expect((await seedAll(rpc, world)).phase).toBe('READY');
  const doc = await loadDocOf(deps, world);
  const issue = world.issue(doc.scenario.resources.changeKey!);
  const actor = actorFor(world, issue);
  return { world, deps, rpc, doc, issue, actor };
}
type Ctx = Awaited<ReturnType<typeof ready>>;

const rovo = (c: Ctx) => ({
  issueKey: c.issue.key,
  context: { cloudId: c.world.cloudId, jira: { issueId: c.issue.id, issueKey: c.issue.key, url: `${c.world.site}/browse/${c.issue.key}` } },
});

describe('P1 cold-install project key collision', () => {
  it('rejects an occupied key (default and custom) and persists nothing', async () => {
    for (const key of [undefined, 'ACME']) {
      const world = new World();
      world.projects.set(key ?? 'TGDEMO', { id: '5', key: key ?? 'TGDEMO', style: 'classic' });
      const deps = makeDeps(world);
      const r = await createRpc(deps).seed(actorFor(world), { requestId: 'a', spaceId: '100', ...(key ? { projectKey: key } : {}) });
      expect(r).toMatchObject({ ok: false, error: 'INVALID', reason: 'PROJECT_KEY_IN_USE' });
      expect(deps.store.raw(world.cloudId)).toBeUndefined();
      expect(world.writes()).toEqual([]);
    }
  });

  it('still resumes (and replays a seed click) when TraceGate already owns the project key', async () => {
    const world = new World();
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    world.fault(/^POST \/wiki\/api\/v2\/pages$/, { status: 500 });
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect(world.projects.has('TGDEMO')).toBe(true); // the project now exists and is TraceGate's
    // A second click with a fresh request id is a replay of the same scenario, not a collision.
    const again = await rpc.seed(actorFor(world), { requestId: 'seed-2', spaceId: '100' });
    expect(again.ok).toBe(true);
    expect((await seedAll(rpc, world)).phase).toBe('READY');
    expect(world.projects.size).toBe(1);
  });
});

describe('P1 workflow attachment uses the exact extension ARI', () => {
  const caps = (ids: string[]) => ({ status: 200, text: async () => JSON.stringify({ forgeRules: ids.map((id) => ({ id })) }) });
  const withCaps = (world: World, ids: string[], over: Partial<Deps> = {}) => {
    const deps = makeDeps(world, over);
    const real = deps.jiraUser;
    deps.jiraUser = async (path, init) => (path.startsWith('/rest/api/3/workflows/capabilities') ? caps(ids) : real(path, init));
    return deps;
  };
  const approveKey = (world: World) =>
    (world.workflows[0]!.transitions as { name: string; validators: { parameters: { key: string } }[] }[]).find((t) => t.name === 'Approve')!
      .validators[0]!.parameters.key;

  it('attaches the app-context ARI even when the capability list shows another environment first', async () => {
    const world = new World();
    const other = 'ari:cloud:ecosystem::extension/app/other-env/static/tracegate-approve';
    const deps = withCaps(world, [other, EXACT]);
    expect((await seedAll(createRpc(deps), world)).phase).toBe('READY');
    expect(approveKey(world)).toBe(EXACT);
  });

  it('exact app-context match attaches the validator, reaches READY and inspects as CONFIGURED', async () => {
    const world = new World();
    const rpc = createRpc(makeDeps(world));
    expect((await seedAll(rpc, world)).phase).toBe('READY');
    expect(approveKey(world)).toBe(EXACT);
    expect(data(await rpc.checkSetup(actorFor(world), {}))).toMatchObject({ workflow: 'CONFIGURED', workflowSource: 'WORKFLOWS_API' });
  });

  it('without an app-context ARI, a lone foreign capability with the same module key creates no workflow', async () => {
    const world = new World();
    const foreign = 'ari:cloud:ecosystem::extension/other-app/other-env/static/tracegate-approve';
    const deps = withCaps(world, [foreign], { validatorExtensionAri: () => undefined });
    const rpc = createRpc(deps);
    const m = await seedAll(rpc, world);
    expect(m.phase).toBe('SEEDING');
    expect((await loadDocOf(deps, world)).scenario.lastError).toBe('SETUP');
    expect(world.workflows).toHaveLength(0);
    expect(data(await rpc.checkSetup(actorFor(world), {})).workflow).toBe('UNKNOWN');
  });

  it('without an app-context ARI, an attached foreign suffix match and a historical probe both stay UNKNOWN', async () => {
    const c = await ready();
    const noIdentity = withCaps(c.world, [EXACT], { validatorExtensionAri: () => undefined, store: c.deps.store });
    const rpc = createRpc(noIdentity);
    expect(data(await rpc.checkSetup(actorFor(c.world), {})).workflow).toBe('UNKNOWN');

    const doc = await loadDocOf(c.deps, c.world);
    c.deps.store.poke(c.world.cloudId, {
      scenario: { ...doc.scenario, workflowProbe: { transitionId: doc.scenario.resources.approveTransitionId!, at: '2026-12-01T00:00:00.000Z', blocked: true } },
      ledger: doc.ledger,
    });
    expect(data(await rpc.checkSetup(actorFor(c.world), {}))).toMatchObject({ workflow: 'UNKNOWN' });
    expect(data(await rpc.getSetup(actorFor(c.world), {})).workflow).toBe('UNKNOWN');
  });
});

describe('P1 resumed seed never adopts an unrelated project', () => {
  async function interruptedSeed() {
    const world = new World();
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    world.fault(/^POST \/rest\/api\/3\/project$/, { status: 500 });
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect((await loadDocOf(deps, world)).scenario.resources.projectId).toBeUndefined();

    // Someone else takes the key before the resume. It is even a valid classic project.
    world.projects.set('TGDEMO', { id: '77', key: 'TGDEMO', style: 'classic' });
    const actor = actorFor(world);
    return { rpc, actor, world, deps };
  }

  it('refuses a key that became occupied while no projectId is recorded', async () => {
    const { rpc, actor, world, deps } = await interruptedSeed();
    const resumed = data(await rpc.resume(actor, { requestId: uid() }));
    expect(resumed.phase).toBe('SEEDING');
    expect(resumed.projectKeyCollision).toEqual({ key: 'TGDEMO', expectedSeq: 0, canReplace: true });

    const doc = await loadDocOf(deps, world);
    expect(doc.scenario.resources.projectId).toBeUndefined();
    expect(doc.scenario.lastError).toBe('SETUP');
    expect(world.workflows).toHaveLength(0);
    expect(world.schemes).toHaveLength(0);
    expect(world.projectScheme.size).toBe(0);
    expect(world.issues).toHaveLength(0);
  });

  it('lets the seed owner resume with an unused key after reopening Setup and safely replay the request', async () => {
    const { rpc, actor, world, deps } = await interruptedSeed();
    const before = await loadDocOf(deps, world);
    const collision = data(await rpc.getSetup(actor, {})).projectKeyCollision!;
    const replacement = { projectKey: 'TGALT', expectedSeq: collision.expectedSeq };
    const request = { requestId: uid(), replacement };
    expect(data(await rpc.resume(actor, request)).phase).toBe('READY');
    const after = await loadDocOf(deps, world);
    expect(after.scenario).toMatchObject({
      scenarioId: before.scenario.scenarioId, ownerId: actor.accountId, linkMode: before.scenario.linkMode,
      resources: { projectKey: 'TGALT', projectId: world.projects.get('TGALT')!.id, spaceId: '100' },
    });
    expect([...world.pages.values()].map((page) => page.spaceId)).toEqual(['100']);
    const creates = world.calls.filter((call) => call === 'POST /rest/api/3/project').length;
    expect(creates).toBe(2); // first attempt failed, replacement succeeded
    expect(data(await rpc.resume(actor, request)).phase).toBe('READY');
    expect(data(await rpc.seed(actor, { requestId: request.requestId, projectKey: 'TGALT', spaceId: '100' })).phase).toBe('READY');
    expect(await rpc.resume(actor, { ...request, replacement: { ...replacement, projectKey: 'OTHER' } })).toMatchObject({ error: 'CONFLICT' });
    expect(await rpc.resume(actor, { requestId: uid(), replacement: { projectKey: 'OTHER', expectedSeq: after.scenario.seq } })).toMatchObject({ error: 'CONFLICT' });
    expect(world.calls.filter((call) => call === 'POST /rest/api/3/project')).toHaveLength(creates);
    expect(world.projects.size).toBe(2);
    expect(world.projects.get('TGDEMO')).toEqual({ id: '77', key: 'TGDEMO', style: 'classic' });
    expect(world.projectScheme.has('77')).toBe(false);
  });

  it('rejects non-owners, invalid keys and occupied replacements without changing the saved seed', async () => {
    const { rpc, actor, world, deps } = await interruptedSeed();
    const before = deps.store.raw(world.cloudId);
    const other = actorFor(world, undefined, 'another-account');
    expect(data(await rpc.getSetup(other, {})).projectKeyCollision?.canReplace).toBe(false);
    const request = { requestId: uid(), replacement: { projectKey: 'TGALT', expectedSeq: 0 } };
    expect(await rpc.resume(other, request)).toMatchObject({ error: 'DENIED' });
    expect(await rpc.resume(actor, { ...request, replacement: { projectKey: 'bad key', expectedSeq: 0 } })).toMatchObject({ error: 'INVALID' });
    expect(await rpc.resume(actor, { ...request, replacement: { projectKey: 'TGDEMO', expectedSeq: 0 } })).toMatchObject({ reason: 'PROJECT_KEY_IN_USE' });
    world.fault(/^GET \/rest\/api\/3\/project\/TGALT$/, { status: 503 });
    expect(await rpc.resume(actor, request)).toMatchObject({ error: 'UNAVAILABLE' });
    world.projects.set('TGALT', { id: '78', key: 'TGALT', style: 'classic' });
    expect(await rpc.resume(actor, request)).toMatchObject({ reason: 'PROJECT_KEY_IN_USE' });
    expect(deps.store.raw(world.cloudId)).toBe(before);
    expect(world.projectScheme.size).toBe(0);
  });

  it('rechecks the old key before saving and leaves an owned project for normal Resume', async () => {
    const { rpc, actor, world, deps } = await interruptedSeed();
    const doc = await loadDocOf(deps, world);
    const collision = data(await rpc.getSetup(actor, {})).projectKeyCollision!;
    const request = { requestId: uid(), replacement: { projectKey: 'TGALT', expectedSeq: collision.expectedSeq } };
    world.projects.delete(collision.key);
    expect(await rpc.resume(actor, request)).toMatchObject({ error: 'CONFLICT' });
    world.projects.set(collision.key, { id: '79', key: collision.key, style: 'classic',
      description: `TraceGate demo scenario ${doc.scenario.scenarioId}.` });
    expect(await rpc.resume(actor, request)).toMatchObject({ error: 'CONFLICT' });
    expect(data(await rpc.getSetup(actor, {})).projectKeyCollision).toBeUndefined();
    expect(data(await rpc.resume(actor, { requestId: uid() })).phase).toBe('READY');
    expect((await loadDocOf(deps, world)).scenario.resources.projectId).toBe('79');
    expect(world.projects.has('TGALT')).toBe(false);
  });

  it('ignores a stale replacement after the first replacement also becomes occupied', async () => {
    const { rpc, actor, world, deps } = await interruptedSeed();
    world.fault(/^POST \/rest\/api\/3\/project$/, { status: 500 });
    const replace = (key: string, seq: number) => rpc.resume(actor, {
      requestId: uid(), replacement: { projectKey: key, expectedSeq: seq },
    });
    expect(data(await replace('TGALT', 0)).phase).toBe('SEEDING');
    world.projects.set('TGALT', { id: '78', key: 'TGALT', style: 'classic' });
    const next = data(await rpc.getSetup(actor, {})).projectKeyCollision!;
    expect(next).toEqual({ key: 'TGALT', expectedSeq: 1, canReplace: true });
    expect(await replace('STALE', 0)).toMatchObject({ error: 'CONFLICT' });
    expect((await loadDocOf(deps, world)).scenario.resources.projectKey).toBe('TGALT');
    expect(data(await replace('TGFINAL', next.expectedSeq)).phase).toBe('READY');
    expect(world.projects.has('STALE')).toBe(false);
    expect([...world.projectScheme.keys()]).toEqual([world.projects.get('TGFINAL')!.id]);
  });

  it('recovers its own project after the projectId save failed, without creating a second one', async () => {
    const world = new World();
    const deps = makeDeps(world);
    const realSave = deps.store.save.bind(deps.store);
    let failed = false;
    deps.store.save = async (cloudId, doc, fence) => {
      if (!failed && doc.scenario.resources.projectId) {
        failed = true;
        return { ok: false, cause: 'UPSTREAM' };
      }
      return realSave(cloudId, doc, fence);
    };
    const rpc = createRpc(deps);
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect(failed).toBe(true);
    expect((await loadDocOf(deps, world)).scenario.resources.projectId).toBeUndefined();
    expect(world.projects.size).toBe(1);

    expect((await seedAll(rpc, world)).phase).toBe('READY');
    const doc = await loadDocOf(deps, world);
    expect(doc.scenario.resources.projectId).toBe(world.projects.get('TGDEMO')!.id);
    expect(world.calls.filter((x) => x === 'POST /rest/api/3/project')).toHaveLength(1);
    expect(world.projects.size).toBe(1);
  });

  it('refuses an occupied key whose description lacks this scenario marker or that is not classic', async () => {
    for (const pr of [
      { style: 'classic', description: 'TraceGate demo scenario some-other-scenario.' },
      { style: 'next-gen', description: '__MARKER__' },
    ]) {
      const world = new World();
      const deps = makeDeps(world);
      const rpc = createRpc(deps);
      world.fault(/^POST \/rest\/api\/3\/project$/, { status: 500 });
      data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
      const id = (await loadDocOf(deps, world)).scenario.scenarioId;
      world.projects.set('TGDEMO', { id: '77', key: 'TGDEMO', style: pr.style, description: pr.description.replace('__MARKER__', `TraceGate demo scenario ${id}.`) });
      const resumed = data(await rpc.resume(actorFor(world), { requestId: uid() }));
      expect(resumed.phase).toBe('SEEDING');
      expect((await loadDocOf(deps, world)).scenario.resources.projectId).toBeUndefined();
      expect(world.workflows).toHaveLength(0);
      expect(world.schemes).toHaveLength(0);
      expect(world.projectScheme.size).toBe(0);
    }
  });
});

describe('P1 evidence identity', () => {
  it('a foreign HTTPS host with the same numeric page id is rejected', async () => {
    const c = await ready();
    const p0 = data(await c.rpc.getPanel(c.actor, {}));
    expect(p0.evaluation.findings.every((f) => f.code !== 'UNABLE_TO_VERIFY')).toBe(true);
    const links = c.world.remoteLinks.get(c.issue.id)!;
    links[0]!.url = `https://evil.example.com/wiki/spaces/ENG/pages/${c.doc.scenario.resources.pageId}/SOP`;
    const p1 = data(await c.rpc.getPanel(c.actor, {}));
    expect(p1.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(p1.evaluation.findings.some((f) => f.code === 'UNABLE_TO_VERIFY' && f.cause === 'CONFLICT')).toBe(true);
  });

  it('a changed requirement body under the same revision label fails closed', async () => {
    const c = await ready();
    const req = c.world.issues.find((i) => i.id === c.doc.scenario.resources.requirementId)!;
    const prop = req.props['tracegate.revision'] as { text: string };
    req.props['tracegate.revision'] = { ...prop, text: 'Exported device event log must include something else.' };
    const p = data(await c.rpc.getPanel(c.actor, {}));
    expect(p.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(p.evaluation.findings.some((f) => f.cause === 'CONFLICT')).toBe(true);
  });
});

describe('P1 denied reads withhold stored metadata (panel and Rovo explain)', () => {
  const json = (v: unknown) => JSON.stringify(v);

  it('a denied Jira requirement read returns a generic verdict and omits requirement and review fields', async () => {
    const c = await ready();
    const before = data(await c.rpc.getPanel(c.actor, {}));
    expect(before.requirement && before.lastTest && before.lastReview).toBeTruthy();

    c.world.fault(/^GET \/rest\/api\/3\/issue\/\d+\/properties\/tracegate\.revision$/, { status: 403, times: 50 });
    const p: PanelModel = data(await c.rpc.getPanel(c.actor, {}));
    expect(p.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(p.requirement).toBeUndefined();
    expect(p.lastTest).toBeUndefined();
    expect(p.lastReview).toBeUndefined();
    expect(json(p)).not.toContain('DEMO-004');
    expect(json(p)).not.toContain('UTC offset');

    const r = await explainWith(c.deps, rovo(c));
    if (!('evaluation' in r)) throw new Error('rovo unavailable');
    expect(r.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(r.requirement).toBeUndefined();
    expect(r.lastTest).toBeUndefined();
    expect(r.lastReview).toBeUndefined();
    expect(json(r)).not.toContain('DEMO-004');
  });

  it('a denied SOP read omits the page and the stored SOP review', async () => {
    const c = await ready();
    c.world.fault(/^GET \/wiki\/api\/v2\/pages\/\d+$/, { status: 403, times: 50 });
    const p = data(await c.rpc.getPanel(c.actor, {}));
    expect(p.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(p.page).toBeUndefined();
    expect(p.lastReview).toBeUndefined();
    const r = await explainWith(c.deps, rovo(c));
    if (!('evaluation' in r)) throw new Error('rovo unavailable');
    expect(r.page).toBeUndefined();
    expect(r.lastReview).toBeUndefined();
  });

  it('a denied SOP read keeps the Jira-backed requirement, test run and stale verification finding', async () => {
    const c = await ready();
    c.world.fault(/^GET \/wiki\/api\/v2\/pages\/\d+$/, { status: 403, times: 50 });
    const p = data(await c.rpc.getPanel(c.actor, {}));
    expect(p.evaluation).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    expect(p.requirement).toBeDefined();
    expect(p.lastTest).toBeDefined();
    expect(p.evaluation.findings.some((f) => f.code === 'BLOCKED_STALE_VERIFICATION')).toBe(true);
    expect(p.evaluation.findings.some((f) => f.code === 'UNABLE_TO_VERIFY')).toBe(true);
    // SOP-dependent data stays withheld.
    expect(p.page).toBeUndefined();
    expect(p.lastReview).toBeUndefined();
    expect(p.evaluation.findings.some((f) => f.area === 'attestation')).toBe(false);
  });

  it('Rovo draftRemediation reports the SOP review as unassessable, but still drafts verification', async () => {
    const c = await ready();
    c.world.fault(/^GET \/wiki\/api\/v2\/pages\/\d+$/, { status: 403, times: 50 });
    const att = await draftRemediationWith(c.deps, { ...rovo(c), area: 'attestation' });
    expect(att).toMatchObject({ available: false });
    const ver = await draftRemediationWith(c.deps, { ...rovo(c), area: 'verification' });
    expect(ver).toMatchObject({ key: expect.stringMatching(/\/verification$/) });
  });

  it('Rovo draftRemediation is unassessable for both areas when the Jira requirement read is denied', async () => {
    const c = await ready();
    c.world.fault(/^GET \/rest\/api\/3\/issue\/\d+\/properties\/tracegate\.revision$/, { status: 403, times: 50 });
    expect(await draftRemediationWith(c.deps, { ...rovo(c), area: 'verification' })).toMatchObject({ available: false });
    expect(await draftRemediationWith(c.deps, { ...rovo(c), area: 'attestation' })).toMatchObject({ available: false });
  });
});

describe('P1 Rovo keeps unreadable stored state distinct from "no remediation needed"', () => {
  it('a failed KVS read is unavailable for both areas and leaks nothing; a satisfied readable area is null', async () => {
    const c = await ready();
    const real = c.deps.store.load.bind(c.deps.store);
    let down = true;
    c.deps.store.load = async (cloudId) => (down ? { ok: false, cause: 'UPSTREAM' } : real(cloudId));
    for (const area of ['verification', 'attestation'] as const) {
      const r = await draftRemediationWith(c.deps, { ...rovo(c), area });
      expect(r).toMatchObject({ available: false, message: expect.any(String) });
      expect(Object.keys(r as object).sort()).toEqual(['available', 'message']);
      expect(JSON.stringify(r)).not.toMatch(/DEMO-00|Rev \d|TGDEMO|v\d/);
    }

    // Storage back: satisfy verification, then that readable, unblocked area drafts nothing.
    down = false;
    const before = data(await c.rpc.getPanel(c.actor, {}));
    expect(before.evaluation.findings.some((f) => f.area === 'verification')).toBe(true);
    data(await c.rpc.runVerification(c.actor, { requestId: uid(), generation: before.generation, expectedSeq: before.ledgerSeq }));
    const after = data(await c.rpc.getPanel(c.actor, {}));
    expect(after.evaluation.findings.some((f) => f.area === 'verification')).toBe(false);
    expect(await draftRemediationWith(c.deps, { ...rovo(c), area: 'verification' })).toBeNull();
  });

  it('an unmanaged issue on a readable store still returns null', async () => {
    const c = await ready();
    const other = { ...rovo(c), context: { ...rovo(c).context, jira: { issueId: '999999', issueKey: 'ZZ-1', url: `${c.world.site}/browse/ZZ-1` } }, issueKey: 'ZZ-1' };
    expect(await draftRemediationWith(c.deps, { ...other, area: 'verification' })).toBeNull();
  });
});

describe('P1 seed error log hygiene', () => {
  it('logs only step, operation and status for a failed Jira call', async () => {
    const world = new World();
    const rpc = createRpc(makeDeps(world));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      world.fault(/^POST \/rest\/api\/3\/project$/, { status: 500 });
      await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' });
      const lines = spy.mock.calls.filter((c) => c[0] === 'TRACEGATE_SEED_ERROR').map((c) => JSON.parse(c[1] as string) as Record<string, unknown>);
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(Object.keys(l).sort()).toEqual(['operation', 'status', 'step']);
      expect(lines.at(-1)).toEqual({ step: 'stepProject', operation: 'POST /rest/api/3/project', status: 500 });
      expect(JSON.stringify(spy.mock.calls)).not.toContain('fault'); // the fake's response body text
    } finally {
      spy.mockRestore();
    }
  });
});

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

  it('without an app-context ARI, an ambiguous capability list fails closed and creates no workflow', async () => {
    const world = new World();
    const deps = withCaps(
      world,
      ['ari:cloud:ecosystem::extension/app/env-a/static/tracegate-approve', 'ari:cloud:ecosystem::extension/app/env-b/static/tracegate-approve'],
      { validatorExtensionAri: () => undefined },
    );
    const m = await seedAll(createRpc(deps), world);
    expect(m.phase).toBe('SEEDING');
    expect(m.instructions).toContain('Last problem');
    expect((await loadDocOf(deps, world)).scenario.lastError).toBe('AMBIGUOUS');
    expect(world.workflows).toHaveLength(0);
  });

  it('without an app-context ARI, a single unambiguous capability match is used', async () => {
    const world = new World();
    const only = 'ari:cloud:ecosystem::extension/app/env-a/static/tracegate-approve';
    const deps = withCaps(world, [only, only], { validatorExtensionAri: () => undefined });
    const rpc = createRpc(deps);
    expect((await seedAll(rpc, world)).phase).toBe('READY');
    expect(approveKey(world)).toBe(only);
    // Inspection resolves the ARI the same way, so the attached fallback validator is confirmed.
    const checked = data(await rpc.checkSetup(actorFor(world), {}));
    expect(checked).toMatchObject({ workflow: 'CONFIGURED', workflowSource: 'WORKFLOWS_API' });
  });
});

describe('P1 resumed seed never adopts an unrelated project', () => {
  it('refuses a key that became occupied while no projectId is recorded', async () => {
    const world = new World();
    const deps = makeDeps(world);
    const rpc = createRpc(deps);
    world.fault(/^POST \/rest\/api\/3\/project$/, { status: 500 });
    const first = data(await rpc.seed(actorFor(world), { requestId: 'seed-1', spaceId: '100' }));
    expect(first.phase).toBe('SEEDING');
    expect((await loadDocOf(deps, world)).scenario.resources.projectId).toBeUndefined();

    // Someone else takes the key before the resume. It is even a valid classic project.
    world.projects.set('TGDEMO', { id: '77', key: 'TGDEMO', style: 'classic' });
    const resumed = data(await rpc.resume(actorFor(world), { requestId: uid() }));
    expect(resumed.phase).toBe('SEEDING');
    expect(resumed.instructions).toContain('Last problem');

    const doc = await loadDocOf(deps, world);
    expect(doc.scenario.resources.projectId).toBeUndefined();
    expect(doc.scenario.lastError).toBe('SETUP');
    expect(world.workflows).toHaveLength(0);
    expect(world.schemes).toHaveLength(0);
    expect(world.projectScheme.size).toBe(0);
    expect(world.issues).toHaveLength(0);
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

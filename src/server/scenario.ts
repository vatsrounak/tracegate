/**
 * Scenario service: idempotent resumable seeder, instant reset, setup inspection and the negative probe.
 *
 * Seeder (first run, `seed`/`resume`), in order. Each step skips itself when its resource id is already in
 * the stored scenario, looks for its marker before creating, and persists after it finishes:
 *   project -> workflow (+scheme) -> issues -> SOP page (v1..v7, created asUser so ownerId === judge)
 *   -> requirement baseline property -> controlled remote link -> ledger (baselineReviewedVersion = 6)
 * A UI resolver stops at 25 s, so the seeder works against `deps.seedBudgetMs` and returns SEEDING when
 * it runs out; the Setup page calls `resume` to continue.
 *
 * Instant reset reuses the same Change issue, SOP page and remote link: reopen the issue, publish one
 * clean baseline version vN (seeded Rev 3 review at v(N-1)), then write `generation + 1` in one document.
 * The page is never deleted or recreated.
 */
import { baselineLedger, beginReset, advanceSeed, completeReset, completeSeed, markRecovery, seedFingerprint, startSeed } from '../core/lifecycle';
import type { Step } from '../core/lifecycle';
import { createPage, getPageSnapshot, listSpaces, updatePage } from '../integrations/confluence';
import {
  addSopRemoteLink,
  createCompanyManagedProject,
  createIssue,
  getIssueStatus,
  getTransitions,
  inspectWorkflowValidator,
  resolveSopViaRemoteLink,
  transitionIssue,
  writeRequirementBaseline,
} from '../integrations/jira';
import { pageIdFromUrl } from '../integrations/links';
import type {
  Command,
  ConfluenceSnapshot,
  ID,
  PanelModel,
  Read,
  RequirementRevision,
  Resources,
  RPC,
  RpcResult,
  SetupModel,
  TenantStoreDoc,
  UnknownCause,
} from '../shared/contracts';
import { fenceOf, type Actor, type Deps } from './deps';
import { buildPanel, evaluateDoc } from './evaluation';
import { ensureWorkflow, ensureWorkflowScheme, findIssueByLabel, findIssueType, getProject, linkIssues, withSeedDiagnostics, type ProjectInfo } from './jira-setup';
import { conflict, denied, fromFailure, invalid, ok, projectKeyInUse, unavailable } from './result';
import { BASELINE_REVIEWED_VERSION, SEEDED_PAGE_VERSION, SOP_BASE_TITLE, findPageByTitle, sopBody } from './sop';

export const DEFAULT_PROJECT_KEY = 'TGDEMO';
export const REV3_TEXT = 'Exported device event log must include the event time.';
export const REV4_TEXT =
  'Exported device event log must also include the UTC offset, so reviewers can distinguish two events recorded across a clock change.';

const causeText: Record<UnknownCause, string> = {
  ACCESS: 'a permission was denied',
  MISSING: 'something expected was not found',
  EMPTY: 'a lookup returned nothing',
  AMBIGUOUS: 'more than one match was found',
  PARTIAL: 'a result was incomplete',
  BAD_DATA: 'an unexpected response came back',
  TIMEOUT: 'a call timed out',
  UPSTREAM: 'an Atlassian service returned an error',
  SETUP: 'the project or workflow is not set up as expected',
  CONFLICT: 'another change happened at the same time',
};

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

class Stop extends Error {
  readonly why: UnknownCause | 'BUDGET';
  constructor(why: UnknownCause | 'BUDGET') {
    super(why);
    this.why = why;
  }
}

const need = <T>(r: Read<T>): T => {
  if (!r.ok) throw new Stop(r.cause);
  return r.value;
};

const siteBase = (actor: Actor, pageUrl?: string): string | undefined => {
  if (actor.siteUrl) return actor.siteUrl.replace(/\/+$/, '');
  const m = pageUrl ? /^(https:\/\/[^/]+)\/wiki\//.exec(pageUrl) : null;
  return m?.[1];
};

async function loadDoc(deps: Deps, cloudId: ID): Promise<Read<TenantStoreDoc | null>> {
  return deps.store.load(cloudId);
}

// ---------------------------------------------------------------------------------------------
// Setup model
// ---------------------------------------------------------------------------------------------

type WorkflowState = SetupModel['workflow'];

const projectMarker = (scenarioId: ID): string => `TraceGate demo scenario ${scenarioId}.`;

function ownsProject(project: ProjectInfo, doc: TenantStoreDoc): boolean {
  return project.classic && project.description.includes(projectMarker(doc.scenario.scenarioId));
}

async function projectKeyCollision(deps: Deps, doc: TenantStoreDoc): Promise<Read<boolean>> {
  const { phase, step, resources } = doc.scenario;
  if (phase !== 'SEEDING' || step !== 'start' || resources.projectId) return { ok: true, value: false };
  const found = await getProject(deps.jiraUser, resources.projectKey ?? DEFAULT_PROJECT_KEY);
  return found.ok ? { ok: true, value: !!found.value && !ownsProject(found.value, doc) } : found;
}

function instructionsFor(doc: TenantStoreDoc | null, workflow: WorkflowState): string {
  const phase = doc?.scenario.phase ?? 'EMPTY';
  const mode = doc?.scenario.linkMode;
  if (phase === 'EMPTY') {
    return 'Pick a Confluence space and press Seed demo. One Atlassian account is enough for the whole demo.';
  }
  if (phase === 'SEEDING') {
    const why = doc?.scenario.lastError ? ` Last problem: ${causeText[doc.scenario.lastError]}.` : '';
    return `Setup has not finished.${why} Press Resume setup; completed steps are never repeated.`;
  }
  if (phase === 'RESETTING' || phase === 'RECOVERY') {
    return 'A reset did not finish. Press Resume setup to complete it; the SOP and the change issue are reused.';
  }
  const link =
    mode === 'TEAMWORK_GRAPH'
      ? ' The SOP is resolved through Teamwork Graph; a newly created link can take about a minute to be indexed.'
      : ' The Teamwork Graph query is not configured on this site, so the SOP is resolved through the Jira remote link.';
  if (workflow === 'CONFIGURED' || workflow === 'PROBE_CONFIRMED') {
    return `Ready. Open the demo change and try Approve: it stays blocked until Rev 4 evidence is recorded.${link}`;
  }
  return `The demo is seeded, but the TraceGate approval gate is not confirmed on the In Review to Approved transition. Attach it as described below, then press Check approval gate.${link}`;
}

async function inspect(deps: Deps, doc: TenantStoreDoc): Promise<Pick<SetupModel, 'workflow' | 'workflowSource'>> {
  const r = doc.scenario.resources;
  let workflow: WorkflowState = 'UNKNOWN';
  let workflowSource: SetupModel['workflowSource'];
  // Only the app's own trusted extension ARI can identify our validator. Without it the identity is
  // unknown: neither a suffix-matched capability nor an older stored probe may stand in for it.
  const trusted = deps.validatorExtensionAri();
  if (!trusted) return { workflow: 'UNKNOWN' };
  if (r.projectId && r.changeIssueTypeId && r.approvedStatusId) {
    const i = await inspectWorkflowValidator(deps.jiraUser, {
      projectId: r.projectId,
      issueTypeId: r.changeIssueTypeId,
      toStatusId: r.approvedStatusId,
      extensionAri: trusted,
      ...(r.approveTransitionId ? { transitionId: r.approveTransitionId } : {}),
    });
    workflow = i.state;
    workflowSource = i.source;
  }
  // An older probe result only stands in when live inspection could not tell. A live MISSING wins.
  if (workflow === 'UNKNOWN' && doc.scenario.workflowProbe?.blocked) {
    workflow = 'PROBE_CONFIRMED';
    workflowSource = 'NEGATIVE_PROBE';
  }
  return { workflow, ...(workflowSource ? { workflowSource } : {}) };
}

async function setupModel(deps: Deps, actor: Actor, doc: TenantStoreDoc | null, check: boolean): Promise<SetupModel> {
  const phase = doc?.scenario.phase ?? 'EMPTY';
  const linkMode = doc?.scenario.linkMode ?? (deps.twgQueryKey ? 'TEAMWORK_GRAPH' : 'JIRA_REMOTE_LINK_FALLBACK');
  let insp: Pick<SetupModel, 'workflow' | 'workflowSource'> = { workflow: 'UNKNOWN' };
  if (doc && (check || phase === 'READY')) {
    try {
      insp = await inspect(deps, doc);
    } catch {
      insp = { workflow: 'UNKNOWN' };
    }
  }
  let spaces: SetupModel['spaces'];
  if (!doc) {
    const s = await listSpaces(deps.confUser).catch((): Read<never[]> => ({ ok: false, cause: 'UPSTREAM' }));
    if (s.ok) spaces = s.value;
  }
  const changeKey = doc?.scenario.resources.changeKey;
  const base = siteBase(actor);
  let collision: SetupModel['projectKeyCollision'];
  let instructions = instructionsFor(doc, insp.workflow);
  if (doc && phase === 'SEEDING') {
    const occupied = await projectKeyCollision(deps, doc);
    if (occupied.ok && occupied.value) {
      const key = doc.scenario.resources.projectKey ?? DEFAULT_PROJECT_KEY;
      const canReplace = doc.scenario.ownerId === actor.accountId;
      collision = { key, canReplace, expectedSeq: doc.scenario.seq };
      instructions = `Another Jira project uses ${key}. ` + (canReplace
        ? 'Choose an unused key to continue setup in the same Confluence space.'
        : 'Ask the person who started setup to choose an unused key.');
    }
  }
  return {
    phase,
    linkMode,
    workflow: insp.workflow,
    ...(insp.workflowSource ? { workflowSource: insp.workflowSource } : {}),
    step: doc?.scenario.step ?? 'none',
    ...(changeKey && base ? { changeUrl: `${base}/browse/${changeKey}` } : {}),
    instructions,
    ...(collision ? { projectKeyCollision: collision } : {}),
    ...(spaces ? { spaces } : {}),
  };
}

export async function getSetup(deps: Deps, actor: Actor): Promise<RpcResult<SetupModel>> {
  const doc = await loadDoc(deps, actor.cloudId);
  if (!doc.ok) return unavailable();
  return ok(await setupModel(deps, actor, doc.value, false));
}

// ---------------------------------------------------------------------------------------------
// Seeder
// ---------------------------------------------------------------------------------------------

interface Run {
  deps: Deps;
  actor: Actor;
  doc: TenantStoreDoc;
  started: number;
  snapshot?: ConfluenceSnapshot;
}

const res = (run: Run): Resources => run.doc.scenario.resources;

function checkBudget(run: Run): void {
  if (run.deps.nowMs() - run.started > run.deps.seedBudgetMs) throw new Stop('BUDGET');
}

/** Merge resources into the scenario and persist (fenced). */
async function commit(run: Run, step: string, resources: Resources = {}): Promise<void> {
  const adv = advanceSeed(run.doc, step, resources);
  if (!adv.ok) throw new Stop('CONFLICT');
  const saved = await run.deps.store.save(run.doc.scenario.cloudId, adv.doc, fenceOf(run.doc));
  if (!saved.ok) throw new Stop(saved.cause);
  run.doc = adv.doc;
}

async function stepProject(run: Run): Promise<void> {
  const { deps, actor } = run;
  const jira = withSeedDiagnostics('stepProject', deps.jiraUser);
  if (!res(run).projectId) {
    checkBudget(run);
    const key = res(run).projectKey ?? DEFAULT_PROJECT_KEY;
    const marker = projectMarker(run.doc.scenario.scenarioId);
    const existing = need(await getProject(jira, key));
    if (existing) {
      // A recorded projectId normally proves ownership. After an interrupted run (project created, save
      // failed) the only proof is the scenario marker written in the create request. Anything else that
      // occupies the key belongs to someone else: never adopt it or assign the demo workflow scheme to it.
      if (!ownsProject(existing, run.doc)) throw new Stop('SETUP');
      await commit(run, 'project', { projectId: existing.id, projectKey: existing.key });
    } else {
      const made = need(
        await createCompanyManagedProject(jira, { key, name: 'TraceGate Demo', leadAccountId: actor.accountId, description: marker }),
      );
      await commit(run, 'project', { projectId: made.id, projectKey: made.key });
    }
  }
  if (!res(run).changeIssueTypeId) {
    checkBudget(run);
    const typeId = need(await findIssueType(jira, res(run).projectId!));
    await commit(run, 'project', { changeIssueTypeId: typeId });
  }
}

async function stepWorkflow(run: Run): Promise<void> {
  const { deps } = run;
  if (res(run).approvedStatusId) return;
  checkBudget(run);
  const ari = deps.validatorExtensionAri();
  if (!ari) throw new Stop('SETUP');
  const key = res(run).projectKey!;
  const workflowName = `TraceGate Workflow (${key})`;
  const ids = need(await ensureWorkflow(deps.jiraUser, { name: workflowName, validatorExtensionAri: ari }));
  need(
    await ensureWorkflowScheme(deps.jiraUser, {
      projectId: res(run).projectId!,
      workflowName,
      schemeName: `TraceGate Scheme (${key})`,
    }),
  );
  await commit(run, 'workflow', {
    approvedStatusId: ids.approvedStatusId,
    approveTransitionId: ids.approveTransitionId,
    reopenTransitionId: ids.reopenTransitionId,
  });
}

const ISSUE_SPECS = {
  change: {
    idKey: 'changeId',
    keyKey: 'changeKey',
    summary: 'Change: export device event log with UTC offset (Rev 4)',
    description: 'Approval of this change requires revision-bound verification and an SOP impact review for Requirement Rev 4.',
  },
  requirement: {
    idKey: 'requirementId',
    keyKey: undefined,
    summary: 'Requirement Rev 4: exported device event log includes the UTC offset',
    description: REV4_TEXT,
  },
  test: {
    idKey: 'testId',
    keyKey: undefined,
    summary: 'Verification test: device event log export (last passed on Rev 3)',
    description: 'Historical PASS recorded against Rev 3 (build DEMO-003). Rev 4 (build DEMO-004) needs its own run.',
  },
} as const;

async function stepIssues(run: Run): Promise<void> {
  const { deps } = run;
  const projectKey = res(run).projectKey!;
  const marker = run.doc.scenario.scenarioId;
  for (const kind of ['change', 'requirement', 'test'] as const) {
    const spec = ISSUE_SPECS[kind];
    if (res(run)[spec.idKey]) continue;
    checkBudget(run);
    const label = `tg-${marker}-${kind}`;
    const found = need(await findIssueByLabel(deps.jiraUser, projectKey, label));
    const issue =
      found ??
      need(
        await createIssue(deps.jiraUser, {
          projectKey,
          issueType: 'Task',
          summary: spec.summary,
          description: spec.description,
          labels: [label, 'tracegate'],
        }),
      );
    await commit(run, `issue:${kind}`, {
      [spec.idKey]: issue.id,
      ...(spec.keyKey ? { [spec.keyKey]: issue.key } : {}),
    });
    if (!found && kind !== 'change' && res(run).changeKey) await linkIssues(deps.jiraUser, res(run).changeKey!, issue.key);
  }
  // Confirm the gated transition really exists on the Change issue (it must be In Review).
  if (!SEED_AFTER_ISSUES.includes(run.doc.scenario.step)) {
    await confirmApprove(run);
    await commit(run, 'issues');
  }
}

const SEED_AFTER_ISSUES = ['issues', 'page:title', 'page:created', 'page:ready', 'baseline', 'link'];

async function confirmApprove(run: Run): Promise<void> {
  const { deps } = run;
  checkBudget(run);
  const transitions = need(await getTransitions(deps.jiraUser, res(run).changeId!));
  const approve = transitions.find((t) => t.name === 'Approve');
  if (!approve) throw new Stop('SETUP');
  if (approve.id !== res(run).approveTransitionId || approve.toStatusId !== res(run).approvedStatusId) {
    await commit(run, 'issues', { approveTransitionId: approve.id, approvedStatusId: approve.toStatusId });
  }
}

async function stepPage(run: Run): Promise<void> {
  const { deps, actor } = run;
  if (['page:ready', 'baseline', 'link'].includes(run.doc.scenario.step)) return;
  const spaceId = res(run).spaceId!;
  if (!res(run).pageTitle) {
    checkBudget(run);
    const base = need(await findPageByTitle(deps.confUser, spaceId, SOP_BASE_TITLE));
    const title = base ? `${SOP_BASE_TITLE} (TraceGate ${run.doc.scenario.scenarioId.slice(0, 6)})` : SOP_BASE_TITLE;
    await commit(run, 'page:title', { pageTitle: title });
  }
  const title = res(run).pageTitle!;
  if (!res(run).pageId) {
    checkBudget(run);
    const adopted = need(await findPageByTitle(deps.confUser, spaceId, title));
    const id = adopted ?? need(await createPage(deps.confUser, { spaceId, title, body: sopBody(1) })).id;
    await commit(run, 'page:created', { pageId: id });
  }
  const pageId = res(run).pageId!;
  checkBudget(run);
  let snap = need(await getPageSnapshot({ http: deps.confUser, cloudId: actor.cloudId, pageId, deadlineMs: 8000 }));
  while (snap.version < SEEDED_PAGE_VERSION) {
    checkBudget(run);
    const next = snap.version + 1;
    need(
      await updatePage(deps.confUser, {
        pageId,
        title,
        body: sopBody(next),
        version: next,
        message: next === SEEDED_PAGE_VERSION ? 'Heading corrected' : `Draft ${next}`,
      }),
    );
    snap = need(await getPageSnapshot({ http: deps.confUser, cloudId: actor.cloudId, pageId, deadlineMs: 8000 }));
  }
  // The judge must own the SOP: the owner impact review is only valid when reviewerId === page.ownerId.
  if (snap.ownerId !== run.doc.scenario.ownerId) throw new Stop('SETUP');
  run.snapshot = snap;
  await commit(run, 'page:ready');
}

function revisions(run: Run, ownerId: ID): { rev3: RequirementRevision; rev4: RequirementRevision } {
  const r = res(run);
  const rev4: RequirementRevision = {
    requirementIssueId: r.requirementId!,
    rev: 4,
    text: REV4_TEXT,
    buildId: 'DEMO-004',
    testIssueId: r.testId!,
    expectedPageId: r.pageId!,
    expectedSpaceId: r.spaceId!,
    ownerId,
  };
  return { rev4, rev3: { ...rev4, rev: 3, text: REV3_TEXT, buildId: 'DEMO-003' } };
}

async function stepBaseline(run: Run): Promise<void> {
  if (['baseline', 'link'].includes(run.doc.scenario.step)) return;
  checkBudget(run);
  const { rev4 } = revisions(run, run.doc.scenario.ownerId);
  need(await writeRequirementBaseline(run.deps.jiraUser, rev4));
  await commit(run, 'baseline');
}

async function stepLink(run: Run): Promise<void> {
  const { deps, actor } = run;
  if (res(run).remoteLinkId) return;
  checkBudget(run);
  const changeId = res(run).changeId!;
  const existing = await resolveSopViaRemoteLink({ http: deps.jiraUser, cloudId: actor.cloudId, issueId: changeId });
  if (existing.ok) {
    if (existing.value.pageId !== res(run).pageId) throw new Stop('CONFLICT');
    await commit(run, 'link', { remoteLinkId: existing.value.sourceId });
    return;
  }
  if (existing.cause !== 'EMPTY' && existing.cause !== 'MISSING') throw new Stop(existing.cause);
  const pageId = res(run).pageId!;
  const read = run.snapshot
    ? undefined
    : await getPageSnapshot({ http: deps.confUser, cloudId: actor.cloudId, pageId, deadlineMs: 8000 });
  const snap = run.snapshot ?? (read?.ok ? read.value : undefined);
  const base = siteBase(actor, snap?.webUrl);
  const url = snap?.webUrl && pageIdFromUrl(snap.webUrl) === pageId ? snap.webUrl : base ? `${base}/wiki/pages/viewpage.action?pageId=${pageId}` : '';
  if (!url) throw new Stop('SETUP');
  const link = need(await addSopRemoteLink(deps.jiraUser, changeId, { url, title: `TraceGate SOP: ${res(run).pageTitle}` }));
  await commit(run, 'link', { remoteLinkId: link.id });
}

async function finishSeed(run: Run): Promise<void> {
  const { deps } = run;
  const { rev3, rev4 } = revisions(run, run.doc.scenario.ownerId);
  const ledger = baselineLedger({
    generation: run.doc.scenario.generation,
    rev3,
    rev4,
    reviewedVersion: BASELINE_REVIEWED_VERSION,
    reviewerId: run.doc.scenario.ownerId,
    runId: deps.newId(),
    attestationId: deps.newId(),
    now: deps.now(),
  });
  const cleared: TenantStoreDoc = { scenario: { ...run.doc.scenario, lastError: undefined }, ledger: run.doc.ledger };
  const done = completeSeed(cleared, ledger, { baselineReviewedVersion: BASELINE_REVIEWED_VERSION });
  if (!done.ok) throw new Stop('CONFLICT');
  const saved = await deps.store.save(run.doc.scenario.cloudId, done.doc, fenceOf(run.doc));
  if (!saved.ok) throw new Stop(saved.cause);
  run.doc = done.doc;
}

async function runSeed(deps: Deps, actor: Actor, doc: TenantStoreDoc): Promise<TenantStoreDoc> {
  const run: Run = { deps, actor, doc, started: deps.nowMs() };
  try {
    await stepProject(run);
    await stepWorkflow(run);
    await stepIssues(run);
    await stepPage(run);
    await stepBaseline(run);
    await stepLink(run);
    await finishSeed(run);
  } catch (e) {
    const cause: UnknownCause | 'BUDGET' = e instanceof Stop ? e.why : 'UPSTREAM';
    console.log('TRACEGATE_SEED_STOP', { step: run.doc.scenario.step, cause });
    if (cause !== 'BUDGET' && cause !== 'CONFLICT') {
      // Remember why we stopped so Setup can say so. Best effort.
      const next: TenantStoreDoc = { scenario: { ...run.doc.scenario, lastError: cause }, ledger: run.doc.ledger };
      const saved = await deps.store.save(run.doc.scenario.cloudId, next, fenceOf(run.doc)).catch(() => undefined);
      if (saved?.ok) run.doc = next;
    }
  }
  return run.doc;
}

/** Once TWG_QUERY_KEY is configured, an already-seeded fallback scenario switches to Teamwork Graph. */
async function upgradeLinkMode(deps: Deps, doc: TenantStoreDoc): Promise<TenantStoreDoc> {
  if (!deps.twgQueryKey || doc.scenario.linkMode !== 'JIRA_REMOTE_LINK_FALLBACK' || doc.scenario.phase !== 'READY') return doc;
  const next: TenantStoreDoc = { scenario: { ...doc.scenario, linkMode: 'TEAMWORK_GRAPH' }, ledger: doc.ledger };
  const saved = await deps.store.save(doc.scenario.cloudId, next, fenceOf(doc)).catch(() => undefined);
  return saved?.ok ? next : doc;
}

const toResult = (step: Step): RpcResult<never> | undefined => (step.ok ? undefined : fromFailure(step.error));

/** `seed`: idempotent by `requestId` + settings fingerprint, safe against double clicks. */
export async function seedScenario(
  deps: Deps,
  actor: Actor,
  p: { requestId: ID; spaceId: ID; projectKey?: string },
): Promise<RpcResult<SetupModel>> {
  const loaded = await loadDoc(deps, actor.cloudId);
  if (!loaded.ok) return unavailable();
  const started = startSeed(loaded.value, {
    cloudId: actor.cloudId,
    scenarioId: deps.newId(),
    ownerId: actor.accountId,
    linkMode: deps.twgQueryKey ? 'TEAMWORK_GRAPH' : 'JIRA_REMOTE_LINK_FALLBACK',
    requestId: p.requestId,
    spaceId: p.spaceId,
    ...(p.projectKey ? { projectKey: p.projectKey } : {}),
  });
  const bad = toResult(started);
  if (bad) return bad;
  if (!started.ok) return unavailable();

  let doc = started.doc;
  if (!started.replay) {
    // A fresh seed must not adopt a project TraceGate does not own: the demo workflow scheme can only be
    // assigned to an empty project, and an unrelated project would be silently reconfigured. Checked
    // before any state is persisted. Resuming a scenario that already stores this key skips this branch.
    const wanted = p.projectKey ?? DEFAULT_PROJECT_KEY;
    const owned = loaded.value?.scenario.resources.projectKey === wanted;
    if (!owned) {
      const existing = await getProject(withSeedDiagnostics('seedPrecheck', deps.jiraUser), wanted);
      if (!existing.ok) return existing.cause === 'BAD_DATA' ? invalid() : unavailable();
      if (existing.value) return projectKeyInUse();
    }
    const written = loaded.value
      ? await deps.store.save(actor.cloudId, doc, fenceOf(loaded.value))
      : await deps.store.create(actor.cloudId, doc);
    if (!written.ok) {
      // Lost a race with another first click: report whatever the winner stored, do not run steps twice.
      const again = await loadDoc(deps, actor.cloudId);
      return again.ok ? ok(await setupModel(deps, actor, again.value, false)) : unavailable();
    }
  }
  if (doc.scenario.phase === 'SEEDING') doc = await runSeed(deps, actor, doc);
  return ok(await setupModel(deps, actor, doc, false));
}

/** `resume`: continue an interrupted seed, or finish an interrupted reset. */
export async function resumeScenario(deps: Deps, actor: Actor, p: RPC['resume'][0]): Promise<RpcResult<SetupModel>> {
  const loaded = await loadDoc(deps, actor.cloudId);
  if (!loaded.ok) return unavailable();
  let doc = loaded.value;
  if (p.replacement) {
    if (!doc) return conflict();
    const { scenario } = doc;
    if (scenario.ownerId !== actor.accountId) return denied();
    if (!scenario.resources.spaceId) return conflict();
    const { projectKey, expectedSeq } = p.replacement;
    const fingerprint = seedFingerprint(scenario.resources.spaceId, projectKey);
    if (scenario.seedRequest?.requestId === p.requestId) {
      return scenario.seedRequest.fingerprint === fingerprint
        ? ok(await setupModel(deps, actor, doc, false)) : conflict();
    }
    if (scenario.seq !== expectedSeq) return conflict();
    const occupied = await projectKeyCollision(deps, doc);
    if (!occupied.ok) return unavailable();
    if (!occupied.value) return conflict();
    if (projectKey === (scenario.resources.projectKey ?? DEFAULT_PROJECT_KEY)) return projectKeyInUse();
    const candidate = await getProject(deps.jiraUser, projectKey);
    if (!candidate.ok) return unavailable();
    if (candidate.value) return projectKeyInUse();
    const updated: TenantStoreDoc = {
      ...doc,
      scenario: {
        ...scenario,
        resources: { ...scenario.resources, projectKey },
        seedRequest: { requestId: p.requestId, fingerprint },
        seq: scenario.seq + 1,
        lastError: undefined,
      },
    };
    const saved = await deps.store.save(actor.cloudId, updated, fenceOf(doc));
    if (!saved.ok) return saved.cause === 'CONFLICT' ? conflict() : unavailable();
    doc = updated;
  }
  if (!doc) return ok(await setupModel(deps, actor, null, false));
  if (doc.scenario.phase === 'SEEDING') {
    doc = await runSeed(deps, actor, doc);
  } else if ((doc.scenario.phase === 'RESETTING' || doc.scenario.phase === 'RECOVERY') && doc.ledger) {
    if (!isResetOwner(doc, actor.accountId)) return fromFailure('DENIED'); // reset recovery is owner-only too
    const cmd: Command = { requestId: `recover-${deps.newId()}`, generation: doc.scenario.generation, expectedSeq: doc.ledger.seq };
    const resetting: TenantStoreDoc =
      doc.scenario.phase === 'RESETTING' ? doc : { scenario: { ...doc.scenario, phase: 'RESETTING', step: 'resetting' }, ledger: doc.ledger };
    if (resetting !== doc) {
      const saved = await deps.store.save(actor.cloudId, resetting, fenceOf(doc));
      if (!saved.ok) return conflict();
    }
    const done = await performReset(deps, actor, resetting, cmd);
    if (done.ok) {
      doc = done.value;
    } else {
      const again = await loadDoc(deps, actor.cloudId);
      doc = again.ok && again.value ? again.value : resetting;
    }
  }
  doc = await upgradeLinkMode(deps, doc);
  return ok(await setupModel(deps, actor, doc, false));
}

// ---------------------------------------------------------------------------------------------
// checkSetup (strictly read-only workflow inspection)
// ---------------------------------------------------------------------------------------------

/**
 * Inspect the workflow through the Jira workflows API only. This never transitions an issue: the
 * "Check approval gate" button must not be able to approve real work. The one write it may make is
 * dropping a stored negative-probe result that live inspection now contradicts (state MISSING).
 */
export async function checkSetup(deps: Deps, actor: Actor): Promise<RpcResult<SetupModel>> {
  const loaded = await loadDoc(deps, actor.cloudId);
  if (!loaded.ok) return unavailable();
  let doc = loaded.value;
  if (!doc) return ok(await setupModel(deps, actor, null, false));

  const insp = await inspect(deps, doc).catch((): Awaited<ReturnType<typeof inspect>> => ({ workflow: 'UNKNOWN' }));
  if (insp.workflow === 'MISSING' && doc.scenario.workflowProbe) {
    const { workflowProbe: _stale, ...scenario } = doc.scenario;
    const next: TenantStoreDoc = { scenario, ledger: doc.ledger };
    const saved = await deps.store.save(doc.scenario.cloudId, next, fenceOf(doc)).catch(() => undefined);
    if (saved?.ok) doc = next;
  }
  return ok(await setupModel(deps, actor, doc, true));
}

// ---------------------------------------------------------------------------------------------
// Instant reset
// ---------------------------------------------------------------------------------------------

async function reopenChange(deps: Deps, doc: TenantStoreDoc): Promise<Read<null>> {
  const r = doc.scenario.resources;
  if (!r.changeId || !r.reopenTransitionId) return { ok: false, cause: 'SETUP' };
  const status = await getIssueStatus(deps.jiraUser, r.changeId);
  if (!status.ok) return status;
  if (status.value.statusName === 'In Review') return { ok: true, value: null };
  const t = await transitionIssue(deps.jiraUser, r.changeId, r.reopenTransitionId);
  if (t.ok) return { ok: true, value: null };
  return { ok: false, cause: t.blocked ? 'CONFLICT' : t.cause };
}

/** Publish the clean baseline as the next version. Retries once when someone edited at the same moment. */
async function restoreBaselinePage(deps: Deps, doc: TenantStoreDoc): Promise<Read<{ version: number }>> {
  const r = doc.scenario.resources;
  if (!r.pageId) return { ok: false, cause: 'SETUP' };
  const title = r.pageTitle ?? SOP_BASE_TITLE;
  for (let attempt = 0; attempt < 2; attempt++) {
    const snap = await getPageSnapshot({ http: deps.confUser, cloudId: doc.scenario.cloudId, pageId: r.pageId, deadlineMs: 5000 });
    if (!snap.ok) return snap;
    const put = await updatePage(deps.confUser, {
      pageId: r.pageId,
      title,
      body: sopBody(SEEDED_PAGE_VERSION),
      version: snap.value.version + 1,
      message: 'TraceGate reset: baseline restored',
    });
    if (put.ok || put.cause !== 'CONFLICT') return put;
  }
  return { ok: false, cause: 'CONFLICT' };
}

/** Side effects and the final atomic write for a document that is already in RESETTING. */
async function performReset(deps: Deps, actor: Actor, resetting: TenantStoreDoc, cmd: Command): Promise<Read<TenantStoreDoc>> {
  const t0 = deps.nowMs();
  const ledger = resetting.ledger!;
  const rev3 = ledger.revisions.find((v) => v.rev === 3);
  const fail = async (cause: UnknownCause): Promise<Read<TenantStoreDoc>> => {
    const rec = markRecovery(resetting, cause);
    await deps.store.save(actor.cloudId, rec, fenceOf(resetting)).catch(() => undefined);
    return { ok: false, cause };
  };
  if (!rev3) return fail('BAD_DATA');

  const [reopened, page] = await Promise.all([reopenChange(deps, resetting), restoreBaselinePage(deps, resetting)]);
  if (!reopened.ok) return fail(reopened.cause);
  if (!page.ok) return fail(page.cause);

  const done = completeReset(resetting, cmd, {
    newPageVersion: page.value.version,
    rev3,
    runId: deps.newId(),
    attestationId: deps.newId(),
    now: deps.now(),
  });
  if (!done.ok) return fail('CONFLICT');
  const saved = await deps.store.save(actor.cloudId, done.doc, fenceOf(resetting));
  if (!saved.ok) return fail(saved.cause);
  console.log('TRACEGATE_RESET_MS', deps.nowMs() - t0);
  return { ok: true, value: done.doc };
}

/** Reset rewrites the shared SOP and clears the evidence, so only the seed owner (who also owns the SOP) may run it. */
export const isResetOwner = (doc: TenantStoreDoc, accountId: ID): boolean => !!accountId && doc.scenario.ownerId === accountId;

export async function resetScenario(deps: Deps, actor: Actor, cmd: Command): Promise<RpcResult<PanelModel>> {
  const loaded = await loadDoc(deps, actor.cloudId);
  if (!loaded.ok) return unavailable();
  const doc = loaded.value;
  if (!doc?.ledger || !actor.issueId || doc.scenario.resources.changeId !== actor.issueId) return fromFailure('DENIED');
  if (!isResetOwner(doc, actor.accountId)) return fromFailure('DENIED');

  const begun = beginReset(doc, cmd);
  if (!begun.ok) return fromFailure(begun.error);

  let current = begun.doc;
  if (!begun.replay) {
    const saved = await deps.store.save(actor.cloudId, begun.doc, fenceOf(doc));
    if (!saved.ok) return conflict();
    const done = await performReset(deps, actor, begun.doc, cmd);
    if (!done.ok) return unavailable();
    current = await upgradeLinkMode(deps, done.value);
  }
  const ev = await evaluateDoc(deps, { cloudId: actor.cloudId, issueId: actor.issueId, surface: 'PANEL' }, current);
  return ok(buildPanel(ev, actor.accountId));
}

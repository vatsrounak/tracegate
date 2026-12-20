/**
 * The single evaluation service. `jira:issuePanel` (via resolvers), `jira:workflowValidator` and the
 * Rovo actions all call `evaluateIssue`, which loads the evidence and hands it to the pure
 * `src/core/evaluate.ts`. A UI result is never an authorization token: the validator evaluates live.
 *
 * Loads in parallel, each read bounded by `deps.deadlineMs`:
 *  - KVS document `{ scenario, ledger }` (first, it decides what else to read)
 *  - Jira requirement baseline (issue property on the Requirement issue)
 *  - SOP link: Teamwork Graph for PANEL/ROVO (asUser) in TEAMWORK_GRAPH mode, otherwise the controlled
 *    Jira remote link (asUser for PANEL/ROVO in fallback mode, asApp for VALIDATOR, which cannot call Graph)
 *  - live Confluence v2 page metadata
 *
 * Fail closed: any read that is missing, empty, ambiguous, malformed, timed out or denied becomes an
 * `{ ok: false, cause }` input, which the evaluator turns into UNABLE_TO_VERIFY with allow = false.
 */
import { evaluate, latestAttestation, latestRun } from '../core/evaluate';
import { getPageSnapshot } from '../integrations/confluence';
import { resolveSopViaGraph } from '../integrations/graph';
import { causeForThrown, withDeadline } from '../integrations/http';
import { readRequirementBaseline, resolveSopViaRemoteLink } from '../integrations/jira';
import type {
  ConfluenceSnapshot,
  EvalInput,
  EvalSurface,
  Evaluation,
  GraphResolution,
  ID,
  PanelModel,
  Read,
  RequirementRevision,
  ScenarioState,
  TenantStoreDoc,
  UnknownCause,
} from '../shared/contracts';
import type { Deps } from './deps';
import { SCENARIO_NOTE } from './sop';

export interface EvalContext {
  cloudId: ID;
  issueId: ID;
  surface: EvalSurface;
}

export interface EvalResult {
  input: EvalInput;
  evaluation: Evaluation;
  /** The document the evaluation was based on (null when none exists or it could not be read). */
  doc: TenantStoreDoc | null;
  /** True when `issueId` is the controlled Change issue of a seeded scenario. */
  managed: boolean;
  /** Set only when the KVS read itself failed (not when it succeeded and found nothing or another issue). */
  storeUnreadable?: UnknownCause;
}

const unreadable = (cause: UnknownCause): { ok: false; cause: UnknownCause } => ({ ok: false, cause });

/** Bound a read and map any throw to a cause. Never throws. */
async function guard<T>(work: () => Promise<Read<T>>, ms: number): Promise<Read<T>> {
  try {
    return await withDeadline(work(), ms);
  } catch (e) {
    return unreadable(causeForThrown(e));
  }
}

function placeholderState(cloudId: ID, phase: ScenarioState['phase']): ScenarioState {
  return {
    schema: 1,
    cloudId,
    scenarioId: 'none',
    linkMode: 'TEAMWORK_GRAPH',
    generation: 1,
    seq: 0,
    phase,
    step: 'none',
    ownerId: 'none',
    resources: {},
  };
}

function readLink(deps: Deps, ctx: EvalContext, state: ScenarioState): Promise<GraphResolution> {
  const base = { cloudId: ctx.cloudId, issueId: ctx.issueId, deadlineMs: deps.deadlineMs };
  if (ctx.surface === 'VALIDATOR') return resolveSopViaRemoteLink({ ...base, http: deps.jiraApp });
  if (state.linkMode === 'TEAMWORK_GRAPH') {
    return resolveSopViaGraph({ ...base, request: deps.twg, queryKey: deps.twgQueryKey });
  }
  return resolveSopViaRemoteLink({ ...base, http: deps.jiraUser });
}

async function readPage(deps: Deps, ctx: EvalContext, pageId: ID): Promise<Read<ConfluenceSnapshot>> {
  const base = { cloudId: ctx.cloudId, pageId, deadlineMs: deps.deadlineMs };
  if (ctx.surface !== 'VALIDATOR') return getPageSnapshot({ ...base, http: deps.confUser });
  const first = await getPageSnapshot({ ...base, http: deps.confApp });
  if (first.ok || (first.cause !== 'ACCESS' && first.cause !== 'MISSING')) return first;
  // The app user may not be able to see a page the judge created. Try the invoking user; any failure
  // (including "needs authentication" outside a user context) keeps the original cause.
  try {
    const second = await getPageSnapshot({ ...base, http: deps.confUser });
    return second.ok ? second : first;
  } catch {
    return first;
  }
}

export async function evaluateIssue(deps: Deps, ctx: EvalContext): Promise<EvalResult> {
  const loaded = await guard(() => deps.store.load(ctx.cloudId), deps.deadlineMs);
  if (!loaded.ok) {
    return evaluateDoc(deps, ctx, null, loaded.cause);
  }
  return evaluateDoc(deps, ctx, loaded.value);
}

/** Evaluate against an already loaded document (used right after a mutation to avoid re-reading KVS). */
export async function evaluateDoc(
  deps: Deps,
  ctx: EvalContext,
  doc: TenantStoreDoc | null,
  loadCause?: UnknownCause,
): Promise<EvalResult> {
  const now = deps.now();
  const managed = !!doc && doc.scenario.resources.changeId === ctx.issueId;

  // No readable document, or an issue TraceGate does not control: nothing else is read, so no
  // private metadata can reach the verdict.
  if (!doc || !managed) {
    const cause: UnknownCause = loadCause ?? 'SETUP';
    const state = placeholderState(ctx.cloudId, loadCause ? 'RECOVERY' : 'EMPTY');
    const input: EvalInput = {
      now,
      surface: ctx.surface,
      state,
      ledger: unreadable(cause),
      link: unreadable(cause),
      page: unreadable(cause),
      jiraBaseline: unreadable(cause),
    };
    return {
      input,
      evaluation: evaluate(input),
      doc: managed ? doc : null,
      managed: false,
      ...(loadCause ? { storeUnreadable: loadCause } : {}),
    };
  }

  const state = doc.scenario;
  const ledger = doc.ledger;
  if (state.phase !== 'READY' || !ledger) {
    const input: EvalInput = {
      now,
      surface: ctx.surface,
      state,
      ledger: ledger ? { ok: true, value: ledger } : unreadable('EMPTY'),
      link: unreadable('SETUP'),
      page: unreadable('SETUP'),
      jiraBaseline: unreadable('SETUP'),
    };
    return { input, evaluation: evaluate(input), doc, managed: true };
  }

  const active = ledger.active;
  const ms = deps.deadlineMs;
  const [jiraBaseline, link, page] = await Promise.all([
    guard<RequirementRevision>(
      () =>
        readRequirementBaseline(ctx.surface === 'VALIDATOR' ? deps.jiraApp : deps.jiraUser, active.requirementIssueId, ms),
      ms + 250,
    ),
    guard(() => readLink(deps, ctx, state), ms + 250),
    guard(() => readPage(deps, ctx, active.expectedPageId), ms * 2 + 250),
  ]);

  const input: EvalInput = {
    now,
    surface: ctx.surface,
    state,
    ledger: { ok: true, value: ledger },
    link,
    page,
    jiraBaseline,
  };
  return { input, evaluation: evaluate(input), doc, managed: true };
}

/** Build the panel DTO from an evaluation result. `actorId` decides whether the attest form is offered. */
export function buildPanel(r: EvalResult, actorId?: ID): PanelModel {
  const { input, evaluation } = r;
  const state = input.state;
  if (!r.managed) {
    return {
      phase: 'EMPTY',
      generation: state.generation,
      ledgerSeq: 0,
      linkMode: state.linkMode,
      graph: { ok: false, cause: 'SETUP' },
      evaluation,
      canVerify: false,
      canAttest: false,
      canReset: false,
    };
  }
  const ledger = input.ledger.ok ? input.ledger.value : undefined;
  const active = ledger?.active;
  // Only show the page when it is the expected controlled SOP.
  const page = input.page.ok && active && input.page.value.pageId === active.expectedPageId ? input.page.value : undefined;
  const ready = state.phase === 'READY' && !!ledger;
  // Metadata is shown only while the live source object behind it was readable by this caller. When the
  // Jira requirement read failed or was denied, the stored requirement, test run and review are withheld;
  // when the SOP could not be read, the stored SOP review is withheld too. The verdict stays generic.
  const jiraReadable = input.jiraBaseline.ok;
  // Blocker findings are worded from stored revisions, builds and SOP versions, so each is withheld only
  // when the source it depends on was unreadable: verification findings need the Jira baseline, attestation
  // (SOP review) findings need the Jira baseline and the live SOP page. UNABLE_TO_VERIFY is always shown.
  const shown: Evaluation = {
    ...evaluation,
    findings: evaluation.findings.filter((f) => {
      if (f.code === 'UNABLE_TO_VERIFY') return true;
      if (!jiraReadable) return false;
      if (f.area === 'attestation') return !!page;
      return true;
    }),
  };
  const showRequirement = !!active && jiraReadable;
  const lastRun = showRequirement && ledger ? latestRun(ledger, active) : undefined;
  const lastReview = showRequirement && !!page && ledger ? latestAttestation(ledger, active) : undefined;
  return {
    phase: state.phase,
    generation: state.generation,
    ledgerSeq: ledger?.seq ?? state.seq,
    linkMode: state.linkMode,
    ...(showRequirement ? { requirement: active } : {}),
    ...(page ? { page } : {}),
    graph: input.link,
    ...(lastRun ? { lastTest: lastRun } : {}),
    ...(lastReview ? { lastReview } : {}),
    evaluation: shown,
    canVerify: ready,
    canAttest: ready && !!page && !!actorId && actorId === page.ownerId,
    // Same rule the server enforces in `resetScenario`: only the seed owner (who owns the SOP).
    canReset: ready && !!actorId && actorId === state.ownerId,
    scenarioNote: SCENARIO_NOTE,
  };
}

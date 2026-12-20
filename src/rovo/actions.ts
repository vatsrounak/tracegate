/**
 * Rovo actions. Both are read-only (`actionVerb: GET`): they evaluate through the same server service
 * as the issue panel and the workflow validator, using the invoking user's permissions (asUser reads).
 * No action here records a verification run, submits an attestation, or transitions an issue.
 *
 * Target precedence (one rule for both actions):
 *   1. If the user explicitly supplies a well-formed `issueKey` that differs from the open work item in
 *      `context.jira`, that key is resolved through `deps.jiraUser` (the user's own Jira permissions).
 *   2. Otherwise the platform-supplied `context.jira` work item is used.
 *   3. With neither, the action reports the work item as unavailable.
 * A malformed `issueKey` is ignored. No Forge LLM is called; everything is deterministic.
 */
import { requestJson, isNonEmptyString, isObject, safeId } from '../integrations/http';
import type { AgentActions, Draft, ID, PanelModel, Read } from '../shared/contracts';
import type { Deps } from '../server/deps';
import { buildPanel, evaluateIssue, type EvalResult } from '../server/evaluation';
import { liveDeps } from '../server/live';

export type Area = 'verification' | 'attestation';

export type ExplainResult = AgentActions['explain'][1] | { available: false; message: string };
export type DraftResult = Draft | null | { available: false; message: string };

const SAFE_ERROR = 'TraceGate could not read this work item with your permissions, so nothing can be explained.';
const KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,9}$/;

interface Target {
  cloudId: ID;
  issueId: ID;
  issueKey: string;
  browseBase: string;
}

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : undefined;

async function resolveTarget(deps: Deps, payload: unknown): Promise<Read<Target>> {
  const p = isObject(payload) ? payload : {};
  const ctx = isObject(p.context) ? p.context : {};
  const jira = isObject(ctx.jira) ? ctx.jira : {};
  const cloudId = text(ctx.cloudId);
  if (!cloudId || !safeId(cloudId)) return { ok: false, cause: 'ACCESS' };

  const rawCtxKey = text(jira.issueKey)?.toUpperCase();
  const ctxKey = rawCtxKey && KEY_RE.test(rawCtxKey) ? rawCtxKey : undefined;
  const ctxId = text(jira.issueId);
  const rawInput = text(p.issueKey)?.toUpperCase();
  const inputKey = rawInput && KEY_RE.test(rawInput) ? rawInput : undefined;
  const url = text(jira.url);
  const origin = url && /^https:\/\/[^/]+/.test(url) ? /^https:\/\/[^/]+/.exec(url)![0] : '';

  // Explicit, valid, different key: resolve it with the user's own permissions.
  const explicit = inputKey !== undefined && inputKey !== ctxKey ? inputKey : undefined;
  const key = explicit ?? ctxKey;
  let issueId = explicit ? undefined : ctxId;

  if (!issueId) {
    if (!key) return { ok: false, cause: 'MISSING' };
    const r = await requestJson(deps.jiraUser, `/rest/api/3/issue/${key}?fields=summary`, { headers: { Accept: 'application/json' } });
    if (!r.ok) return r;
    const id = isObject(r.value.json) ? r.value.json.id : undefined;
    if (!isNonEmptyString(id)) return { ok: false, cause: 'BAD_DATA' };
    issueId = id;
  }
  return { ok: true, value: { cloudId, issueId, issueKey: key ?? '', browseBase: origin } };
}

/**
 * Deterministic remediation draft, or null when that area is not blocked by evidence. When a source the
 * area depends on could not be read, the area cannot be assessed and an unavailable result is returned, so
 * an unreadable source is never mistaken for "no task needed". Verification depends on the Jira
 * requirement read (`setup` findings); the SOP impact review also depends on the SOP link and page
 * (`link` findings). Pure.
 */
export function draftFor(ev: EvalResult, panel: PanelModel, area: Area): Draft | null | { available: false; message: string } {
  const changeId = ev.doc?.scenario.resources.changeId;
  const req = panel.requirement;
  // A failed KVS read means we cannot tell whether this issue is managed or blocked: that is "evidence
  // unavailable", never "no remediation needed".
  if (ev.storeUnreadable) {
    return {
      available: false,
      message: `TraceGate could not read its stored state with your permissions, so it cannot assess ${area === 'verification' ? 'verification' : 'the SOP impact review'} and no task can be drafted.`,
    };
  }
  if (ev.managed) {
    const needs: readonly string[] = area === 'verification' ? ['setup'] : ['setup', 'link'];
    if (panel.evaluation.findings.some((f) => f.code === 'UNABLE_TO_VERIFY' && needs.includes(f.area))) {
      return {
        available: false,
        message: `TraceGate could not read the evidence needed to assess ${area === 'verification' ? 'verification' : 'the SOP impact review'} with your permissions, so no task can be drafted.`,
      };
    }
  }
  if (!ev.managed || !changeId || !req) return null;
  const blockers = panel.evaluation.findings.filter((f) => f.area === area && f.code !== 'UNABLE_TO_VERIFY');
  if (blockers.length === 0) return null;
  const reasons = blockers.map((f) => `- ${f.message}`).join('\n');
  if (area === 'verification') {
    return {
      key: `${changeId}/${panel.generation}/${req.rev}/verification`,
      parentId: changeId,
      summary: `TraceGate: run verification for Rev ${req.rev} (${req.buildId})`,
      description:
        `Approval of this change is blocked by its verification evidence.\n${reasons}\n` +
        `Next step: open the TraceGate panel on the change and run the Rev ${req.rev} verification for build ${req.buildId} against test ${req.testIssueId}.`,
    };
  }
  const live = panel.page ? ` (live version v${panel.page.version})` : '';
  return {
    key: `${changeId}/${panel.generation}/${req.rev}/attestation`,
    parentId: changeId,
    summary: `TraceGate: record the SOP owner impact review for Rev ${req.rev}`,
    description:
      `Approval of this change is blocked by its SOP impact review.\n${reasons}\n` +
      `Next step: the SOP owner opens the TraceGate panel on the change and records an impact review for Rev ${req.rev} against the current SOP${live}.`,
  };
}

export async function explainWith(deps: Deps, payload: unknown): Promise<ExplainResult> {
  try {
    const t = await resolveTarget(deps, payload);
    if (!t.ok) return { available: false, message: SAFE_ERROR };
    const ev = await evaluateIssue(deps, { cloudId: t.value.cloudId, issueId: t.value.issueId, surface: 'ROVO' });
    const panel = buildPanel(ev);
    return {
      evaluation: panel.evaluation,
      ...(panel.requirement ? { requirement: panel.requirement } : {}),
      ...(panel.lastTest ? { lastTest: panel.lastTest } : {}),
      ...(panel.lastReview ? { lastReview: panel.lastReview } : {}),
      ...(panel.page ? { page: panel.page } : {}),
      ...(t.value.browseBase && t.value.issueKey ? { panelUrl: `${t.value.browseBase}/browse/${t.value.issueKey}` } : {}),
    };
  } catch {
    return { available: false, message: SAFE_ERROR };
  }
}

export async function draftRemediationWith(deps: Deps, payload: unknown): Promise<DraftResult> {
  try {
    const p = isObject(payload) ? payload : {};
    const area = p.area;
    if (area !== 'verification' && area !== 'attestation') {
      return { available: false, message: 'area must be "verification" or "attestation".' };
    }
    const t = await resolveTarget(deps, payload);
    if (!t.ok) return { available: false, message: SAFE_ERROR };
    const ev = await evaluateIssue(deps, { cloudId: t.value.cloudId, issueId: t.value.issueId, surface: 'ROVO' });
    return draftFor(ev, buildPanel(ev), area);
  } catch {
    return { available: false, message: SAFE_ERROR };
  }
}

export const explain = (payload: unknown): Promise<ExplainResult> => explainWith(liveDeps(), payload);
export const draftRemediation = (payload: unknown): Promise<DraftResult> => draftRemediationWith(liveDeps(), payload);

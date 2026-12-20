/**
 * Jira REST adapter: project and workflow setup, workflow validator inspection, issues, the
 * controlled SOP remote link, requirement revision baseline, and transitions.
 *
 * Reads used by the gate (remote link resolution, baseline) fail closed. Setup helpers return
 * `Read<...>` so the seeder can map causes to resumable steps.
 *
 * Verified against Atlassian REST specs (docs/platform-checks.md):
 *  - POST /rest/api/3/workflows {projectAndIssueTypes} returns workflows[].transitions[].validators
 *    with ruleKey `forge:expression-validator` and parameters.key = extension ARI.
 *  - POST /rest/api/3/project, software template `com.pyxis.greenhopper.jira:gh-simplified-kanban-classic`
 *    (company-managed).
 */
import type {
  GraphResolution,
  ID,
  Read,
  RequirementRevision,
  SetupModel,
  WorkflowCheckSource,
} from '../shared/contracts';
import {
  DEFAULT_DEADLINE_MS,
  isNonEmptyString,
  isObject,
  requestJson,
  safeId,
  type HttpFn,
} from './http';
import { SOP_LINK_RELATIONSHIP, parseSopUrl } from './links';

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
export const FORGE_VALIDATOR_RULE_KEY = 'forge:expression-validator';
export const REVISION_PROPERTY = 'tracegate.revision';

// ---------------------------------------------------------------------------------------------
// Controlled SOP remote link (validator path, asApp; also the explicit fallback mode)
// ---------------------------------------------------------------------------------------------

export interface RemoteLinkDeps {
  http: HttpFn;
  cloudId: ID;
  issueId: ID;
  deadlineMs?: number;
}

/**
 * Resolve the controlled SOP through the Jira remote link. `mode` is JIRA_REMOTE_LINK_FALLBACK:
 * it reports the source actually used. Zero links EMPTY, no controlled link MISSING, more than one
 * distinct controlled link AMBIGUOUS, unparseable page URL BAD_DATA.
 */
export async function resolveSopViaRemoteLink(deps: RemoteLinkDeps): Promise<GraphResolution> {
  const id = safeId(deps.issueId);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    deps.http,
    `/rest/api/3/issue/${id}/remotelink`,
    { headers: { Accept: 'application/json' } },
    deps.deadlineMs ?? DEFAULT_DEADLINE_MS,
  );
  if (!res.ok) return res;
  const list = res.value.json;
  if (!Array.isArray(list)) return { ok: false, cause: 'BAD_DATA' };
  if (list.length === 0) return { ok: false, cause: 'EMPTY' };

  const controlled = new Map<string, string>();
  for (const item of list) {
    if (!isObject(item) || item.relationship !== SOP_LINK_RELATIONSHIP) continue;
    const linkId = typeof item.id === 'number' || typeof item.id === 'string' ? String(item.id) : '';
    const url = isObject(item.object) && typeof item.object.url === 'string' ? item.object.url : '';
    if (!linkId || !url) return { ok: false, cause: 'BAD_DATA' };
    const seen = controlled.get(linkId);
    if (seen !== undefined && seen !== url) return { ok: false, cause: 'CONFLICT' }; // same id, different target
    controlled.set(linkId, url);
  }
  if (controlled.size === 0) return { ok: false, cause: 'MISSING' };
  if (controlled.size > 1) return { ok: false, cause: 'AMBIGUOUS' };
  const [sourceId, url] = [...controlled.entries()][0]!;
  const parsed = parseSopUrl(url);
  if (!parsed) return { ok: false, cause: 'BAD_DATA' };
  return {
    ok: true,
    value: {
      cloudId: deps.cloudId,
      issueId: deps.issueId,
      pageId: parsed.pageId,
      sourceId,
      host: parsed.host,
      mode: 'JIRA_REMOTE_LINK_FALLBACK',
    },
  };
}

/** POST /rest/api/3/issue/{id}/remotelink with the controlled relationship marker. */
export async function addSopRemoteLink(
  http: HttpFn,
  issueId: ID,
  p: { url: string; title: string },
): Promise<Read<{ id: ID }>> {
  const id = safeId(issueId);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    `/rest/api/3/issue/${id}/remotelink`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ relationship: SOP_LINK_RELATIONSHIP, object: { url: p.url, title: p.title } }),
    },
    8000,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  const rid = isObject(j) ? j.id : undefined;
  return typeof rid === 'number' || typeof rid === 'string'
    ? { ok: true, value: { id: String(rid) } }
    : { ok: false, cause: 'BAD_DATA' };
}

// ---------------------------------------------------------------------------------------------
// Requirement revision baseline (issue property on the Requirement issue)
// ---------------------------------------------------------------------------------------------

function decodeRevision(v: unknown): RequirementRevision | undefined {
  if (!isObject(v)) return undefined;
  const { requirementIssueId, rev, text, buildId, testIssueId, expectedPageId, expectedSpaceId, ownerId } = v;
  if (
    !isNonEmptyString(requirementIssueId) ||
    typeof rev !== 'number' ||
    !Number.isSafeInteger(rev) ||
    rev < 1 ||
    !isNonEmptyString(text) ||
    !isNonEmptyString(buildId) ||
    !isNonEmptyString(testIssueId) ||
    !isNonEmptyString(expectedPageId) ||
    !isNonEmptyString(expectedSpaceId) ||
    !isNonEmptyString(ownerId)
  ) {
    return undefined;
  }
  return { requirementIssueId, rev, text, buildId, testIssueId, expectedPageId, expectedSpaceId, ownerId };
}

/** GET /rest/api/3/issue/{id}/properties/tracegate.revision. Missing or malformed fails closed. */
export async function readRequirementBaseline(
  http: HttpFn,
  requirementIssueId: ID,
  deadlineMs = DEFAULT_DEADLINE_MS,
): Promise<Read<RequirementRevision>> {
  const id = safeId(requirementIssueId);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    `/rest/api/3/issue/${id}/properties/${REVISION_PROPERTY}`,
    { headers: { Accept: 'application/json' } },
    deadlineMs,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  const rev = isObject(j) ? decodeRevision(j.value) : undefined;
  if (!rev) return { ok: false, cause: 'BAD_DATA' };
  if (rev.requirementIssueId !== id) return { ok: false, cause: 'CONFLICT' };
  return { ok: true, value: rev };
}

/** PUT /rest/api/3/issue/{id}/properties/tracegate.revision. */
export async function writeRequirementBaseline(http: HttpFn, rev: RequirementRevision): Promise<Read<null>> {
  const id = safeId(rev.requirementIssueId);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    `/rest/api/3/issue/${id}/properties/${REVISION_PROPERTY}`,
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(rev) },
    8000,
  );
  return res.ok ? { ok: true, value: null } : res;
}

// ---------------------------------------------------------------------------------------------
// Issues and transitions
// ---------------------------------------------------------------------------------------------

function adf(text: string) {
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

export interface CreatedIssue {
  id: ID;
  key: string;
}

export async function createIssue(
  http: HttpFn,
  p: { projectKey: string; issueType: string; summary: string; description?: string; labels?: string[] },
): Promise<Read<CreatedIssue>> {
  const res = await requestJson(
    http,
    '/rest/api/3/issue',
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        fields: {
          project: { key: p.projectKey },
          issuetype: { name: p.issueType },
          summary: p.summary,
          ...(p.description ? { description: adf(p.description) } : {}),
          ...(p.labels ? { labels: p.labels } : {}),
        },
      }),
    },
    8000,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  return isObject(j) && isNonEmptyString(j.id) && isNonEmptyString(j.key)
    ? { ok: true, value: { id: j.id, key: j.key } }
    : { ok: false, cause: 'BAD_DATA' };
}

export interface IssueStatus {
  id: ID;
  key: string;
  statusId: ID;
  statusName: string;
}

export async function getIssueStatus(http: HttpFn, issueIdOrKey: string): Promise<Read<IssueStatus>> {
  const id = safeId(issueIdOrKey);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(http, `/rest/api/3/issue/${id}?fields=status`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return res;
  const j = res.value.json;
  const status = isObject(j) && isObject(j.fields) && isObject(j.fields.status) ? j.fields.status : undefined;
  if (!isObject(j) || !isNonEmptyString(j.id) || !isNonEmptyString(j.key) || !status || !isNonEmptyString(status.id) || !isNonEmptyString(status.name)) {
    return { ok: false, cause: 'BAD_DATA' };
  }
  return { ok: true, value: { id: j.id, key: j.key, statusId: status.id, statusName: status.name } };
}

export interface AvailableTransition {
  id: ID;
  name: string;
  toStatusId: ID;
}

export async function getTransitions(http: HttpFn, issueIdOrKey: string): Promise<Read<AvailableTransition[]>> {
  const id = safeId(issueIdOrKey);
  if (!id) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(http, `/rest/api/3/issue/${id}/transitions`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return res;
  const j = res.value.json;
  if (!isObject(j) || !Array.isArray(j.transitions)) return { ok: false, cause: 'BAD_DATA' };
  const out: AvailableTransition[] = [];
  for (const t of j.transitions) {
    const to = isObject(t) && isObject(t.to) ? t.to : undefined;
    if (!isObject(t) || !isNonEmptyString(t.id) || !isNonEmptyString(t.name) || !to || !isNonEmptyString(to.id)) {
      return { ok: false, cause: 'BAD_DATA' };
    }
    out.push({ id: t.id, name: t.name, toStatusId: to.id });
  }
  return { ok: true, value: out };
}

export type TransitionResult =
  | { ok: true }
  | { ok: false; blocked: true; messages: string[] }
  | { ok: false; blocked: false; cause: 'ACCESS' | 'MISSING' | 'UPSTREAM' | 'TIMEOUT' | 'BAD_DATA' | 'CONFLICT' };

/**
 * POST /rest/api/3/issue/{key}/transitions. HTTP 400 is how a workflow validator rejection
 * surfaces (`errorMessages`), reported as `blocked: true`.
 */
export async function transitionIssue(http: HttpFn, issueIdOrKey: string, transitionId: ID): Promise<TransitionResult> {
  const id = safeId(issueIdOrKey);
  const tid = safeId(transitionId);
  if (!id || !tid) return { ok: false, blocked: false, cause: 'BAD_DATA' };
  let res: Awaited<ReturnType<HttpFn>>;
  try {
    res = await http(`/rest/api/3/issue/${id}/transitions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ transition: { id: tid } }),
    });
  } catch {
    return { ok: false, blocked: false, cause: 'UPSTREAM' };
  }
  if (res.status === 204 || res.status === 200) return { ok: true };
  if (res.status === 400) {
    let messages: string[] = [];
    try {
      const j: unknown = JSON.parse(await res.text());
      if (isObject(j) && Array.isArray(j.errorMessages)) messages = j.errorMessages.filter((m): m is string => typeof m === 'string');
    } catch {
      /* not JSON */
    }
    return { ok: false, blocked: true, messages };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, blocked: false, cause: 'ACCESS' };
  if (res.status === 404) return { ok: false, blocked: false, cause: 'MISSING' };
  return { ok: false, blocked: false, cause: 'UPSTREAM' };
}

// ---------------------------------------------------------------------------------------------
// Project and workflow creation
// ---------------------------------------------------------------------------------------------

export const CLASSIC_KANBAN_TEMPLATE = 'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic';

/** POST /rest/api/3/project (company-managed software). Requires Administer Jira. */
export async function createCompanyManagedProject(
  http: HttpFn,
  p: { key: string; name: string; leadAccountId: ID; description?: string },
): Promise<Read<{ id: ID; key: string }>> {
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(p.key)) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    '/rest/api/3/project',
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        key: p.key,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        projectTypeKey: 'software',
        projectTemplateKey: CLASSIC_KANBAN_TEMPLATE,
        leadAccountId: p.leadAccountId,
        assigneeType: 'PROJECT_LEAD',
      }),
    },
    10000,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  const pid = isObject(j) ? j.id : undefined;
  return isObject(j) && (typeof pid === 'string' || typeof pid === 'number') && isNonEmptyString(j.key)
    ? { ok: true, value: { id: String(pid), key: j.key } }
    : { ok: false, cause: 'BAD_DATA' };
}

export type StatusCategory = 'TODO' | 'IN_PROGRESS' | 'DONE';
export interface WorkflowStatusRef {
  id: ID;
  name: string;
  /** Category of an existing status. Defaults: `In Review` IN_PROGRESS, `Approved` DONE (new statuses). */
  statusCategory?: StatusCategory;
}

/**
 * Build the POST /rest/api/3/workflows/create body for `In Review -> Approved` gated by the Forge
 * validator (shape captured live in Wave 0, `tmp/wf-payload.json`). Validate with
 * `/workflows/create/validation` before creating.
 */
export function buildWorkflowCreateBody(p: {
  name: string;
  inReview: WorkflowStatusRef;
  approved: WorkflowStatusRef;
  validatorExtensionAri: string;
}) {
  const ref = (s: WorkflowStatusRef) => s.id;
  return {
    scope: { type: 'GLOBAL' },
    statuses: [
      {
        id: p.inReview.id,
        name: p.inReview.name,
        description: '',
        statusCategory: p.inReview.statusCategory ?? 'IN_PROGRESS',
        statusReference: ref(p.inReview),
      },
      {
        id: p.approved.id,
        name: p.approved.name,
        description: '',
        statusCategory: p.approved.statusCategory ?? 'DONE',
        statusReference: ref(p.approved),
      },
    ],
    workflows: [
      {
        name: p.name,
        description: 'TraceGate: In Review -> Approved gated by the TraceGate evidence validator.',
        statuses: [
          { statusReference: ref(p.inReview), properties: {}, layout: { x: 100, y: 0 } },
          { statusReference: ref(p.approved), properties: {}, layout: { x: 400, y: 0 } },
        ],
        transitions: [
          { id: '1', name: 'Create', type: 'INITIAL', toStatusReference: ref(p.inReview), links: [], properties: {}, actions: [], validators: [], triggers: [] },
          {
            id: '11',
            name: 'Approve',
            type: 'DIRECTED',
            toStatusReference: ref(p.approved),
            links: [{ fromStatusReference: ref(p.inReview), fromPort: 0, toPort: 1 }],
            properties: {},
            actions: [],
            triggers: [],
            validators: [
              { ruleKey: FORGE_VALIDATOR_RULE_KEY, parameters: { key: p.validatorExtensionAri, config: '{}' } },
            ],
          },
          {
            id: '21',
            name: 'Reopen',
            type: 'DIRECTED',
            toStatusReference: ref(p.inReview),
            links: [{ fromStatusReference: ref(p.approved), fromPort: 1, toPort: 0 }],
            properties: {},
            actions: [],
            validators: [],
            triggers: [],
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Workflow validator inspection
// ---------------------------------------------------------------------------------------------

export type ValidatorAttachment = SetupModel['workflow'];

export interface WorkflowInspection {
  state: Exclude<ValidatorAttachment, 'PROBE_CONFIRMED'>;
  source: WorkflowCheckSource;
}

/**
 * Pure inspection of a POST /rest/api/3/workflows response: is a Forge function validator whose
 * extension ARI ends in `/static/<moduleKey>` attached to the transition into `toStatusId`?
 * Anything unexpected is UNKNOWN (never CONFIGURED).
 */
export function inspectWorkflowResponse(
  json: unknown,
  p: {
    toStatusId: ID;
    /** The exact extension ARI of this app and environment. Without it nothing can be confirmed. */
    extensionAri: string | undefined;
    /** Name of the gated transition. Defaults to `Approve`. */
    transitionName?: string;
    /** When known, the gated transition must also have this id. */
    transitionId?: ID;
  },
): Exclude<ValidatorAttachment, 'PROBE_CONFIRMED'> {
  if (!isNonEmptyString(p.extensionAri)) return 'UNKNOWN';
  if (!isObject(json) || !Array.isArray(json.workflows) || json.workflows.length === 0) return 'UNKNOWN';
  const name = p.transitionName ?? 'Approve';
  let sawTransition = false;
  for (const wf of json.workflows) {
    if (!isObject(wf) || !Array.isArray(wf.transitions)) return 'UNKNOWN';
    for (const t of wf.transitions) {
      if (!isObject(t)) return 'UNKNOWN';
      if (t.toStatusReference !== p.toStatusId || t.type === 'INITIAL' || t.name !== name) continue;
      if (p.transitionId !== undefined && t.id !== p.transitionId) continue;
      sawTransition = true;
      const validators = Array.isArray(t.validators) ? t.validators : [];
      const attached = validators.some((v) => {
        const key = isObject(v) && isObject(v.parameters) ? v.parameters.key : undefined;
        return isObject(v) && v.ruleKey === FORGE_VALIDATOR_RULE_KEY && key === p.extensionAri;
      });
      if (attached) return 'CONFIGURED';
    }
  }
  return sawTransition ? 'MISSING' : 'UNKNOWN';
}

/** POST /rest/api/3/workflows with `projectAndIssueTypes` (needs manage:jira-configuration). */
export async function inspectWorkflowValidator(
  http: HttpFn,
  p: { projectId: ID; issueTypeId: ID; toStatusId: ID; extensionAri: string | undefined; transitionId?: ID },
): Promise<WorkflowInspection> {
  const projectId = safeId(p.projectId);
  const issueTypeId = safeId(p.issueTypeId);
  if (!projectId || !issueTypeId) return { state: 'UNKNOWN', source: 'WORKFLOWS_API' };
  const res = await requestJson(
    http,
    '/rest/api/3/workflows',
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ projectAndIssueTypes: [{ projectId, issueTypeId }] }) },
    8000,
  );
  if (!res.ok) return { state: 'UNKNOWN', source: 'WORKFLOWS_API' };
  return {
    state: inspectWorkflowResponse(res.value.json, {
      toStatusId: p.toStatusId,
      extensionAri: p.extensionAri,
      ...(p.transitionId ? { transitionId: p.transitionId } : {}),
    }),
    source: 'WORKFLOWS_API',
  };
}

/**
 * Backup inspection: attempt the Approve transition on the seeded Change issue while the ledger is
 * known to be stale. Only a rejection that carries the TraceGate prefix confirms the validator.
 * Any other outcome (including success) is UNKNOWN or MISSING, never CONFIGURED. Callers must only
 * run this on a freshly seeded or reset scenario so a success cannot approve real work.
 */
export function classifyProbe(result: TransitionResult): { state: 'PROBE_CONFIRMED' | 'MISSING' | 'UNKNOWN'; source: WorkflowCheckSource } {
  if (result.ok) return { state: 'MISSING', source: 'NEGATIVE_PROBE' };
  if (result.blocked) {
    return result.messages.some((m) => m.startsWith('TraceGate'))
      ? { state: 'PROBE_CONFIRMED', source: 'NEGATIVE_PROBE' }
      : { state: 'MISSING', source: 'NEGATIVE_PROBE' };
  }
  return { state: 'UNKNOWN', source: 'NEGATIVE_PROBE' };
}

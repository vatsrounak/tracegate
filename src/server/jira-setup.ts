/**
 * Jira setup helpers used by the seeder: project lookup, issue type lookup, status / workflow /
 * workflow scheme provisioning, labelled issue lookup and issue links.
 *
 * Everything here is idempotent by lookup-before-create, so a resumed seed reconciles instead of
 * duplicating. API shapes were verified against the Atlassian REST specs and the Wave 0 live calls
 * (docs/platform-checks.md). Scopes: manage:jira-configuration, read:jira-work, write:jira-work.
 */
import { isNonEmptyString, isObject, requestJson, safeId, type HttpFn } from '../integrations/http';
import { buildWorkflowCreateBody, type StatusCategory } from '../integrations/jira';
import type { ID, Read } from '../shared/contracts';

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
const KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
const DETAIL_MAX = 200;
/** At most 200 chars of Jira's `errorMessages` / `errors` values. Never includes request data or headers. */
export function errorDetail(text: string): string {
  try {
    const j: unknown = JSON.parse(text);
    if (!isObject(j)) return '';
    const parts: string[] = [];
    if (Array.isArray(j.errorMessages)) for (const m of j.errorMessages) if (typeof m === 'string') parts.push(m);
    if (isObject(j.errors)) for (const [k, v] of Object.entries(j.errors)) if (typeof v === 'string') parts.push(`${k}: ${v}`);
    return parts.join('; ').slice(0, DETAIL_MAX);
  } catch {
    return '';
  }
}
/** Wrap an HttpFn so every non-2xx response logs `TRACEGATE_SEED_ERROR { step, op, status, detail }`. */
export function withSeedDiagnostics(step: string, http: HttpFn): HttpFn {
  return async (path, init) => {
    const res = await http(path, init);
    if (res.status >= 200 && res.status < 300) return res;
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    const op = `${init?.method ?? 'GET'} ${path.split('?')[0]?.replace(/\/\d+(?=\/|$)/g, '/{id}')}`;
    console.log('TRACEGATE_SEED_ERROR', JSON.stringify({ step, op, status: res.status, detail: errorDetail(text) }));
    return { status: res.status, text: async () => text };
  };
}

export interface ProjectInfo {
  id: ID;
  key: string;
  /** True for company-managed (classic) projects, the only kind that runs Forge workflow validators. */
  classic: boolean;
}

/** GET /rest/api/3/project/{key}. `ok: true, value: null` when the project does not exist. */
export async function getProject(http: HttpFn, key: string): Promise<Read<ProjectInfo | null>> {
  if (!KEY_RE.test(key)) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(http, `/rest/api/3/project/${key}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return res.cause === 'MISSING' ? { ok: true, value: null } : res;
  const j = res.value.json;
  const id = isObject(j) ? j.id : undefined;
  if (!isObject(j) || (typeof id !== 'string' && typeof id !== 'number') || !isNonEmptyString(j.key)) {
    return { ok: false, cause: 'BAD_DATA' };
  }
  return { ok: true, value: { id: String(id), key: j.key, classic: j.style === 'classic' } };
}

/** GET /rest/api/3/issuetype/project?projectId=... and pick an issue type by name. */
export async function findIssueType(http: HttpFn, projectId: ID, name = 'Task'): Promise<Read<ID>> {
  const pid = safeId(projectId);
  if (!pid) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(http, `/rest/api/3/issuetype/project?projectId=${pid}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return res;
  const list = res.value.json;
  if (!Array.isArray(list)) return { ok: false, cause: 'BAD_DATA' };
  for (const t of list) {
    if (isObject(t) && t.name === name && isNonEmptyString(t.id) && t.subtask !== true) return { ok: true, value: t.id };
  }
  return { ok: false, cause: 'MISSING' };
}

// ---------------------------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------------------------

export interface WorkflowIds {
  approvedStatusId: ID;
  approveTransitionId: ID;
  reopenTransitionId: ID;
}

interface StatusRow {
  id: string;
  name: string;
  statusReference: string;
}

function statusRows(json: unknown): StatusRow[] {
  if (!isObject(json) || !Array.isArray(json.statuses)) return [];
  return json.statuses.flatMap((s): StatusRow[] =>
    isObject(s) && isNonEmptyString(s.id) && isNonEmptyString(s.name)
      ? [{ id: s.id, name: s.name, statusReference: isNonEmptyString(s.statusReference) ? s.statusReference : s.id }]
      : [],
  );
}

/** Read the ids we need out of a workflow body (`GET /workflows/search` value or `POST /workflows/create` response). */
function idsFromWorkflow(wf: unknown, statuses: StatusRow[]): WorkflowIds | undefined {
  if (!isObject(wf) || !Array.isArray(wf.transitions)) return undefined;
  const transitions: unknown[] = wf.transitions;
  const byName = (name: string) =>
    transitions.find((t): t is Record<string, unknown> => isObject(t) && t.name === name && t.type !== 'INITIAL');
  const approve = byName('Approve');
  const reopen = byName('Reopen');
  if (!approve || !reopen || !isNonEmptyString(approve.id) || !isNonEmptyString(reopen.id)) return undefined;
  const approved = statuses.find((s) => s.statusReference === approve.toStatusReference || s.id === approve.toStatusReference);
  if (!approved) return undefined;
  return { approvedStatusId: approved.id, approveTransitionId: approve.id, reopenTransitionId: reopen.id };
}

interface ExistingStatus {
  id: ID;
  statusCategory: StatusCategory;
}
const CATEGORIES: readonly string[] = ['TODO', 'IN_PROGRESS', 'DONE'];
async function findStatus(http: HttpFn, name: string): Promise<Read<ExistingStatus | null>> {
  const res = await requestJson(
    http,
    `/rest/api/3/statuses/search?searchString=${encodeURIComponent(name)}&maxResults=50`,
    { headers: { Accept: 'application/json' } },
    8000,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  if (!isObject(j) || !Array.isArray(j.values)) return { ok: false, cause: 'BAD_DATA' };
  const hit = j.values.filter(
    (s): s is Record<string, unknown> =>
      isObject(s) && s.name === name && isNonEmptyString(s.id) && (!isObject(s.scope) || s.scope.type === 'GLOBAL'),
  );
  if (hit.length > 1) return { ok: false, cause: 'AMBIGUOUS' };
  const h = hit[0];
  if (!h) return { ok: true, value: null };
  const cat = typeof h.statusCategory === 'string' && CATEGORIES.includes(h.statusCategory) ? (h.statusCategory as StatusCategory) : 'IN_PROGRESS';
  return { ok: true, value: { id: String(h.id), statusCategory: cat } };
}

/**
 * Find the workflow by name or create it: `In Review -> Approve -> Approved`, `Reopen` back, with the
 * Forge validator on Approve. Existing global statuses are reused; missing ones are created by the
 * same call (a status without an `id`).
 */
export async function ensureWorkflow(
  http: HttpFn,
  p: { name: string; validatorExtensionAri: string },
): Promise<Read<WorkflowIds>> {
  http = withSeedDiagnostics('ensureWorkflow', http);
  const found = await requestJson(
    http,
    `/rest/api/3/workflows/search?queryString=${encodeURIComponent(p.name)}&expand=values.transitions`,
    { headers: { Accept: 'application/json' } },
    8000,
  );
  if (!found.ok) return found;
  const fj = found.value.json;
  if (isObject(fj) && Array.isArray(fj.values)) {
    const wf = fj.values.find((w) => isObject(w) && w.name === p.name);
    if (wf) {
      const ids = idsFromWorkflow(wf, statusRows(fj));
      return ids ? { ok: true, value: ids } : { ok: false, cause: 'BAD_DATA' };
    }
  } else {
    return { ok: false, cause: 'BAD_DATA' };
  }

  const [inReviewId, approvedId] = await Promise.all([findStatus(http, 'In Review'), findStatus(http, 'Approved')]);
  if (!inReviewId.ok) return inReviewId;
  if (!approvedId.ok) return approvedId;
  const inReview = {
    id: inReviewId.value?.id ?? crypto.randomUUID(),
    name: 'In Review',
    statusCategory: inReviewId.value?.statusCategory ?? 'IN_PROGRESS',
  };
  const approved = {
    id: approvedId.value?.id ?? crypto.randomUUID(),
    name: 'Approved',
    statusCategory: approvedId.value?.statusCategory ?? 'DONE',
  };
  const body = buildWorkflowCreateBody({ name: p.name, inReview, approved, validatorExtensionAri: p.validatorExtensionAri });
  // A status that does not exist yet is created by this call: it must not carry an id.
  body.statuses = body.statuses.map((s) => {
    const isNew = (inReviewId.value === null && s.name === 'In Review') || (approvedId.value === null && s.name === 'Approved');
    if (!isNew) return s;
    const { id: _id, ...rest } = s;
    return rest as typeof s;
  });
  const created = await requestJson(
    http,
    '/rest/api/3/workflows/create',
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) },
    15000,
  );
  if (!created.ok) return created;
  const cj = created.value.json;
  const wf = isObject(cj) && Array.isArray(cj.workflows) ? cj.workflows[0] : undefined;
  const ids = idsFromWorkflow(wf, statusRows(cj));
  return ids ? { ok: true, value: ids } : { ok: false, cause: 'BAD_DATA' };
}

/** Make sure the project uses a workflow scheme whose default workflow is `workflowName`. */
export async function ensureWorkflowScheme(
  http: HttpFn,
  p: { projectId: ID; workflowName: string; schemeName: string },
): Promise<Read<null>> {
  http = withSeedDiagnostics('ensureWorkflowScheme', http);
  const pid = safeId(p.projectId);
  if (!pid) return { ok: false, cause: 'BAD_DATA' };

  const current = await requestJson(http, `/rest/api/3/workflowscheme/project?projectId=${pid}`, {
    headers: { Accept: 'application/json' },
  });
  if (!current.ok) return current;
  const cj = current.value.json;
  const row = isObject(cj) && Array.isArray(cj.values) ? cj.values[0] : undefined;
  const assigned = isObject(row) && isObject(row.workflowScheme) ? row.workflowScheme : undefined;
  if (assigned && assigned.defaultWorkflow === p.workflowName) return { ok: true, value: null };

  let schemeId: string | undefined;
  const list = await requestJson(http, '/rest/api/3/workflowscheme?startAt=0&maxResults=50', {
    headers: { Accept: 'application/json' },
  });
  if (!list.ok) return list;
  const lj = list.value.json;
  if (isObject(lj) && Array.isArray(lj.values)) {
    const hit = lj.values.find((s) => isObject(s) && s.name === p.schemeName);
    if (isObject(hit) && (typeof hit.id === 'number' || typeof hit.id === 'string')) schemeId = String(hit.id);
  }
  if (!schemeId) {
    const made = await requestJson(
      http,
      '/rest/api/3/workflowscheme',
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          name: p.schemeName,
          description: 'TraceGate demo scheme',
          defaultWorkflow: p.workflowName,
        }),
      },
      10000,
    );
    if (!made.ok) return made;
    const id = isObject(made.value.json) ? made.value.json.id : undefined;
    if (typeof id !== 'number' && typeof id !== 'string') return { ok: false, cause: 'BAD_DATA' };
    schemeId = String(id);
  }
  // Only works while the project has no issues; any failure is reported to the caller.
  const assign = await requestJson(
    http,
    '/rest/api/3/workflowscheme/project',
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ projectId: pid, workflowSchemeId: schemeId }) },
    15000,
  );
  return assign.ok ? { ok: true, value: null } : assign;
}

// ---------------------------------------------------------------------------------------------
// Labelled issue lookup and links
// ---------------------------------------------------------------------------------------------

/** The one issue in the project carrying this marker label, if any. More than one is AMBIGUOUS. */
export async function findIssueByLabel(
  http: HttpFn,
  projectKey: string,
  label: string,
): Promise<Read<{ id: ID; key: string } | null>> {
  if (!KEY_RE.test(projectKey) || !/^[A-Za-z0-9-]{3,80}$/.test(label)) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    '/rest/api/3/search/jql',
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ jql: `project = "${projectKey}" AND labels = "${label}"`, fields: ['summary'], maxResults: 2 }),
    },
    8000,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  if (!isObject(j) || !Array.isArray(j.issues)) return { ok: false, cause: 'BAD_DATA' };
  const issues = j.issues.filter(
    (i): i is Record<string, unknown> => isObject(i) && isNonEmptyString(i.id) && isNonEmptyString(i.key),
  );
  if (issues.length > 1) return { ok: false, cause: 'AMBIGUOUS' };
  const first = issues[0];
  return { ok: true, value: first ? { id: String(first.id), key: String(first.key) } : null };
}

/** POST /rest/api/3/issueLink (201, empty body). Best effort: callers ignore failures. */
export async function linkIssues(http: HttpFn, fromKey: string, toKey: string): Promise<boolean> {
  const a = safeId(fromKey);
  const b = safeId(toKey);
  if (!a || !b) return false;
  try {
    const res = await http('/rest/api/3/issueLink', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ type: { name: 'Relates' }, inwardIssue: { key: a }, outwardIssue: { key: b } }),
    });
    return res.status === 201 || res.status === 200;
  } catch {
    return false;
  }
}

/**
 * The extension ARI Jira itself lists for our validator, from
 * GET /rest/api/3/workflows/capabilities (`forgeRules[].id`, proven live in Wave 0). Only an id that ends
 * in `/static/<moduleKey>` and has the extension ARI prefix is accepted.
 */
export async function fetchValidatorAri(
  http: HttpFn,
  p: { projectId: ID; issueTypeId: ID; moduleKey: string },
): Promise<Read<string>> {
  http = withSeedDiagnostics('fetchValidatorAri', http);
  const pid = safeId(p.projectId);
  const tid = safeId(p.issueTypeId);
  if (!pid || !tid) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(http, `/rest/api/3/workflows/capabilities?projectId=${pid}&issueTypeId=${tid}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return res;
  const j = res.value.json;
  const rules: unknown[] = isObject(j) && Array.isArray(j.forgeRules) ? j.forgeRules : [];
  const hit = rules.find(
    (r) =>
      isObject(r) &&
      typeof r.id === 'string' &&
      r.id.startsWith('ari:cloud:ecosystem::extension/') &&
      r.id.endsWith(`/static/${p.moduleKey}`),
  );
  return isObject(hit) && typeof hit.id === 'string' ? { ok: true, value: hit.id } : { ok: false, cause: 'MISSING' };
}

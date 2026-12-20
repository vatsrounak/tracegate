/**
 * Confluence v2 adapter. Live metadata only: title, `version.number`, `version.createdAt`,
 * space, owner and web URL. Page bodies are never returned or logged.
 *
 * The SOP must be created asUser so `ownerId === judgeAccountId` (docs/platform-checks.md section 4).
 */
import type { ConfluenceSnapshot, ConfluenceSpaceOption, ID, Read } from '../shared/contracts';
import {
  DEFAULT_DEADLINE_MS,
  isNonEmptyString,
  isObject,
  requestJson,
  safeId,
  type HttpFn,
} from './http';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Decode a v2 page response. Any malformed field is BAD_DATA. `ownerId` null is BAD_DATA (no owner, no attestation). */
export function decodePage(cloudId: ID, json: unknown): Read<ConfluenceSnapshot> {
  if (!isObject(json)) return { ok: false, cause: 'BAD_DATA' };
  const version = isObject(json.version) ? json.version : undefined;
  const links = isObject(json._links) ? json._links : {};
  const num = version?.number;
  const createdAt = version?.createdAt;
  if (
    !isNonEmptyString(json.id) ||
    !isNonEmptyString(json.title) ||
    !isNonEmptyString(json.spaceId) ||
    !isNonEmptyString(json.ownerId) ||
    typeof num !== 'number' ||
    !Number.isSafeInteger(num) ||
    num < 1 ||
    typeof createdAt !== 'string' ||
    !ISO.test(createdAt) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return { ok: false, cause: 'BAD_DATA' };
  }
  const base = typeof links.base === 'string' ? links.base : '';
  const webui = typeof links.webui === 'string' ? links.webui : '';
  return {
    ok: true,
    value: {
      cloudId,
      spaceId: json.spaceId,
      pageId: json.id,
      title: json.title,
      version: num,
      editedAt: createdAt,
      ownerId: json.ownerId,
      webUrl: `${base}${webui}`,
    },
  };
}

export interface PageDeps {
  http: HttpFn;
  cloudId: ID;
  pageId: ID;
  deadlineMs?: number;
}

/** GET /wiki/api/v2/pages/{id}: 401/403 ACCESS, 404 MISSING, 5xx/429 UPSTREAM, malformed BAD_DATA, deadline TIMEOUT. */
export async function getPageSnapshot(deps: PageDeps): Promise<Read<ConfluenceSnapshot>> {
  const id = safeId(deps.pageId);
  if (!id || !/^\d+$/.test(id)) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    deps.http,
    `/wiki/api/v2/pages/${id}`,
    { headers: { Accept: 'application/json' } },
    deps.deadlineMs ?? DEFAULT_DEADLINE_MS,
  );
  if (!res.ok) return res;
  const snap = decodePage(deps.cloudId, res.value.json);
  if (snap.ok && snap.value.pageId !== id) return { ok: false, cause: 'CONFLICT' };
  return snap;
}

export interface CreatePageParams {
  spaceId: ID;
  title: string;
  /** Confluence storage-format body. */
  body: string;
}

/** POST /wiki/api/v2/pages. Call with the asUser client so the judge owns the page. */
export async function createPage(http: HttpFn, p: CreatePageParams, deadlineMs = 8000): Promise<Read<{ id: ID }>> {
  const res = await requestJson(
    http,
    '/wiki/api/v2/pages',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        spaceId: p.spaceId,
        status: 'current',
        title: p.title,
        body: { representation: 'storage', value: p.body },
      }),
    },
    deadlineMs,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  return isObject(j) && isNonEmptyString(j.id) ? { ok: true, value: { id: j.id } } : { ok: false, cause: 'BAD_DATA' };
}

export interface UpdatePageParams {
  pageId: ID;
  title: string;
  body: string;
  /** The new version number (current + 1). */
  version: number;
  message?: string;
}

/** PUT /wiki/api/v2/pages/{id}. Used by seeding and instant reset. 409 maps to CONFLICT. */
export async function updatePage(http: HttpFn, p: UpdatePageParams, deadlineMs = 8000): Promise<Read<{ version: number }>> {
  const id = safeId(p.pageId);
  if (!id || !/^\d+$/.test(id) || !Number.isSafeInteger(p.version) || p.version < 2) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    `/wiki/api/v2/pages/${id}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        id,
        status: 'current',
        title: p.title,
        body: { representation: 'storage', value: p.body },
        version: { number: p.version, message: p.message ?? 'TraceGate' },
      }),
    },
    deadlineMs,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  const v = isObject(j) && isObject(j.version) ? j.version.number : undefined;
  return typeof v === 'number' && Number.isSafeInteger(v) ? { ok: true, value: { version: v } } : { ok: false, cause: 'BAD_DATA' };
}

/**
 * GET /wiki/api/v2/spaces?status=current&limit=25 (call with the asUser client). Malformed entries are
 * skipped; a malformed envelope is BAD_DATA. An empty list is a valid result (the UI falls back to a
 * manual space id).
 */
export async function listSpaces(http: HttpFn, deadlineMs = DEFAULT_DEADLINE_MS): Promise<Read<ConfluenceSpaceOption[]>> {
  const res = await requestJson(
    http,
    '/wiki/api/v2/spaces?status=current&limit=25',
    { headers: { Accept: 'application/json' } },
    deadlineMs,
  );
  if (!res.ok) return res;
  const j = res.value.json;
  if (!isObject(j) || !Array.isArray(j.results)) return { ok: false, cause: 'BAD_DATA' };
  const out: ConfluenceSpaceOption[] = [];
  for (const r of j.results) {
    if (isObject(r) && isNonEmptyString(r.id) && /^\d+$/.test(r.id) && isNonEmptyString(r.key) && isNonEmptyString(r.name)) {
      out.push({ id: r.id, key: r.key, name: r.name });
    }
  }
  return { ok: true, value: out };
}

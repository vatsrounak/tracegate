/**
 * Teamwork Graph adapter (panel and Rovo path, asUser only).
 *
 * Resolves the controlled SOP for a Jira Change issue with a persisted query registered for this
 * app (never raw `cypherQuery`). The query key comes from the `TWG_QUERY_KEY` environment variable.
 *
 * Fails closed. These all return `{ ok: false }` and therefore UNABLE_TO_VERIFY upstream:
 *  - missing query key, HTTP errors, timeouts
 *  - HTTP 200 with GraphQL `errors`, or `customQuery: null`
 *  - zero rows (this is also what a missing TWG scope looks like: silent omission)
 *  - rows whose node data is null (partial scope), or more pages than we are willing to walk
 *  - zero or more than one distinct controlled SOP link
 *  - missing or malformed `pageInfo.hasNextPage` (BAD_DATA), rows without a readable `link` column (PARTIAL)
 *  - the same link id with a different webUrl or relationship (CONFLICT)
 * Pagination repeats of the same link id are accepted only when identical, then counted once.
 */
import type { GraphResolution, ID, UnknownCause } from '../shared/contracts';
import {
  DEFAULT_DEADLINE_MS,
  causeForStatus,
  causeForThrown,
  isNonEmptyString,
  isObject,
  safeId,
  withDeadline,
  type HttpResponse,
} from './http';
import { SOP_LINK_RELATIONSHIP, parseSopUrl } from './links';

export type TwgRequest = (query: string, variables: unknown) => Promise<HttpResponse>;

/** Keep in sync with `sop-query.graphql` (checked by tests). */
export const SOP_QUERY = `query TraceGate_issueRemoteLinks($queryKey: String!, $queryParams: CypherRequestParams, $after: String) {
  customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 25, after: $after) {
    edges {
      node {
        columns {
          key
          value {
            __typename
            ... on CypherQueryResultNode {
              id
              data {
                __typename
                ... on JiraWorkItemRemoteLink { id title webUrl relationship }
              }
            }
          }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Keep in sync with `sop-traversal.cypher` (registered once through the TWG query registration API). */
export const SOP_CYPHER =
  'MATCH (item:JiraWorkItem {ari: $id})-[:jira_work_item_links_jira_work_item_remote_link]->(link:JiraWorkItemRemoteLink) RETURN link';

export const MAX_PAGES = 4;

export function issueAri(cloudId: ID, issueId: ID): string | undefined {
  const c = safeId(cloudId);
  const i = safeId(issueId);
  return c && i ? `ari:cloud:jira:${c}:issue/${i}` : undefined;
}

export interface GraphDeps {
  request: TwgRequest;
  /** `process.env.TWG_QUERY_KEY` in production. */
  queryKey: string | undefined;
  cloudId: ID;
  issueId: ID;
  deadlineMs?: number;
  maxPages?: number;
}

function causeForGraphqlError(errors: unknown[]): UnknownCause {
  const codes = errors.flatMap((e) => {
    const ext = isObject(e) && isObject(e.extensions) ? e.extensions : {};
    return typeof ext.code === 'string' ? [ext.code.toUpperCase()] : [];
  });
  if (codes.some((c) => c.includes('UNAUTHORIZED') || c.includes('FORBIDDEN') || c.includes('AUTHENTICATION'))) {
    return 'ACCESS';
  }
  if (codes.some((c) => c.includes('QUERY_NOT_FOUND'))) return 'SETUP';
  if (codes.some((c) => c.includes('TIMEOUT'))) return 'TIMEOUT';
  return 'UPSTREAM';
}

interface LinkInfo {
  webUrl: string;
  relationship: string;
}

/** Add a link by id. A repeated id is accepted only when its webUrl and relationship are identical. */
function mergeLink(into: Map<string, LinkInfo>, id: string, info: LinkInfo): boolean {
  const seen = into.get(id);
  if (seen && (seen.webUrl !== info.webUrl || seen.relationship !== info.relationship)) return false;
  into.set(id, info);
  return true;
}

interface PageResult {
  ok: true;
  links: Map<string, LinkInfo>;
  rows: number;
  unreadable: number;
  hasNext: boolean;
  cursor: string | null;
}

function parsePage(json: unknown): PageResult | { ok: false; cause: UnknownCause } {
  if (!isObject(json)) return { ok: false, cause: 'BAD_DATA' };
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    return { ok: false, cause: causeForGraphqlError(json.errors) };
  }
  const data = isObject(json.data) ? json.data : undefined;
  const conn = data && isObject(data.customQuery) ? data.customQuery : undefined;
  if (!conn) return { ok: false, cause: 'UPSTREAM' };
  if (!Array.isArray(conn.edges)) return { ok: false, cause: 'BAD_DATA' };

  // Paging metadata must be present and well formed; otherwise we cannot tell whether rows are missing.
  const pi = isObject(conn.pageInfo) ? conn.pageInfo : undefined;
  const hasNext = pi?.hasNextPage;
  if (!pi || typeof hasNext !== 'boolean') return { ok: false, cause: 'BAD_DATA' };

  const links = new Map<string, LinkInfo>();
  let rows = 0;
  let unreadable = 0;
  for (const edge of conn.edges) {
    const node = isObject(edge) && isObject(edge.node) ? edge.node : undefined;
    const columns = node && Array.isArray(node.columns) ? node.columns : undefined;
    if (!columns) {
      unreadable++;
      continue;
    }
    rows++;
    let valid = false;
    for (const col of columns) {
      if (!isObject(col) || col.key !== 'link') continue;
      const value = isObject(col.value) ? col.value : undefined;
      const d = value && isObject(value.data) ? value.data : undefined;
      if (!d || !isNonEmptyString(d.id) || !isNonEmptyString(d.webUrl)) continue;
      const info: LinkInfo = { webUrl: d.webUrl, relationship: typeof d.relationship === 'string' ? d.relationship : '' };
      if (!mergeLink(links, d.id, info)) return { ok: false, cause: 'CONFLICT' };
      valid = true;
    }
    if (!valid) unreadable++; // a row without a readable `link` column is not evidence of anything
  }
  return {
    ok: true,
    links,
    rows,
    unreadable,
    hasNext,
    cursor: typeof pi.endCursor === 'string' && pi.endCursor ? pi.endCursor : null,
  };
}

export async function resolveSopViaGraph(deps: GraphDeps): Promise<GraphResolution> {
  const ari = issueAri(deps.cloudId, deps.issueId);
  if (!ari) return { ok: false, cause: 'BAD_DATA' };
  if (!isNonEmptyString(deps.queryKey)) return { ok: false, cause: 'SETUP' };

  const deadline = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxPages = deps.maxPages ?? MAX_PAGES;
  const all = new Map<string, LinkInfo>();
  let rows = 0;
  let unreadable = 0;
  let after: string | null = null;
  let truncated = false;

  for (let page = 0; page < maxPages + 1; page++) {
    if (page === maxPages) {
      truncated = true; // still more pages after the budget
      break;
    }
    let res: HttpResponse;
    try {
      res = await withDeadline(
        deps.request(SOP_QUERY, { queryKey: deps.queryKey, queryParams: { id: ari }, after }),
        deadline,
      );
    } catch (e) {
      return { ok: false, cause: causeForThrown(e) };
    }
    const statusCause = causeForStatus(res.status);
    if (statusCause) return { ok: false, cause: statusCause };
    let json: unknown;
    try {
      json = JSON.parse(await withDeadline(res.text(), deadline));
    } catch (e) {
      return { ok: false, cause: e instanceof Error && e.message === 'deadline exceeded' ? 'TIMEOUT' : 'BAD_DATA' };
    }
    const parsed = parsePage(json);
    if (!parsed.ok) return parsed;
    for (const [id, l] of parsed.links) if (!mergeLink(all, id, l)) return { ok: false, cause: 'CONFLICT' };
    rows += parsed.rows;
    unreadable += parsed.unreadable;
    if (!parsed.hasNext) break;
    if (!parsed.cursor || parsed.cursor === after) return { ok: false, cause: 'PARTIAL' };
    after = parsed.cursor;
  }

  if (truncated || unreadable > 0) return { ok: false, cause: 'PARTIAL' };
  if (rows === 0) return { ok: false, cause: 'EMPTY' };

  const controlled = [...all.entries()].filter(([, l]) => l.relationship === SOP_LINK_RELATIONSHIP);
  if (controlled.length === 0) return { ok: false, cause: 'MISSING' };
  if (controlled.length > 1) return { ok: false, cause: 'AMBIGUOUS' };
  const [sourceId, link] = controlled[0]!;
  const parsed = parseSopUrl(link.webUrl);
  if (!parsed) return { ok: false, cause: 'BAD_DATA' };
  return {
    ok: true,
    value: {
      cloudId: deps.cloudId,
      issueId: deps.issueId,
      pageId: parsed.pageId,
      sourceId,
      host: parsed.host,
      mode: 'TEAMWORK_GRAPH',
    },
  };
}

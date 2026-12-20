/**
 * WAVE 0 SPIKE ONLY. Owner: lead.
 *
 * Throwaway handlers used to prove Check A (Teamwork Graph + Confluence + fail-closed)
 * and Check B (jira:workflowValidator) on the dev site. Replaced in Wave 2 by
 * src/server/{evaluation,resolvers,validator,store,scenario}.ts.
 *
 * Contains a token-guarded dev-only webtrigger that proxies asApp REST calls so the
 * spike can be driven from a terminal. It MUST be removed before any production deploy.
 */
import api, { assumeTrustedRoute, route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';

const STATE_KEY = 'spike:state';
const LAST_PROBE_KEY = 'spike:lastProbe';
const VALIDATOR_LOG_KEY = 'spike:validatorLog';
const QUERY_KEY_KEY = 'spike:twgQueryKey';

interface SpikeState {
  requiredRev: number;
  evidenceRev: number;
}

const DEFAULT_STATE: SpikeState = { requiredRev: 4, evidenceRev: 3 };

let warm = false; // module-scope flag: first invocation in a container is "cold"

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = Date.now();
  const value = await fn();
  return { ms: Date.now() - t0, value };
}

async function readBody(res: { status: number; text: () => Promise<string> }) {
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text: json ? undefined : text.slice(0, 500) };
}

function pageIdFromUrl(url: string): string | undefined {
  const m = url.match(/\/pages\/(\d+)/) ?? url.match(/[?&]pageId=(\d+)/);
  return m?.[1];
}

const TWG_ECHO = `query { echo(myString: "tracegate") }`;

// Persisted query (registered via TWG Labs). Cypher text registered:
//   MATCH (item:JiraWorkItem {ari: $id})-[:jira_work_item_links_jira_work_item_remote_link]->(link:JiraWorkItemRemoteLink) RETURN link
const TWG_PERSISTED = `
query TraceGate_issueRemoteLinks($queryKey: String!, $queryParams: CypherRequestParams) {
  customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 25) {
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

// ---------------------------------------------------------------------------
// Resolver (runs as the invoking user; used by issuePanel / adminPage)
// ---------------------------------------------------------------------------

const resolver = new Resolver();

resolver.define('probe', async (req) => {
  const ctx = req.context as {
    cloudId?: string;
    extension?: { issue?: { id?: string; key?: string } };
  };
  const issueKey = ctx.extension?.issue?.key;
  const issueId = ctx.extension?.issue?.id;
  const cloudId = ctx.cloudId;
  const out: Record<string, unknown> = { issueKey, issueId, cloudId, warm };
  warm = true;

  if (!issueKey || !issueId || !cloudId) {
    return { ...out, verdict: 'UNABLE_TO_VERIFY', cause: 'SETUP', note: 'no issue context' };
  }

  // 1. Jira remote links (REST, asUser)
  const rl = await timed(async () =>
    readBody(await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`)),
  );
  out.jiraRemoteLinks = { ms: rl.ms, ...rl.value };

  // 2. TWG echo + persisted query (asUser only; asApp does not expose requestTeamworkGraph)
  const echo = await timed(async () => {
    const r = await api.asUser().requestTeamworkGraph(TWG_ECHO);
    return readBody(r);
  });
  out.twgEcho = { ms: echo.ms, ...echo.value };

  const queryKey = ((await kvs.get(QUERY_KEY_KEY)) as string | undefined) ?? process.env.TWG_QUERY_KEY;
  if (queryKey) {
    const issueAri = `ari:cloud:jira:${cloudId}:issue/${issueId}`;
    const twg = await timed(async () => {
      const r = await api
        .asUser()
        .requestTeamworkGraph(TWG_PERSISTED, { queryKey, queryParams: { id: issueAri } });
      return readBody(r);
    });
    out.twgPersisted = { ms: twg.ms, issueAri, ...twg.value };
  } else {
    out.twgPersisted = { skipped: 'TWG_QUERY_KEY not set' };
  }

  // 3. Confluence page from the first remote link that looks like a page URL
  const links = ((rl.value.json as Array<{ object?: { url?: string } }> | null) ?? [])
    .map((l) => l.object?.url ?? '')
    .filter(Boolean);
  const pageId = links.map(pageIdFromUrl).find(Boolean);
  out.derivedPageId = pageId ?? null;
  if (pageId) {
    const pg = await timed(async () =>
      readBody(await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`)),
    );
    out.confluencePage = { ms: pg.ms, ...pg.value };
  }

  await kvs.set(LAST_PROBE_KEY, { at: new Date().toISOString(), out });
  return out;
});

export const handler = resolver.getDefinitions();

// ---------------------------------------------------------------------------
// jira:workflowValidator (function-backed). Contract verified in docs/platform-checks.md.
// ---------------------------------------------------------------------------

interface ValidatorArgs {
  issue: { id: string; key: string };
  configuration?: unknown;
  context: { cloudId: string };
  user: { accountId: string };
  transition: { from?: { id: string }; to: { id: string } };
  modifiedFields?: Record<string, unknown>;
}

export const validate = async (args: ValidatorArgs) => {
  const t0 = Date.now();
  const cold = !warm;
  warm = true;
  const log: Record<string, unknown> = {
    at: new Date().toISOString(),
    cold,
    issueKey: args?.issue?.key,
    transitionFrom: args?.transition?.from?.id,
    transitionTo: args?.transition?.to?.id,
    userAccountId: args?.user?.accountId,
    argKeys: Object.keys(args ?? {}),
  };
  let result = false;
  let errorMessage = 'TraceGate: unable to verify evidence. Transition blocked (fail-closed).';
  try {
    const state = ((await kvs.get(STATE_KEY)) as SpikeState | undefined) ?? DEFAULT_STATE;
    log.state = state;
    if (state.evidenceRev === state.requiredRev) {
      result = true;
      errorMessage = '';
    } else {
      errorMessage = `TraceGate: evidence is for Rev ${state.evidenceRev}, but this change requires Rev ${state.requiredRev}.`;
    }

    // Diagnostic only (does NOT influence the decision): can the validator reach TWG / Confluence?
    try {
      const r = await api.asUser().requestTeamworkGraph(TWG_ECHO);
      log.twgAsUser = { status: r.status, body: (await r.text()).slice(0, 300) };
    } catch (e) {
      log.twgAsUser = { error: String(e).slice(0, 300) };
    }
    try {
      const r = await api.asApp().requestJira(route`/rest/api/3/issue/${args.issue.key}?fields=status`);
      log.jiraAsApp = { status: r.status };
    } catch (e) {
      log.jiraAsApp = { error: String(e).slice(0, 300) };
    }
  } catch (e) {
    // Fail closed on ANY error.
    result = false;
    log.error = String(e).slice(0, 300);
  }
  log.result = result;
  log.ms = Date.now() - t0;
  console.log('TRACEGATE_VALIDATOR', JSON.stringify(log));
  try {
    const prev = ((await kvs.get(VALIDATOR_LOG_KEY)) as unknown[] | undefined) ?? [];
    await kvs.set(VALIDATOR_LOG_KEY, [...prev, log].slice(-20));
  } catch {
    /* logging must never change the decision */
  }
  return result ? { result: true } : { result: false, errorMessage };
};

// ---------------------------------------------------------------------------
// DEV-ONLY webtrigger (token guarded). Remove before production deploy.
// ---------------------------------------------------------------------------

interface WtRequest {
  method?: string;
  body?: string;
}

function wtResponse(statusCode: number, body: unknown) {
  return {
    statusCode,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(body),
  };
}

export const trigger = async (req: WtRequest) => {
  let input: Record<string, any> = {};
  try {
    input = JSON.parse(req.body ?? '{}');
  } catch {
    return wtResponse(400, { error: 'bad json' });
  }
  const expected = process.env.SPIKE_TOKEN;
  if (!expected || input.token !== expected) {
    return wtResponse(403, { error: 'forbidden' });
  }
  try {
    switch (input.action) {
      case 'getState':
        return wtResponse(200, {
          state: (await kvs.get(STATE_KEY)) ?? DEFAULT_STATE,
          lastProbe: await kvs.get(LAST_PROBE_KEY),
          validatorLog: await kvs.get(VALIDATOR_LOG_KEY),
        });
      case 'setEvidence': {
        const prev = ((await kvs.get(STATE_KEY)) as SpikeState | undefined) ?? DEFAULT_STATE;
        const next = { ...prev, evidenceRev: Number(input.evidenceRev) };
        await kvs.set(STATE_KEY, next);
        return wtResponse(200, { state: next });
      }
      case 'setQueryKey':
        await kvs.set(QUERY_KEY_KEY, String(input.queryKey));
        return wtResponse(200, { ok: true });
      case 'clearValidatorLog':
        await kvs.delete(VALIDATOR_LOG_KEY);
        return wtResponse(200, { ok: true });
      case 'jira':
      case 'confluence': {
        const path = String(input.path ?? '');
        if (!path.startsWith('/')) return wtResponse(400, { error: 'path must start with /' });
        const init: { method: string; headers: Record<string, string>; body?: string } = {
          method: String(input.method ?? 'GET'),
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        };
        if (input.payload !== undefined) init.body = JSON.stringify(input.payload);
        const t0 = Date.now();
        const url = assumeTrustedRoute(path); // dev-only proxy; token-guarded above
        const res =
          input.action === 'jira'
            ? await api.asApp().requestJira(url, init)
            : await api.asApp().requestConfluence(url, init);
        const parsed = await readBody(res);
        return wtResponse(200, { ms: Date.now() - t0, ...parsed });
      }
      default:
        return wtResponse(400, { error: 'unknown action' });
    }
  } catch (e) {
    return wtResponse(500, { error: String(e).slice(0, 500) });
  }
};

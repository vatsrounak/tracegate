import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { actorFromResolverContext, decodeValidatorPayload, isPageOwner } from '../../src/integrations/auth';
import { createPage, decodePage, getPageSnapshot, updatePage } from '../../src/integrations/confluence';
import { SOP_CYPHER, SOP_QUERY, issueAri, resolveSopViaGraph, type TwgRequest } from '../../src/integrations/graph';
import { ensureWorkflow } from '../../src/server/jira-setup';
import { requestJson, type HttpFn, type HttpResponse } from '../../src/integrations/http';
import {
  buildWorkflowCreateBody,
  classifyProbe,
  inspectWorkflowResponse,
  inspectWorkflowValidator,
  readRequirementBaseline,
  resolveSopViaRemoteLink,
  transitionIssue,
  writeRequirementBaseline,
} from '../../src/integrations/jira';
import { SOP_LINK_RELATIONSHIP, pageIdFromUrl, parseSopUrl } from '../../src/integrations/links';

const res = (status: number, body: unknown = ''): HttpResponse => ({
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});
const http = (r: HttpResponse | (() => Promise<HttpResponse>)): HttpFn => async () => (typeof r === 'function' ? r() : r);
const never = () => new Promise<HttpResponse>(() => {});

const PAGE_URL = 'https://x.atlassian.net/wiki/spaces/S/pages/3670017/SOP';
const node = (id: string, over: Record<string, unknown> = {}) => ({
  node: {
    columns: [
      {
        key: 'link',
        value: {
          __typename: 'CypherQueryResultNode',
          id: `ari:link/${id}`,
          data: { __typename: 'JiraWorkItemRemoteLink', id, title: 'SOP', webUrl: PAGE_URL, relationship: SOP_LINK_RELATIONSHIP, ...over },
        },
      },
    ],
  },
});
const gql = (edges: unknown[], pageInfo: unknown = { hasNextPage: false, endCursor: null }) => ({
  data: { customQuery: { edges, pageInfo } },
});

const twg = (...pages: unknown[]): { request: TwgRequest; calls: unknown[] } => {
  const calls: unknown[] = [];
  let i = 0;
  return {
    calls,
    request: async (_q, vars) => {
      calls.push(vars);
      const body = pages[Math.min(i++, pages.length - 1)];
      return typeof body === 'function' ? (body as () => Promise<HttpResponse>)() : res(200, body);
    },
  };
};
const graph = (request: TwgRequest, over: Record<string, unknown> = {}) =>
  resolveSopViaGraph({ request, queryKey: 'qk-1', cloudId: 'cloud-1', issueId: '10001', deadlineMs: 50, ...over });

describe('graph adapter (T08, T09)', () => {
  it('resolves the single controlled SOP', async () => {
    const t = twg(gql([node('rl-1')]));
    const r = await graph(t.request);
    expect(r).toEqual({
      ok: true,
      value: { cloudId: 'cloud-1', issueId: '10001', pageId: '3670017', sourceId: 'rl-1', host: 'x.atlassian.net', mode: 'TEAMWORK_GRAPH' },
    });
    expect(t.calls[0]).toEqual({ queryKey: 'qk-1', queryParams: { id: 'ari:cloud:jira:cloud-1:issue/10001' }, after: null });
  });

  it('de-duplicates pagination repeats of the same link', async () => {
    const t = twg(
      gql([node('rl-1')], { hasNextPage: true, endCursor: 'c1' }),
      gql([node('rl-1')], { hasNextPage: false, endCursor: null }),
    );
    const r = await graph(t.request);
    expect(r.ok).toBe(true);
    expect(t.calls).toHaveLength(2);
    expect((t.calls[1] as { after: string }).after).toBe('c1');
  });

  it('two distinct controlled links are AMBIGUOUS', async () => {
    const r = await graph(twg(gql([node('rl-1'), node('rl-2', { webUrl: 'https://x/wiki/spaces/S/pages/999/Other' })])).request);
    expect(r).toEqual({ ok: false, cause: 'AMBIGUOUS' });
  });

  it('a link without the controlled relationship does not count (MISSING)', async () => {
    const r = await graph(twg(gql([node('rl-1', { relationship: 'relates to' })])).request);
    expect(r).toEqual({ ok: false, cause: 'MISSING' });
  });

  it('zero rows, which is also how a missing TWG scope looks, is EMPTY', async () => {
    expect(await graph(twg(gql([])).request)).toEqual({ ok: false, cause: 'EMPTY' });
  });

  it('silent scope omission: rows with null data are PARTIAL', async () => {
    const nullData = { node: { columns: [{ key: 'link', value: { __typename: 'CypherQueryResultNode', id: 'x', data: null } }] } };
    expect(await graph(twg(gql([nullData])).request)).toEqual({ ok: false, cause: 'PARTIAL' });
    const noWebUrl = node('rl-1', { webUrl: null });
    expect(await graph(twg(gql([noWebUrl])).request)).toEqual({ ok: false, cause: 'PARTIAL' });
  });

  it('truncated pagination is PARTIAL', async () => {
    const more = gql([node('rl-1')], { hasNextPage: true, endCursor: 'c' });
    const t = twg(
      more,
      gql([node('rl-1')], { hasNextPage: true, endCursor: 'c2' }),
      gql([node('rl-1')], { hasNextPage: true, endCursor: 'c3' }),
      gql([node('rl-1')], { hasNextPage: true, endCursor: 'c4' }),
      gql([node('rl-1')], { hasNextPage: true, endCursor: 'c5' }),
    );
    expect(await graph(t.request)).toEqual({ ok: false, cause: 'PARTIAL' });
    // A cursor that does not advance is also PARTIAL, not an infinite loop.
    const stuck = twg(gql([node('rl-1')], { hasNextPage: true, endCursor: null }));
    expect(await graph(stuck.request)).toEqual({ ok: false, cause: 'PARTIAL' });
  });

  it('HTTP 200 with GraphQL errors fails closed and maps the code', async () => {
    const err = (code: string) => ({ data: { customQuery: null }, errors: [{ message: 'secret detail', extensions: { code } }] });
    expect(await graph(twg(err('QUERY_NOT_FOUND')).request)).toEqual({ ok: false, cause: 'SETUP' });
    expect(await graph(twg(err('UNAUTHORIZED')).request)).toEqual({ ok: false, cause: 'ACCESS' });
    expect(await graph(twg(err('INTERNAL')).request)).toEqual({ ok: false, cause: 'UPSTREAM' });
    expect(await graph(twg({ data: { customQuery: null } }).request)).toEqual({ ok: false, cause: 'UPSTREAM' });
  });

  it('HTTP, parse, timeout and thrown failures map to causes', async () => {
    const status = (s: number) => graph(async () => res(s));
    expect(await status(401)).toEqual({ ok: false, cause: 'ACCESS' });
    expect(await status(403)).toEqual({ ok: false, cause: 'ACCESS' });
    expect(await status(500)).toEqual({ ok: false, cause: 'UPSTREAM' });
    expect(await status(429)).toEqual({ ok: false, cause: 'UPSTREAM' });
    expect(await graph(async () => res(200, 'not json'))).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await graph(never)).toEqual({ ok: false, cause: 'TIMEOUT' });
    expect(await graph(async () => { throw new Error('boom: private'); })).toEqual({ ok: false, cause: 'UPSTREAM' });
  });

  it('a missing query key or bad ids fail closed without calling Teamwork Graph', async () => {
    let called = false;
    const spy: TwgRequest = async () => { called = true; return res(200, {}); };
    expect(await graph(spy, { queryKey: undefined })).toEqual({ ok: false, cause: 'SETUP' });
    expect(await graph(spy, { queryKey: '  ' })).toEqual({ ok: false, cause: 'SETUP' });
    expect(await graph(spy, { issueId: '1 OR 1=1' })).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(called).toBe(false);
  });

  it('an unparseable page URL is BAD_DATA', async () => {
    expect(await graph(twg(gql([node('rl-1', { webUrl: 'https://example.com/docs' })])).request)).toEqual({ ok: false, cause: 'BAD_DATA' });
  });

  it('error results never include response text', async () => {
    const r = await graph(twg({ errors: [{ message: 'PRIVATE PAGE TITLE', extensions: { code: 'X' } }] }).request);
    expect(JSON.stringify(r)).not.toContain('PRIVATE');
  });

  it('mirrors the committed query files', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    expect(norm(readFileSync('src/integrations/sop-query.graphql', 'utf8'))).toBe(norm(SOP_QUERY));
    expect(norm(readFileSync('src/integrations/sop-traversal.cypher', 'utf8'))).toBe(norm(SOP_CYPHER));
    expect(SOP_QUERY).not.toContain('cypherQuery(');
    expect(issueAri('c', '1')).toBe('ari:cloud:jira:c:issue/1');
  });
});

describe('jira remote link (validator path, T08/T09)', () => {
  const link = (id: number, url = PAGE_URL, relationship = SOP_LINK_RELATIONSHIP) => ({ id, relationship, object: { url, title: 't' } });
  const run = (r: HttpResponse | (() => Promise<HttpResponse>)) =>
    resolveSopViaRemoteLink({ http: http(r), cloudId: 'cloud-1', issueId: '10001', deadlineMs: 50 });

  it('resolves the controlled link and reports the source actually used', async () => {
    expect(await run(res(200, [link(10102), link(7, 'https://x/y', 'relates to')]))).toEqual({
      ok: true,
      value: { cloudId: 'cloud-1', issueId: '10001', pageId: '3670017', sourceId: '10102', host: 'x.atlassian.net', mode: 'JIRA_REMOTE_LINK_FALLBACK' },
    });
  });

  it('empty, uncontrolled, ambiguous and malformed fail closed', async () => {
    expect(await run(res(200, []))).toEqual({ ok: false, cause: 'EMPTY' });
    expect(await run(res(200, [link(1, PAGE_URL, 'relates to')]))).toEqual({ ok: false, cause: 'MISSING' });
    expect(await run(res(200, [link(1), link(2)]))).toEqual({ ok: false, cause: 'AMBIGUOUS' });
    expect(await run(res(200, [link(1, 'https://example.com/none')]))).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await run(res(200, { not: 'array' }))).toEqual({ ok: false, cause: 'BAD_DATA' });
  });

  it('maps HTTP errors and timeouts', async () => {
    expect(await run(res(403))).toEqual({ ok: false, cause: 'ACCESS' });
    expect(await run(res(404))).toEqual({ ok: false, cause: 'MISSING' });
    expect(await run(res(503))).toEqual({ ok: false, cause: 'UPSTREAM' });
    expect(await run(never)).toEqual({ ok: false, cause: 'TIMEOUT' });
  });
});

describe('confluence adapter (T09, T10)', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    id: '3670017',
    title: 'SOP-042',
    spaceId: '3375106',
    ownerId: 'acct-1',
    version: { number: 8, createdAt: '2026-12-20T10:10:52.954Z', authorId: 'acct-1' },
    _links: { base: 'https://x.atlassian.net/wiki', webui: '/spaces/S/pages/3670017/SOP' },
    ...over,
  });
  const get = (r: HttpResponse | (() => Promise<HttpResponse>), pageId = '3670017') =>
    getPageSnapshot({ http: http(r), cloudId: 'cloud-1', pageId, deadlineMs: 50 });

  it('normalizes version.number and version.createdAt', async () => {
    expect(await get(res(200, body()))).toEqual({
      ok: true,
      value: {
        cloudId: 'cloud-1',
        spaceId: '3375106',
        pageId: '3670017',
        title: 'SOP-042',
        version: 8,
        editedAt: '2026-12-20T10:10:52.954Z',
        ownerId: 'acct-1',
        webUrl: 'https://x.atlassian.net/wiki/spaces/S/pages/3670017/SOP',
      },
    });
  });

  it.each([
    [401, 'ACCESS'],
    [403, 'ACCESS'],
    [404, 'MISSING'],
    [429, 'UPSTREAM'],
    [500, 'UPSTREAM'],
    [503, 'UPSTREAM'],
  ])('maps HTTP %i to %s', async (status, cause) => {
    expect(await get(res(status, { message: 'private title' }))).toEqual({ ok: false, cause });
  });

  it('maps a deadline to TIMEOUT and a thrown error to UPSTREAM', async () => {
    expect(await get(never)).toEqual({ ok: false, cause: 'TIMEOUT' });
    expect(await get(async () => { throw new Error('socket'); })).toEqual({ ok: false, cause: 'UPSTREAM' });
  });

  it('malformed payloads are BAD_DATA', async () => {
    const bad = async (o: Record<string, unknown>) => (await get(res(200, body(o)))).ok;
    expect(await bad({ ownerId: null })).toBe(false);
    expect(await bad({ title: '' })).toBe(false);
    expect(await bad({ version: { number: 0, createdAt: '2026-12-20T10:10:52.954Z' } })).toBe(false);
    expect(await bad({ version: { number: 1.5, createdAt: '2026-12-20T10:10:52.954Z' } })).toBe(false);
    expect(await bad({ version: { number: 2, createdAt: 'yesterday' } })).toBe(false);
    expect(await bad({ version: { number: 2 } })).toBe(false);
    expect(await bad({ spaceId: undefined })).toBe(false);
    expect(await get(res(200, 'not json'))).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(decodePage('c', null)).toEqual({ ok: false, cause: 'BAD_DATA' });
  });

  it('a response for a different page is CONFLICT; bad page ids never reach the network', async () => {
    expect(await get(res(200, body({ id: '999' })))).toEqual({ ok: false, cause: 'CONFLICT' });
    let called = false;
    const spy: HttpFn = async () => { called = true; return res(200, {}); };
    expect(await getPageSnapshot({ http: spy, cloudId: 'c', pageId: '../../x' })).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(called).toBe(false);
  });

  it('create and update helpers send storage-format bodies and map results', async () => {
    const sent: { path: string; init?: { method?: string; body?: string } }[] = [];
    const rec: HttpFn = async (path, init) => {
      sent.push({ path, init });
      return res(200, { id: '55', version: { number: 9 } });
    };
    expect(await createPage(rec, { spaceId: 's', title: 't', body: '<p>x</p>' })).toEqual({ ok: true, value: { id: '55' } });
    expect(await updatePage(rec, { pageId: '55', title: 't', body: '<p>y</p>', version: 9 })).toEqual({ ok: true, value: { version: 9 } });
    expect(JSON.parse(sent[1]!.init!.body!).version.number).toBe(9);
    expect(await updatePage(rec, { pageId: '55', title: 't', body: 'b', version: 1 })).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await updatePage(async () => res(409), { pageId: '55', title: 't', body: 'b', version: 3 })).toEqual({ ok: false, cause: 'CONFLICT' });
  });
});

describe('requirement baseline (T10)', () => {
  const rev = {
    requirementIssueId: '10002',
    rev: 4,
    text: 'must include UTC offset',
    buildId: 'DEMO-004',
    testIssueId: '10003',
    expectedPageId: '3670017',
    expectedSpaceId: '3375106',
    ownerId: 'acct-1',
  };
  it('decodes a valid baseline and rejects malformed or mismatched ones', async () => {
    expect(await readRequirementBaseline(http(res(200, { key: 'tracegate.revision', value: rev })), '10002')).toEqual({ ok: true, value: rev });
    expect(await readRequirementBaseline(http(res(200, { value: { ...rev, rev: 'four' } })), '10002')).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await readRequirementBaseline(http(res(200, { value: { ...rev, buildId: '' } })), '10002')).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await readRequirementBaseline(http(res(200, { value: rev })), '99999')).toEqual({ ok: false, cause: 'CONFLICT' });
    expect(await readRequirementBaseline(http(res(404)), '10002')).toEqual({ ok: false, cause: 'MISSING' });
  });
});

describe('workflow validator inspection', () => {
  const ARI = 'ari:cloud:ecosystem::extension/app/env/static/tracegate-approve';
  const wf = (validators: unknown[], to = '10022') => ({
    workflows: [
      {
        name: 'W',
        transitions: [
          { id: '1', type: 'INITIAL', toStatusReference: '10001', validators: [] },
          { id: '11', type: 'DIRECTED', name: 'Approve', toStatusReference: to, validators },
        ],
      },
    ],
  });
  const attached = { ruleKey: 'forge:expression-validator', parameters: { key: ARI, config: '{}' } };

  it('CONFIGURED when the Forge validator is on the Approve transition', () => {
    expect(inspectWorkflowResponse(wf([attached]), { toStatusId: '10022', extensionAri: ARI })).toBe('CONFIGURED');
  });

  it('MISSING when absent or when a different module is attached', () => {
    expect(inspectWorkflowResponse(wf([]), { toStatusId: '10022', extensionAri: ARI })).toBe('MISSING');
    const other = { ruleKey: 'forge:expression-validator', parameters: { key: ARI.replace('tracegate-approve', 'other-app') } };
    expect(inspectWorkflowResponse(wf([other]), { toStatusId: '10022', extensionAri: ARI })).toBe('MISSING');
    const wrongRule = { ruleKey: 'system:something', parameters: { key: ARI } };
    expect(inspectWorkflowResponse(wf([wrongRule]), { toStatusId: '10022', extensionAri: ARI })).toBe('MISSING');
  });

  it('UNKNOWN for unexpected shapes or an unknown target status', () => {
    expect(inspectWorkflowResponse(null, { toStatusId: '1', extensionAri: ARI })).toBe('UNKNOWN');
    expect(inspectWorkflowResponse({ workflows: [] }, { toStatusId: '1', extensionAri: ARI })).toBe('UNKNOWN');
    expect(inspectWorkflowResponse(wf([attached], '99999'), { toStatusId: '10022', extensionAri: ARI })).toBe('UNKNOWN');
  });

  it('posts projectAndIssueTypes and degrades to UNKNOWN on errors', async () => {
    let body = '';
    const rec: HttpFn = async (_p, init) => {
      body = init?.body ?? '';
      return res(200, wf([attached]));
    };
    const r = await inspectWorkflowValidator(rec, { projectId: '10201', issueTypeId: '10005', toStatusId: '10022', extensionAri: ARI });
    expect(r).toEqual({ state: 'CONFIGURED', source: 'WORKFLOWS_API' });
    expect(JSON.parse(body)).toEqual({ projectAndIssueTypes: [{ projectId: '10201', issueTypeId: '10005' }] });
    expect(await inspectWorkflowValidator(async () => res(403), { projectId: '1', issueTypeId: '2', toStatusId: '3', extensionAri: ARI })).toEqual({
      state: 'UNKNOWN',
      source: 'WORKFLOWS_API',
    });
  });

  it('negative probe needs a TraceGate-specific rejection (T18)', async () => {
    const blocked = (msg: string) => async () => res(400, { errorMessages: [msg] });
    const trace = await transitionIssue(blocked('TraceGate: evidence is stale.'), 'TGS-1', '11');
    expect(classifyProbe(trace)).toEqual({ state: 'PROBE_CONFIRMED', source: 'NEGATIVE_PROBE' });
    const other = await transitionIssue(blocked('Field required'), 'TGS-1', '11');
    expect(classifyProbe(other).state).toBe('MISSING');
    expect(classifyProbe(await transitionIssue(async () => res(204), 'TGS-1', '11')).state).toBe('MISSING');
    expect(classifyProbe(await transitionIssue(async () => res(500), 'TGS-1', '11')).state).toBe('UNKNOWN');
    expect(classifyProbe(await transitionIssue(async () => { throw new Error('x'); }, 'TGS-1', '11')).state).toBe('UNKNOWN');
  });

  it('workflow create body attaches the validator to Approve only', () => {
    const body = buildWorkflowCreateBody({
      name: 'W',
      inReview: { id: '10001', name: 'In Review' },
      approved: { id: '10022', name: 'Approved' },
      validatorExtensionAri: ARI,
    });
    const t = body.workflows[0]!.transitions;
    expect(t.find((x) => x.name === 'Approve')!.validators).toHaveLength(1);
    expect(t.filter((x) => x.name !== 'Approve').every((x) => x.validators.length === 0)).toBe(true);
  });
});

describe('workflow create body statuses', () => {
  const ARI = 'ari:cloud:ecosystem::extension/app/env/static/tracegate-approve';
  const base = { name: 'W', validatorExtensionAri: ARI };
  it('preserves the category of an existing Approved status', () => {
    const body = buildWorkflowCreateBody({
      ...base,
      inReview: { id: '10001', name: 'In Review', statusCategory: 'IN_PROGRESS' },
      approved: { id: '10022', name: 'Approved', statusCategory: 'DONE' },
    });
    expect(body.statuses.find((x) => x.name === 'Approved')).toMatchObject({ id: '10022', statusCategory: 'DONE' });
    expect(body.statuses.find((x) => x.name === 'In Review')!.statusCategory).toBe('IN_PROGRESS');
  });
  it('new statuses carry description and no id', async () => {
    const calls: { path: string; body?: string }[] = [];
    const http: HttpFn = async (path, init) => {
      calls.push({ path, body: init?.body });
      if (path.startsWith('/rest/api/3/workflows/search')) return res(200, { values: [] });
      if (path.startsWith('/rest/api/3/statuses/search')) return res(200, { values: [] });
      return res(400, { errorMessages: ['nope'] });
    };
    await ensureWorkflow(http, { name: 'W', validatorExtensionAri: ARI });
    const create = calls.find((c) => c.path === '/rest/api/3/workflows/create')!;
    const statuses = JSON.parse(create.body!).statuses as Record<string, unknown>[];
    expect(statuses).toHaveLength(2);
    for (const st of statuses) {
      expect(st).not.toHaveProperty('id');
      expect(st.statusReference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(st.description).toBe('');
    }
    expect(statuses.map((x) => x.statusCategory)).toEqual(['IN_PROGRESS', 'DONE']);
  });
  it('seed error log carries only step, operation and status (no response body)', async () => {
    const { withSeedDiagnostics } = await import('../../src/server/jira-setup');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const secret = 'Project "Patient Zero" secret-body-text';
      const wrapped = withSeedDiagnostics('stepProject', async () => ({
        status: 400,
        text: async () => JSON.stringify({ errorMessages: [secret], errors: { summary: secret } }),
      }));
      const out = await wrapped('/rest/api/3/issue/10001/remotelink?x=1', { method: 'POST', body: secret });
      expect(await out.text()).toContain('secret-body-text'); // callers still see the body
      const call = spy.mock.calls.find((c) => c[0] === 'TRACEGATE_SEED_ERROR')!;
      const logged = JSON.parse(call[1] as string) as Record<string, unknown>;
      expect(logged).toEqual({ step: 'stepProject', operation: 'POST /rest/api/3/issue/{id}/remotelink', status: 400 });
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret-body-text');
    } finally {
      spy.mockRestore();
    }
  });
});
describe('auth helpers', () => {
  it('decodes trusted resolver context and rejects missing identity', () => {
    const ok = actorFromResolverContext({
      accountId: 'acct-1',
      cloudId: 'cloud-1',
      moduleKey: 'tracegate-panel',
      extension: { issue: { id: '10001', key: 'TGS-1' } },
    });
    expect(ok).toEqual({
      ok: true,
      actor: { accountId: 'acct-1', cloudId: 'cloud-1', issueId: '10001', issueKey: 'TGS-1', moduleKey: 'tracegate-panel' },
    });
    expect(actorFromResolverContext({ cloudId: 'c' })).toEqual({ ok: false, error: 'DENIED' });
    expect(actorFromResolverContext(null)).toEqual({ ok: false, error: 'DENIED' });
  });

  it('decodes the validator payload and fails on missing context', () => {
    const p = {
      issue: { id: '1', key: 'TGS-1' },
      context: { cloudId: 'c' },
      user: { accountId: 'a' },
      transition: { from: { id: '10001' }, to: { id: '10022' } },
    };
    expect(decodeValidatorPayload(p)).toEqual({
      ok: true,
      value: { cloudId: 'c', issueId: '1', issueKey: 'TGS-1', actorId: 'a', fromStatusId: '10001', toStatusId: '10022' },
    });
    expect(decodeValidatorPayload({ ...p, context: {} })).toEqual({ ok: false });
    expect(decodeValidatorPayload(undefined)).toEqual({ ok: false });
  });

  it('owner check is the only identity rule', () => {
    expect(isPageOwner('a', 'a')).toBe(true);
    expect(isPageOwner('a', 'b')).toBe(false);
    expect(isPageOwner('', '')).toBe(false);
  });

  it('page ids parse from URLs', () => {
    expect(pageIdFromUrl(PAGE_URL)).toBe('3670017');
    expect(pageIdFromUrl('https://x/wiki/pages/viewpage.action?pageId=42')).toBe('42');
    expect(pageIdFromUrl('https://x/wiki/spaces/S/overview')).toBeUndefined();
  });
});

describe('empty 2xx bodies', () => {
  it.each([200, 201, 204])('HTTP %i with an empty body is a success with null json', async (status) => {
    expect(await requestJson(http(res(status, '')), '/x', undefined)).toEqual({ ok: true, value: { status, json: null } });
    expect(await requestJson(http(res(status, '  \n')), '/x', undefined)).toEqual({ ok: true, value: { status, json: null } });
  });

  it('still maps a non-empty unparseable body to BAD_DATA and non-2xx to its cause', async () => {
    expect(await requestJson(http(res(200, '{nope')), '/x', undefined)).toEqual({ ok: false, cause: 'BAD_DATA' });
    expect(await requestJson(http(res(500, '')), '/x', undefined)).toEqual({ ok: false, cause: 'UPSTREAM' });
  });

  it('writeRequirementBaseline succeeds when PUT issue property answers 200 or 201 with no body', async () => {
    const rev = { requirementIssueId: '1', rev: 4, text: 't', buildId: 'DEMO-004', testIssueId: '2', expectedPageId: '3', expectedSpaceId: '4', ownerId: 'a' };
    expect(await writeRequirementBaseline(http(res(200, '')), rev)).toEqual({ ok: true, value: null });
    expect(await writeRequirementBaseline(http(res(201, '')), rev)).toEqual({ ok: true, value: null });
  });

  it('an empty body never decodes to evidence (reads still fail closed)', async () => {
    expect((await readRequirementBaseline(http(res(200, '')), '10')).ok).toBe(false);
    expect((await getPageSnapshot({ http: http(res(200, '')), cloudId: 'c', pageId: '1' })).ok).toBe(false);
    expect((await resolveSopViaRemoteLink({ http: http(res(200, '')), cloudId: 'c', issueId: '1' })).ok).toBe(false);
  });
});

describe('pre-ship hardening: graph decoding (P1-05)', () => {
  it('requires pageInfo with a boolean hasNextPage (BAD_DATA otherwise)', async () => {
    for (const pageInfo of [undefined, null, 'x', {}, { hasNextPage: 'false' }, { hasNextPage: 1 }, { endCursor: 'c' }]) {
      const body = { data: { customQuery: { edges: [node('rl-1')], ...(pageInfo === undefined ? {} : { pageInfo }) } } };
      expect(await graph(twg(body).request)).toEqual({ ok: false, cause: 'BAD_DATA' });
    }
  });

  it('a row without a valid link column is unreadable (PARTIAL)', async () => {
    const otherColumn = { node: { columns: [{ key: 'other', value: { data: { id: 'x', webUrl: PAGE_URL } } }] } };
    expect(await graph(twg(gql([node('rl-1'), otherColumn])).request)).toEqual({ ok: false, cause: 'PARTIAL' });
    const noColumns = { node: { columns: [] } };
    expect(await graph(twg(gql([noColumns])).request)).toEqual({ ok: false, cause: 'PARTIAL' });
    const noId = node('rl-1', { id: '' });
    expect(await graph(twg(gql([noId])).request)).toEqual({ ok: false, cause: 'PARTIAL' });
  });

  it('rejects the same link id with a different webUrl or relationship', async () => {
    const otherUrl = node('rl-1', { webUrl: 'https://x.atlassian.net/wiki/spaces/S/pages/999/Other' });
    expect(await graph(twg(gql([node('rl-1'), otherUrl])).request)).toEqual({ ok: false, cause: 'CONFLICT' });
    const otherRel = node('rl-1', { relationship: 'relates to' });
    expect(await graph(twg(gql([node('rl-1'), otherRel])).request)).toEqual({ ok: false, cause: 'CONFLICT' });
    // Across pages too.
    const across = twg(gql([node('rl-1')], { hasNextPage: true, endCursor: 'c1' }), gql([otherUrl]));
    expect(await graph(across.request)).toEqual({ ok: false, cause: 'CONFLICT' });
    const acrossRel = twg(gql([node('rl-1')], { hasNextPage: true, endCursor: 'c1' }), gql([otherRel]));
    expect(await graph(acrossRel.request)).toEqual({ ok: false, cause: 'CONFLICT' });
  });

  it('still accepts an identical repeat across pages', async () => {
    const t = twg(gql([node('rl-1')], { hasNextPage: true, endCursor: 'c1' }), gql([node('rl-1')]));
    expect((await graph(t.request)).ok).toBe(true);
  });
});

describe('pre-ship hardening: links (P0-04)', () => {
  it('pageIdFromUrl requires https and a well-formed URL', () => {
    expect(pageIdFromUrl('https://x.atlassian.net/wiki/spaces/S/pages/3670017/SOP')).toBe('3670017');
    expect(pageIdFromUrl('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=3670017')).toBe('3670017');
    expect(pageIdFromUrl('http://x.atlassian.net/wiki/spaces/S/pages/3670017/SOP')).toBeUndefined();
    expect(pageIdFromUrl('javascript:alert(1)//pages/3670017/')).toBeUndefined();
    expect(pageIdFromUrl('ftp://x/wiki/spaces/S/pages/3670017')).toBeUndefined();
    expect(pageIdFromUrl('/wiki/spaces/S/pages/3670017')).toBeUndefined();
    expect(pageIdFromUrl('not a url pages/3670017')).toBeUndefined();
    expect(pageIdFromUrl('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=abc')).toBeUndefined();
    expect(pageIdFromUrl('https://example.com/docs')).toBeUndefined();
  });

  it('a non-HTTPS controlled remote link is BAD_DATA', async () => {
    const r = await resolveSopViaRemoteLink({
      http: http(res(200, [{ id: 1, relationship: SOP_LINK_RELATIONSHIP, object: { url: 'http://x.atlassian.net/wiki/spaces/S/pages/3670017/SOP', title: 't' } }])),
      cloudId: 'cloud-1',
      issueId: '10001',
      deadlineMs: 50,
    });
    expect(r).toEqual({ ok: false, cause: 'BAD_DATA' });
  });

  it('rejects conflicting duplicate remote-link ids, accepts identical repeats', async () => {
    const link = (id: number, url: string) => ({ id, relationship: SOP_LINK_RELATIONSHIP, object: { url, title: 't' } });
    const run = (list: unknown[]) =>
      resolveSopViaRemoteLink({ http: http(res(200, list)), cloudId: 'cloud-1', issueId: '10001', deadlineMs: 50 });
    expect(await run([link(5, PAGE_URL), link(5, 'https://x.atlassian.net/wiki/spaces/S/pages/999/Other')])).toEqual({ ok: false, cause: 'CONFLICT' });
    expect((await run([link(5, PAGE_URL), link(5, PAGE_URL)])).ok).toBe(true);
  });

  it('an empty requirement baseline text is BAD_DATA', async () => {
    const rev = {
      requirementIssueId: '10002',
      rev: 4,
      text: 'UTC offset',
      buildId: 'DEMO-004',
      testIssueId: '10003',
      expectedPageId: '3670017',
      expectedSpaceId: '3375106',
      ownerId: 'acct-1',
    };
    expect((await readRequirementBaseline(http(res(200, { value: rev })), '10002')).ok).toBe(true);
    for (const text of ['', '   ']) {
      expect(await readRequirementBaseline(http(res(200, { value: { ...rev, text } })), '10002')).toEqual({ ok: false, cause: 'BAD_DATA' });
    }
  });
});

describe('pre-ship hardening: workflow inspection (P0-03)', () => {
  const ARI = 'ari:cloud:ecosystem::extension/app-1/env-prod/static/tracegate-approve';
  const validator = (key = ARI) => ({ ruleKey: 'forge:expression-validator', parameters: { key, config: '{}' } });
  const wf = (transitions: unknown[]) => ({ workflows: [{ name: 'W', transitions }] });
  const t = (name: string, validators: unknown[], over: Record<string, unknown> = {}) => ({
    id: name === 'Approve' ? '11' : '21',
    name,
    type: 'DIRECTED',
    toStatusReference: '10022',
    validators,
    ...over,
  });
  const p = { toStatusId: '10022', extensionAri: ARI };

  it('matches the exact Approve transition and the exact extension ARI', () => {
    expect(inspectWorkflowResponse(wf([t('Approve', [validator()])]), p)).toBe('CONFIGURED');
    expect(inspectWorkflowResponse(wf([t('Approve', [validator()])]), { ...p, transitionId: '11' })).toBe('CONFIGURED');
  });

  it('a validator on another transition into the same status does not count', () => {
    // "Skip review" also lands in Approved and carries the validator, but Approve itself has none.
    const json = wf([t('Approve', []), t('Skip review', [validator()], { id: '31' })]);
    expect(inspectWorkflowResponse(json, p)).toBe('MISSING');
    // Only a non-Approve transition leads to the status: nothing to confirm.
    expect(inspectWorkflowResponse(wf([t('Reopen', [validator()])]), p)).toBe('UNKNOWN');
  });

  it('the Approve transition must also have the stored transition id when it is known', () => {
    const json = wf([t('Approve', [validator()])]);
    expect(inspectWorkflowResponse(json, { ...p, transitionId: '99' })).toBe('UNKNOWN');
  });

  it('the same module key from another app or environment is MISSING, not CONFIGURED', () => {
    const other = 'ari:cloud:ecosystem::extension/app-2/env-dev/static/tracegate-approve';
    expect(inspectWorkflowResponse(wf([t('Approve', [validator(other)])]), p)).toBe('MISSING');
    expect(inspectWorkflowResponse(wf([t('Approve', [validator(`${ARI}/extra`)])]), p)).toBe('MISSING');
  });

  it('without a known extension ARI nothing can be confirmed', () => {
    expect(inspectWorkflowResponse(wf([t('Approve', [validator()])]), { toStatusId: '10022', extensionAri: undefined })).toBe('UNKNOWN');
    expect(inspectWorkflowResponse(wf([t('Approve', [validator()])]), { toStatusId: '10022', extensionAri: '  ' })).toBe('UNKNOWN');
  });

  it('inspectWorkflowValidator passes the ARI and transition id through', async () => {
    const ok = http(res(200, wf([t('Approve', [validator()])])));
    expect(await inspectWorkflowValidator(ok, { projectId: '1', issueTypeId: '2', toStatusId: '10022', extensionAri: ARI, transitionId: '11' })).toEqual({
      state: 'CONFIGURED',
      source: 'WORKFLOWS_API',
    });
    expect((await inspectWorkflowValidator(ok, { projectId: '1', issueTypeId: '2', toStatusId: '10022', extensionAri: undefined })).state).toBe('UNKNOWN');
  });
});

describe('SOP link host binding (adapters)', () => {
  it('returns the lower-case host of the parsed HTTPS link and rejects credentials and ports', () => {
    expect(parseSopUrl('https://X.Atlassian.net/wiki/spaces/S/pages/3670017/SOP')).toEqual({
      pageId: '3670017',
      host: 'x.atlassian.net',
    });
    expect(parseSopUrl('https://user:pw@x.atlassian.net/wiki/spaces/S/pages/3670017/SOP')).toBeUndefined();
    expect(parseSopUrl('https://x.atlassian.net:8443/wiki/spaces/S/pages/3670017/SOP')).toBeUndefined();
  });
});

/**
 * In-memory Jira / Confluence / Teamwork Graph / KVS used by the server tests. It implements only the
 * endpoints the TraceGate server calls, with the response shapes captured in docs/platform-checks.md.
 */
import { vi } from 'vitest';
import type { HttpFn, HttpInit, HttpResponse } from '../../src/integrations/http';
import type { TwgRequest } from '../../src/integrations/graph';
import type { Deps, Actor, Fence, Store } from '../../src/server/deps';
import { fenceOf } from '../../src/server/deps';
import { decodeDoc } from '../../src/server/store';
import type { TenantStoreDoc } from '../../src/shared/contracts';

type Json = Record<string, any>;

interface Issue {
  id: string;
  key: string;
  summary: string;
  labels: string[];
  statusId: string;
  projectKey: string;
  props: Record<string, unknown>;
}

interface Page {
  id: string;
  title: string;
  spaceId: string;
  ownerId: string;
  version: number;
  createdAt: string;
  bodies: string[];
}

interface Fault {
  re: RegExp;
  status?: number;
  hang?: boolean;
  times: number;
}

const res = (status: number, body?: unknown): HttpResponse => ({
  status,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

export class World {
  cloudId = 'cloud-1';
  judge = 'acct-judge';
  appUser = 'acct-app';
  site = 'https://site.atlassian.net';
  calls: string[] = [];
  clock = Date.parse('2026-12-20T10:00:00.000Z');
  private n = 10000;

  projects = new Map<string, { id: string; key: string; style: string; description?: string }>();
  issues: Issue[] = [];
  statuses: { id: string; name: string }[] = [];
  workflows: Json[] = [];
  schemes: { id: string; name: string; defaultWorkflow: string }[] = [];
  projectScheme = new Map<string, string>();
  remoteLinks = new Map<string, { id: string; url: string; relationship: string; title: string }[]>();
  pages = new Map<string, Page>();
  spaces = [{ id: '100', key: 'ENG', name: 'Engineering' }];
  appCanReadPages = true;
  twgDown = false;
  deletes = 0;
  faults: Fault[] = [];
  validator?: (issue: Issue) => Promise<{ result: boolean; errorMessage?: string }>;

  private id = () => String(++this.n);
  private tick = () => new Date((this.clock += 1000)).toISOString();

  /** Make the next `times` matching calls fail with `status` (or never answer when `hang`). */
  fault(re: RegExp, opts: { status?: number; hang?: boolean; times?: number } = {}) {
    this.faults.push({ re, status: opts.status ?? 500, ...(opts.hang ? { hang: true } : {}), times: opts.times ?? 1 });
  }
  clearFaults() {
    this.faults = [];
  }
  writes() {
    return this.calls.filter((c) => !c.startsWith('GET ') && !c.startsWith('TWG '));
  }

  http(product: 'jira' | 'conf', principal: 'user' | 'app'): HttpFn {
    return (path: string, init?: HttpInit) => this.handle(product, principal, path, init);
  }

  twg: TwgRequest = async (_q, variables) => {
    this.calls.push('TWG customQuery');
    if (this.twgDown) return res(500, {});
    const ari = String((variables as Json).queryParams.id);
    const issueId = ari.split('/').pop()!;
    const links = this.remoteLinks.get(issueId) ?? [];
    return res(200, {
      data: {
        customQuery: {
          edges: links.map((l) => ({
            node: {
              columns: [
                { key: 'link', value: { __typename: 'CypherQueryResultNode', id: l.id, data: { id: l.id, title: l.title, webUrl: l.url, relationship: l.relationship } } },
              ],
            },
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  };

  // ---- helpers for tests -----------------------------------------------------------------

  issue(key: string): Issue {
    return this.issues.find((i) => i.key === key)!;
  }
  statusName(i: Issue) {
    return this.statuses.find((s) => s.id === i.statusId)?.name;
  }
  /** What the judge does in Confluence: change the title, which bumps the live version. */
  editPageTitle(pageId: string, title: string) {
    const p = this.pages.get(pageId)!;
    p.title = title;
    p.version += 1;
    p.createdAt = this.tick();
  }
  /** Click Approve in Jira. */
  async approve(key: string): Promise<{ status: number; messages: string[] }> {
    const issue = this.issue(key);
    const r = await this.handle('jira', 'user', `/rest/api/3/issue/${issue.id}/transitions`, {
      method: 'POST',
      body: JSON.stringify({ transition: { id: '11' } }),
    });
    const text = await r.text();
    return { status: r.status, messages: text ? (JSON.parse(text).errorMessages ?? []) : [] };
  }

  // ---- router --------------------------------------------------------------------------------

  private async handle(product: string, principal: string, path: string, init?: HttpInit): Promise<HttpResponse> {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = new URL(path, 'https://x');
    const p = url.pathname;
    const sig = `${method} ${p}`;
    this.calls.push(`${sig}${url.search ? '' : ''}`);
    const body: Json = init?.body ? JSON.parse(init.body) : {};

    for (const f of this.faults) {
      if (f.times > 0 && f.re.test(sig)) {
        f.times -= 1;
        if (f.hang) return new Promise<HttpResponse>(() => undefined);
        return res(f.status ?? 500, { errorMessages: ['fault'] });
      }
    }
    let m: RegExpExecArray | null;

    // ------------------------------- Confluence -------------------------------------------
    if (product === 'conf') {
      const owner = principal === 'user' ? this.judge : this.appUser;
      if (method === 'GET' && p === '/wiki/api/v2/spaces') return res(200, { results: this.spaces.map((s) => ({ ...s, type: 'global', status: 'current' })) });
      if (method === 'GET' && p === '/wiki/api/v2/pages') {
        const title = url.searchParams.get('title');
        const space = url.searchParams.get('space-id');
        const hits = [...this.pages.values()].filter((x) => x.title === title && x.spaceId === space);
        return res(200, { results: hits.map((x) => ({ id: x.id, title: x.title })) });
      }
      if (method === 'POST' && p === '/wiki/api/v2/pages') {
        if ([...this.pages.values()].some((x) => x.title === body.title && x.spaceId === body.spaceId)) return res(400, {});
        const id = this.id();
        this.pages.set(id, { id, title: body.title, spaceId: body.spaceId, ownerId: owner, version: 1, createdAt: this.tick(), bodies: [body.body.value] });
        return res(200, { id });
      }
      if ((m = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(p))) {
        const page = this.pages.get(m[1]!);
        if (!page) return res(404, {});
        if (method === 'GET') {
          if (principal === 'app' && !this.appCanReadPages) return res(404, {});
          return res(200, {
            id: page.id,
            title: page.title,
            spaceId: page.spaceId,
            ownerId: page.ownerId,
            authorId: page.ownerId,
            version: { number: page.version, createdAt: page.createdAt },
            _links: { base: `${this.site}/wiki`, webui: `/spaces/ENG/pages/${page.id}/${encodeURIComponent(page.title)}` },
          });
        }
        if (method === 'PUT') {
          if (body.version.number !== page.version + 1) return res(409, {});
          page.version = body.version.number;
          page.title = body.title;
          page.createdAt = this.tick();
          page.bodies.push(body.body.value);
          return res(200, { id: page.id, version: { number: page.version } });
        }
        if (method === 'DELETE') {
          this.deletes++;
          this.pages.delete(page.id);
          return res(204);
        }
      }
      return res(404, {});
    }

    // --------------------------------- Jira ------------------------------------------------
    if (method === 'GET' && (m = /^\/rest\/api\/3\/project\/([A-Z0-9]+)$/.exec(p))) {
      const pr = this.projects.get(m[1]!);
      return pr ? res(200, pr) : res(404, {});
    }
    if (method === 'POST' && p === '/rest/api/3/project') {
      const pr = { id: this.id(), key: body.key as string, style: 'classic', description: (body.description as string | undefined) ?? '' };
      this.projects.set(pr.key, pr);
      return res(201, { id: pr.id, key: pr.key });
    }
    if (method === 'GET' && p === '/rest/api/3/issuetype/project') {
      return res(200, [
        { id: '10001', name: 'Epic', subtask: false },
        { id: '10002', name: 'Task', subtask: false },
        { id: '10003', name: 'Sub-task', subtask: true },
      ]);
    }
    if (method === 'GET' && p === '/rest/api/3/statuses/search') {
      const q = url.searchParams.get('searchString') ?? '';
      return res(200, { values: this.statuses.filter((s) => s.name.includes(q)).map((s) => ({ ...s, scope: { type: 'GLOBAL' } })) });
    }
    if (method === 'GET' && p === '/rest/api/3/workflows/search') {
      const q = url.searchParams.get('queryString') ?? '';
      return res(200, {
        values: this.workflows.filter((w) => String(w.name).includes(q)),
        statuses: this.statuses.map((s) => ({ ...s, statusReference: s.id })),
      });
    }
    if (method === 'POST' && p === '/rest/api/3/workflows/create') {
      const refs = new Map<string, string>();
      const out: Json[] = [];
      for (const s of body.statuses as Json[]) {
        let st = s.id ? this.statuses.find((x) => x.id === s.id) : undefined;
        if (!st) {
          st = { id: this.id(), name: s.name };
          this.statuses.push(st);
        }
        refs.set(s.statusReference, st.id);
        out.push({ id: st.id, name: st.name, statusReference: st.id });
      }
      const wfIn = body.workflows[0] as Json;
      const wf: Json = {
        id: this.id(),
        name: wfIn.name,
        transitions: (wfIn.transitions as Json[]).map((t) => ({
          ...t,
          toStatusReference: refs.get(t.toStatusReference) ?? t.toStatusReference,
        })),
      };
      this.workflows.push(wf);
      return res(200, { statuses: out, workflows: [wf] });
    }
    if (method === 'POST' && p === '/rest/api/3/workflows') {
      return res(200, { workflows: this.workflows });
    }
    if (method === 'GET' && p === '/rest/api/3/workflowscheme/project') {
      const sid = this.projectScheme.get(url.searchParams.get('projectId')!);
      const s = this.schemes.find((x) => x.id === sid);
      return res(200, { values: s ? [{ projectIds: [], workflowScheme: s }] : [{ projectIds: [], workflowScheme: { id: '0', name: 'Default', defaultWorkflow: 'jira' } }] });
    }
    if (method === 'GET' && p === '/rest/api/3/workflowscheme') return res(200, { values: this.schemes });
    if (method === 'POST' && p === '/rest/api/3/workflowscheme') {
      const s = { id: this.id(), name: body.name as string, defaultWorkflow: body.defaultWorkflow as string };
      this.schemes.push(s);
      return res(201, s);
    }
    if (method === 'PUT' && p === '/rest/api/3/workflowscheme/project') {
      const pr = [...this.projects.values()].find((x) => x.id === body.projectId);
      if (!pr || this.issues.some((i) => i.projectKey === pr.key)) return res(400, {});
      this.projectScheme.set(body.projectId, body.workflowSchemeId);
      return res(204);
    }
    if (method === 'POST' && p === '/rest/api/3/search/jql') {
      const label = /labels = "([^"]+)"/.exec(body.jql as string)?.[1];
      const hits = this.issues.filter((i) => i.labels.includes(label ?? '\u0000'));
      return res(200, { issues: hits.map((i) => ({ id: i.id, key: i.key })) });
    }
    if (method === 'POST' && p === '/rest/api/3/issue') {
      const f = body.fields as Json;
      const pr = this.projects.get(f.project.key)!;
      const wfName = this.schemes.find((s) => s.id === this.projectScheme.get(pr.id))?.defaultWorkflow;
      const inReview = this.statuses.find((s) => s.name === 'In Review');
      const statusId = wfName && inReview ? inReview.id : 'todo';
      const n = this.issues.filter((i) => i.projectKey === pr.key).length + 1;
      const issue: Issue = { id: this.id(), key: `${pr.key}-${n}`, summary: f.summary, labels: f.labels ?? [], statusId, projectKey: pr.key, props: {} };
      this.issues.push(issue);
      return res(201, { id: issue.id, key: issue.key });
    }
    if (method === 'POST' && p === '/rest/api/3/issueLink') return res(201);

    if ((m = /^\/rest\/api\/3\/issue\/([^/]+)(?:\/(.*))?$/.exec(p))) {
      const issue = this.issues.find((i) => i.id === m![1] || i.key === m![1]);
      if (!issue) return res(404, {});
      const sub = m[2] ?? '';
      if (method === 'GET' && sub === '') {
        return res(200, { id: issue.id, key: issue.key, fields: { status: { id: issue.statusId, name: this.statusName(issue) ?? 'To Do' } } });
      }
      if (sub === 'properties/tracegate.revision') {
        if (method === 'PUT') {
          issue.props['tracegate.revision'] = body;
          return res(200, {});
        }
        return issue.props['tracegate.revision'] === undefined ? res(404, {}) : res(200, { key: 'tracegate.revision', value: issue.props['tracegate.revision'] });
      }
      if (sub === 'remotelink') {
        const list = this.remoteLinks.get(issue.id) ?? [];
        if (method === 'GET') return res(200, list.map((l) => ({ id: Number(l.id), relationship: l.relationship, object: { url: l.url, title: l.title } })));
        if (method === 'POST') {
          const l = { id: this.id(), url: body.object.url as string, relationship: body.relationship as string, title: body.object.title as string };
          this.remoteLinks.set(issue.id, [...list, l]);
          return res(201, { id: Number(l.id) });
        }
      }
      if (sub === 'transitions') {
        const inReview = this.statuses.find((s) => s.name === 'In Review');
        const approved = this.statuses.find((s) => s.name === 'Approved');
        if (!inReview || !approved) return res(200, { transitions: [] });
        if (method === 'GET') {
          return res(200, {
            transitions:
              issue.statusId === inReview.id
                ? [{ id: '11', name: 'Approve', to: { id: approved.id } }]
                : [{ id: '21', name: 'Reopen', to: { id: inReview.id } }],
          });
        }
        if (method === 'POST') {
          const tid = body.transition.id;
          if (tid === '11' && issue.statusId === inReview.id) {
            const v = this.validator ? await this.validator(issue) : { result: true };
            if (!v.result) return res(400, { errorMessages: [v.errorMessage ?? 'blocked'], errors: {} });
            issue.statusId = approved.id;
            return res(204);
          }
          if (tid === '21' && issue.statusId === approved.id) {
            issue.statusId = inReview.id;
            return res(204);
          }
          return res(400, { errorMessages: ['bad transition'] });
        }
      }
    }
    return res(404, {});
  }
}

// --------------------------------------------------------------------------------------------
// Store: same fence semantics as the KVS store, with a JSON round trip and the real decoder.
// --------------------------------------------------------------------------------------------

export function memoryStore(): Store & { raw(cloudId: string): string | undefined; poke(cloudId: string, v: unknown): void } {
  const data = new Map<string, string>();
  const key = (c: string) => `tg1:${c}:state`;
  const load: Store['load'] = async (cloudId) => {
    const raw = data.get(key(cloudId));
    if (raw === undefined) return { ok: true, value: null };
    const d = decodeDoc(JSON.parse(raw), cloudId);
    return d.ok ? { ok: true, value: d.value } : d;
  };
  return {
    load,
    async create(cloudId, doc) {
      if (data.has(key(cloudId))) return { ok: false, cause: 'CONFLICT' };
      data.set(key(cloudId), JSON.stringify(doc));
      return { ok: true, value: null };
    },
    async save(cloudId, doc, expected: Fence) {
      const cur = await load(cloudId);
      if (!cur.ok) return cur;
      if (!cur.value) return { ok: false, cause: 'CONFLICT' };
      const f = fenceOf(cur.value);
      if (f.generation !== expected.generation || f.seq !== expected.seq || f.phase !== expected.phase || f.step !== expected.step) {
        return { ok: false, cause: 'CONFLICT' };
      }
      data.set(key(cloudId), JSON.stringify(doc));
      return { ok: true, value: null };
    },
    raw: (c) => data.get(key(c)),
    poke: (c, v) => void data.set(key(c), JSON.stringify(v)),
  };
}

export function makeDeps(world: World, over: Partial<Deps> = {}): Deps & { store: ReturnType<typeof memoryStore> } {
  let n = 0;
  const store = memoryStore();
  return {
    now: () => new Date((world.clock += 10)).toISOString(),
    nowMs: () => Date.now(),
    newId: () => `id${++n}`,
    store,
    jiraApp: world.http('jira', 'app'),
    jiraUser: world.http('jira', 'user'),
    confApp: world.http('conf', 'app'),
    confUser: world.http('conf', 'user'),
    twg: world.twg,
    twgQueryKey: 'query-key',
    validatorExtensionAri: () => 'ari:cloud:ecosystem::extension/app/env/static/tracegate-approve',
    deadlineMs: 300,
    seedBudgetMs: 60_000,
    ...over,
  } as Deps & { store: ReturnType<typeof memoryStore> };
}

export const actorFor = (world: World, issue?: { id: string; key: string }, accountId = world.judge): Actor => ({
  accountId,
  cloudId: world.cloudId,
  siteUrl: world.site,
  ...(issue ? { issueId: issue.id, issueKey: issue.key } : {}),
});

export async function loadDocOf(deps: Deps, world: World): Promise<TenantStoreDoc> {
  const r = await deps.store.load(world.cloudId);
  if (!r.ok || !r.value) throw new Error('no doc');
  return r.value;
}

export { vi };

/**
 * Server dependency seam. Everything that touches the outside world (clock, ids, KVS, Jira,
 * Confluence, Teamwork Graph, app identity) is injected, so the server logic runs unchanged against
 * fakes in `tests/server/*`. The Forge-backed implementation lives in `live.ts`.
 *
 * This module has no `@forge/*` imports.
 */
import type { ID, Instant, Read, TenantStoreDoc } from '../shared/contracts';
import type { TwgRequest } from '../integrations/graph';
import type { HttpFn } from '../integrations/http';

/** Fencing tuple: a save only applies when the stored document still has these values. */
export interface Fence {
  generation: number;
  seq: number;
  phase: TenantStoreDoc['scenario']['phase'];
  step: string;
}

export interface Store {
  /** `ok: true, value: null` means no document exists yet. Malformed documents are `BAD_DATA`. */
  load(cloudId: ID): Promise<Read<TenantStoreDoc | null>>;
  /** First write for a tenant. `CONFLICT` when a document already exists. */
  create(cloudId: ID, doc: TenantStoreDoc): Promise<Read<null>>;
  /** Overwrite only if the stored document still matches `expected`. `CONFLICT` otherwise. */
  save(cloudId: ID, doc: TenantStoreDoc, expected: Fence): Promise<Read<null>>;
}

export interface Deps {
  now(): Instant;
  nowMs(): number;
  newId(): ID;
  store: Store;
  jiraApp: HttpFn;
  jiraUser: HttpFn;
  confApp: HttpFn;
  confUser: HttpFn;
  twg: TwgRequest;
  /** Persisted Teamwork Graph query key (`TWG_QUERY_KEY`). Undefined means Teamwork Graph is not configured. */
  twgQueryKey: string | undefined;
  /** `ari:cloud:ecosystem::extension/<appId>/<envId>/static/tracegate-approve`, when known. */
  validatorExtensionAri(): string | undefined;
  /** Per-read deadline used by the evaluation service. */
  deadlineMs: number;
  /** Seed work budget per resolver invocation (Forge UI resolvers stop at 25 s). */
  seedBudgetMs: number;
}

/** Trusted identity of the caller, taken from the Forge invocation context (never from the payload). */
export interface Actor {
  accountId: ID;
  cloudId: ID;
  issueId?: ID;
  issueKey?: string;
  /** Human-readable site base URL (`https://<site>.atlassian.net`) when the platform supplies it. */
  siteUrl?: string;
}

export const fenceOf = (doc: TenantStoreDoc): Fence => ({
  generation: doc.scenario.generation,
  seq: doc.scenario.seq,
  phase: doc.scenario.phase,
  step: doc.scenario.step,
});

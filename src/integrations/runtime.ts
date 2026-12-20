/**
 * Forge-backed implementations of the adapter HTTP interfaces. All calls use platform-managed
 * auth (asUser / asApp); there are no stored credentials. Paths are built from validated ids.
 */
import api, { assumeTrustedRoute } from '@forge/api';
import type { HttpFn } from './http';
import type { TwgRequest } from './graph';

type Principal = 'user' | 'app';

const client = (p: Principal) => (p === 'user' ? api.asUser() : api.asApp());

export const jiraHttp =
  (p: Principal): HttpFn =>
  (path, init) =>
    client(p).requestJira(assumeTrustedRoute(path), init);

export const confluenceHttp =
  (p: Principal): HttpFn =>
  (path, init) =>
    client(p).requestConfluence(assumeTrustedRoute(path), init);

/** Teamwork Graph is user-context only. */
export const twgRequest: TwgRequest = (query, variables) => api.asUser().requestTeamworkGraph(query, variables);

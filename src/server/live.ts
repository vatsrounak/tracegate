/**
 * Forge-backed `Deps`. Every call uses platform-managed auth (asUser / asApp): no stored credentials,
 * so the app keeps working unattended through the judging window.
 */
import { getAppContext } from '@forge/api';
import { confluenceHttp, jiraHttp, twgRequest } from '../integrations/runtime';
import type { Deps } from './deps';
import { kvsStore } from './store';

export const VALIDATOR_MODULE_KEY = 'tracegate-approve';

export function validatorExtensionAri(): string | undefined {
  try {
    const c = getAppContext();
    return `ari:cloud:ecosystem::extension/${c.appAri.appId}/${c.environmentAri.environmentId}/static/${VALIDATOR_MODULE_KEY}`;
  } catch {
    return undefined;
  }
}

export function liveDeps(over: Partial<Pick<Deps, 'deadlineMs' | 'seedBudgetMs'>> = {}): Deps {
  return {
    now: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    newId: () => crypto.randomUUID(),
    store: kvsStore(),
    jiraApp: jiraHttp('app'),
    jiraUser: jiraHttp('user'),
    confApp: confluenceHttp('app'),
    confUser: confluenceHttp('user'),
    twg: twgRequest,
    twgQueryKey: process.env.TWG_QUERY_KEY || undefined,
    validatorExtensionAri,
    deadlineMs: 4000,
    seedBudgetMs: 17000,
    ...over,
  };
}

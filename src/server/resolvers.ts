/**
 * Custom UI resolver entry (`jira:issuePanel` and `jira:adminPage`). Thin wiring: identity is taken from
 * the trusted invocation context, then every call goes to `createRpc`.
 */
import Resolver from '@forge/resolver';
import { actorFromResolverContext } from '../integrations/auth';
import { isNonEmptyString, isObject } from '../integrations/http';
import type { RPC, RpcResult } from '../shared/contracts';
import type { Actor } from './deps';
import { liveDeps } from './live';
import { denied, unavailable } from './result';
import { createRpc } from './rpc';

function actorOf(context: unknown): Actor | undefined {
  const a = actorFromResolverContext(context);
  if (!a.ok) return undefined;
  const siteUrl = isObject(context) && isNonEmptyString(context.siteUrl) ? context.siteUrl : undefined;
  return { ...a.actor, ...(siteUrl ? { siteUrl } : {}) };
}

const resolver = new Resolver();

for (const name of ['getSetup', 'seed', 'resume', 'getPanel', 'runVerification', 'attest', 'reset', 'checkSetup'] as const satisfies readonly (keyof RPC)[]) {
  resolver.define(name, async (req): Promise<RpcResult<unknown>> => {
    const actor = actorOf(req.context);
    if (!actor) return denied();
    try {
      return await createRpc(liveDeps())[name](actor, req.payload);
    } catch {
      // Never leak error text or page data across the bridge.
      return unavailable();
    }
  });
}

export const handler = resolver.getDefinitions();

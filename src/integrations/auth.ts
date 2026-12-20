/**
 * Trusted actor and permission helpers.
 *
 * Identity always comes from the Forge invocation context (resolver `req.context` or the
 * validator payload), never from the request payload sent by the browser or by Rovo.
 */
import type { ID } from '../shared/contracts';
import { isNonEmptyString, isObject } from './http';

export interface TrustedActor {
  accountId: ID;
  cloudId: ID;
  issueId?: ID;
  issueKey?: string;
  moduleKey?: string;
}

export type ActorResult = { ok: true; actor: TrustedActor } | { ok: false; error: 'DENIED' };

/** Decode the resolver context (`req.context`). Missing identity is DENIED. */
export function actorFromResolverContext(context: unknown): ActorResult {
  if (!isObject(context)) return { ok: false, error: 'DENIED' };
  const accountId = context.accountId;
  const cloudId = context.cloudId;
  if (!isNonEmptyString(accountId) || !isNonEmptyString(cloudId)) return { ok: false, error: 'DENIED' };
  const ext = isObject(context.extension) ? context.extension : {};
  const issue = isObject(ext.issue) ? ext.issue : {};
  return {
    ok: true,
    actor: {
      accountId,
      cloudId,
      ...(isNonEmptyString(issue.id) ? { issueId: issue.id } : {}),
      ...(isNonEmptyString(issue.key) ? { issueKey: issue.key } : {}),
      ...(isNonEmptyString(context.moduleKey) ? { moduleKey: context.moduleKey } : {}),
    },
  };
}

export interface ValidatorContext {
  cloudId: ID;
  issueId: ID;
  issueKey: string;
  actorId: ID;
  fromStatusId?: ID;
  toStatusId?: ID;
}

export type ValidatorContextResult = { ok: true; value: ValidatorContext } | { ok: false };

/** Decode the `jira:workflowValidator` payload (keys verified live, docs/platform-checks.md section 4). */
export function decodeValidatorPayload(payload: unknown): ValidatorContextResult {
  if (!isObject(payload)) return { ok: false };
  const issue = isObject(payload.issue) ? payload.issue : {};
  const context = isObject(payload.context) ? payload.context : {};
  const user = isObject(payload.user) ? payload.user : {};
  const transition = isObject(payload.transition) ? payload.transition : {};
  const from = isObject(transition.from) ? transition.from : {};
  const to = isObject(transition.to) ? transition.to : {};
  if (!isNonEmptyString(issue.id) || !isNonEmptyString(issue.key) || !isNonEmptyString(context.cloudId)) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      cloudId: context.cloudId,
      issueId: issue.id,
      issueKey: issue.key,
      actorId: isNonEmptyString(user.accountId) ? user.accountId : '',
      ...(isNonEmptyString(from.id) ? { fromStatusId: from.id } : {}),
      ...(isNonEmptyString(to.id) ? { toStatusId: to.id } : {}),
    },
  };
}

/** Solo-judge rule: the SOP owner is the only identity requirement. */
export function isPageOwner(actorId: ID, pageOwnerId: ID): boolean {
  return isNonEmptyString(actorId) && actorId === pageOwnerId;
}

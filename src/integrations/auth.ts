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

const idText = (v: unknown): string | undefined =>
  isNonEmptyString(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;

/**
 * Decode the `jira:workflowValidator` payload (keys verified live, docs/platform-checks.md section 4).
 * `issue.id` may be a string or a safe integer. `cloudId` comes from `payload.context.cloudId`, then the
 * handler's second argument `ctx.cloudId`, then `fallbackCloudId` (from the app context, supplied by the caller).
 */
export function decodeValidatorPayload(payload: unknown, ctx?: unknown, fallbackCloudId?: string): ValidatorContextResult {
  if (!isObject(payload)) return { ok: false };
  const issue = isObject(payload.issue) ? payload.issue : {};
  const context = isObject(payload.context) ? payload.context : {};
  const user = isObject(payload.user) ? payload.user : {};
  const transition = isObject(payload.transition) ? payload.transition : {};
  const from = isObject(transition.from) ? transition.from : {};
  const to = isObject(transition.to) ? transition.to : {};
  const second = isObject(ctx) ? ctx : {};
  const cloudId = [context.cloudId, second.cloudId, fallbackCloudId].find(isNonEmptyString);
  const issueId = idText(issue.id);
  if (!issueId || !isNonEmptyString(issue.key) || !cloudId) return { ok: false };
  const fromId = idText(from.id);
  const toId = idText(to.id);
  return {
    ok: true,
    value: {
      cloudId,
      issueId,
      issueKey: issue.key,
      actorId: isNonEmptyString(user.accountId) ? user.accountId : '',
      ...(fromId ? { fromStatusId: fromId } : {}),
      ...(toId ? { toStatusId: toId } : {}),
    },
  };
}

/** Solo-judge rule: the SOP owner is the only identity requirement. */
export function isPageOwner(actorId: ID, pageOwnerId: ID): boolean {
  return isNonEmptyString(actorId) && actorId === pageOwnerId;
}

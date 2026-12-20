/** RPC result helpers shared by the resolvers and the scenario service. */
import type { Failure } from '../core/lifecycle';
import type { RpcResult } from '../shared/contracts';

export const ok = <T>(data: T): RpcResult<T> => ({ ok: true, data });

export const denied = (): RpcResult<never> => ({ ok: false, error: 'DENIED', retry: false });
export const invalid = (): RpcResult<never> => ({ ok: false, error: 'INVALID', retry: false });
export const conflict = (): RpcResult<never> => ({ ok: false, error: 'CONFLICT', retry: true });
export const unavailable = (): RpcResult<never> => ({ ok: false, error: 'UNAVAILABLE', retry: true });
/** The requested Jira project key already exists and TraceGate does not own it. */
export const projectKeyInUse = (): RpcResult<never> => ({ ok: false, error: 'INVALID', retry: false, reason: 'PROJECT_KEY_IN_USE' });

export const fromFailure = (f: Failure): RpcResult<never> =>
  f === 'DENIED' ? denied() : f === 'INVALID' ? invalid() : conflict();

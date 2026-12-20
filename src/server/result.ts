/** RPC result helpers shared by the resolvers and the scenario service. */
import type { Failure } from '../core/lifecycle';
import type { RpcResult } from '../shared/contracts';

export const ok = <T>(data: T): RpcResult<T> => ({ ok: true, data });

export const denied = (): RpcResult<never> => ({ ok: false, error: 'DENIED', retry: false });
export const invalid = (): RpcResult<never> => ({ ok: false, error: 'INVALID', retry: false });
export const conflict = (): RpcResult<never> => ({ ok: false, error: 'CONFLICT', retry: true });
export const unavailable = (): RpcResult<never> => ({ ok: false, error: 'UNAVAILABLE', retry: true });

export const fromFailure = (f: Failure): RpcResult<never> =>
  f === 'DENIED' ? denied() : f === 'INVALID' ? invalid() : conflict();

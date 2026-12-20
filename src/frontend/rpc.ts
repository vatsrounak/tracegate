/** Typed wrapper over `@forge/bridge` invoke. Resolvers return `RpcResult<T>`; anything else is UNAVAILABLE. */
import { invoke } from '@forge/bridge';
import type { RPC, RpcResult } from '../shared/contracts';

export async function call<K extends keyof RPC>(name: K, payload: RPC[K][0]): Promise<RpcResult<RPC[K][1]>> {
  try {
    const out: unknown = await invoke(name, payload as Record<string, unknown>);
    if (typeof out === 'object' && out !== null && 'ok' in out) {
      const r = out as RpcResult<RPC[K][1]>;
      if (r.ok === true && 'data' in r) return r;
      if (r.ok === false && typeof r.error === 'string') return r;
    }
    return { ok: false, error: 'UNAVAILABLE', retry: true };
  } catch {
    return { ok: false, error: 'UNAVAILABLE', retry: true };
  }
}

export function newRequestId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const errorText: Record<string, string> = {
  DENIED: 'You do not have permission to do that. Only the SOP owner can record the impact review.',
  CONFLICT: 'The evidence changed while you were looking. The view was reloaded; please review and retry.',
  INVALID: 'That request was not valid. Check the fields and try again.',
  PROJECT_KEY_IN_USE:
    'That Jira project key already exists on this site and TraceGate did not create it. Choose an unused project key (for example TGDEMO2) and press Seed demo again.',
  UNAVAILABLE: 'TraceGate could not reach the server. Try again in a moment.',
};

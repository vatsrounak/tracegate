/**
 * Shared HTTP plumbing for adapters. Adapters depend on the small `HttpFn` interface so tests can
 * inject fakes; the Forge-backed implementations live in `runtime.ts`.
 *
 * Failure mapping is shared: 401/403 -> ACCESS, 404 -> MISSING, 408 -> TIMEOUT, 409 -> CONFLICT, 429/5xx/other
 * non-2xx -> UPSTREAM, unparseable body -> BAD_DATA, deadline -> TIMEOUT. Error messages and
 * response bodies are never propagated, so no private metadata can leak into a verdict.
 */
import type { Read, UnknownCause } from '../shared/contracts';

export interface HttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
}

export type HttpFn = (path: string, init?: HttpInit) => Promise<HttpResponse>;

export const DEFAULT_DEADLINE_MS = 3500;

export class DeadlineError extends Error {
  constructor() {
    super('deadline exceeded');
  }
}

export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function causeForStatus(status: number): UnknownCause | undefined {
  if (status >= 200 && status < 300) return undefined;
  if (status === 401 || status === 403) return 'ACCESS';
  if (status === 404) return 'MISSING';
  if (status === 408) return 'TIMEOUT';
  if (status === 409) return 'CONFLICT';
  return 'UPSTREAM';
}

export function causeForThrown(e: unknown): UnknownCause {
  return e instanceof DeadlineError ? 'TIMEOUT' : 'UPSTREAM';
}

/** Run a request with a deadline and decode its JSON body. Never throws. */
export async function requestJson(
  http: HttpFn,
  path: string,
  init: HttpInit | undefined,
  deadlineMs: number = DEFAULT_DEADLINE_MS,
): Promise<Read<{ status: number; json: unknown }>> {
  try {
    return await withDeadline(
      (async (): Promise<Read<{ status: number; json: unknown }>> => {
        const res = await http(path, init);
        const cause = causeForStatus(res.status);
        if (cause) return { ok: false, cause };
        if (res.status === 204) return { ok: true, value: { status: 204, json: null } };
        const text = await res.text();
        // A 2xx with no body (for example PUT issue property, 201 issueLink) is a success with no JSON.
        if (!text.trim()) return { ok: true, value: { status: res.status, json: null } };
        try {
          return { ok: true, value: { status: res.status, json: JSON.parse(text) as unknown } };
        } catch {
          return { ok: false, cause: 'BAD_DATA' };
        }
      })(),
      deadlineMs,
    );
  } catch (e) {
    return { ok: false, cause: causeForThrown(e) };
  }
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Ids interpolated into REST paths must be plain tokens. */
export function safeId(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : undefined;
}

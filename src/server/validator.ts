/**
 * `jira:workflowValidator` handler for the gated In Review -> Approved transition.
 *
 * Runs the exact same evaluation service as the panel and Rovo (`evaluation.ts` -> `core/evaluate.ts`)
 * with `surface: 'VALIDATOR'` (asApp reads; Teamwork Graph is user-context only, so the SOP link is the
 * controlled Jira remote link, which must equal the ledger's expected page).
 *
 * Fail closed: `{ result: true }` only when the evaluation is PASS with zero findings AND the stored
 * generation / seq / phase are unchanged after evaluating. Any error, timeout or malformed payload
 * blocks with a safe, generic message. Messages always start with "TraceGate" (the negative probe in
 * `scenario.ts` relies on that prefix) and never include page titles or other private metadata.
 */
import { getAppContext } from '@forge/api';
import { decodeValidatorPayload } from '../integrations/auth';
import { causeForThrown, withDeadline } from '../integrations/http';
import type { Evaluation, Reason } from '../shared/contracts';
import type { Deps } from './deps';
import { evaluateIssue } from './evaluation';
import { liveDeps } from './live';

export type ValidatorResult = { result: true } | { result: false; errorMessage: string };

/** Hard ceiling for the whole validation, inside the platform's own limit. */
export const VALIDATOR_DEADLINE_MS = 4500;

const GENERIC = 'TraceGate: unable to verify the approval evidence, so this transition is blocked. Open the TraceGate panel on the change for details.';

const headline: Record<Exclude<Reason, 'PASS'>, string> = {
  UNABLE_TO_VERIFY: 'unable to verify the approval evidence (blocked, fail-closed)',
  BLOCKED_FAILED_VERIFICATION: 'the verification for the active requirement revision failed',
  BLOCKED_MISSING_VERIFICATION: 'no verification run exists for the active requirement revision',
  BLOCKED_STALE_VERIFICATION: 'the verification evidence is for an older requirement revision',
  BLOCKED_MISSING_ATTESTATION: 'no SOP owner impact review has been recorded',
  BLOCKED_STALE_ATTESTATION: 'the SOP impact review is stale for the active revision or SOP version',
};

export function blockMessage(e: Evaluation): string {
  if (e.primary === 'PASS') return GENERIC;
  const parts = [`TraceGate: approval blocked, ${headline[e.primary]}.`];
  for (const f of e.findings) {
    if (f.code !== 'UNABLE_TO_VERIFY' && f.code !== e.primary) parts.push(headline[f.code][0]!.toUpperCase() + headline[f.code].slice(1) + '.');
  }
  parts.push('Open the TraceGate panel on the change for details.');
  return parts.join(' ').slice(0, 480);
}

const block = (errorMessage: string): ValidatorResult => ({ result: false, errorMessage });

/** Observable in `forge logs`. Only the verdict and reason code: no titles, ids or tokens. */
function logged(r: ValidatorResult, primary: string): ValidatorResult {
  console.log('TRACEGATE_VALIDATOR_RESULT', { result: r.result, primary });
  return r;
}

/** Top-level key names only, never values. */
const keysOf = (v: unknown): string[] => (typeof v === 'object' && v !== null ? Object.keys(v).slice(0, 20) : []);

/** Cloud id of the single Jira context this installation runs in, if the platform exposes it. */
function appContextCloudId(): string | undefined {
  try {
    const ids = (getAppContext().installation?.contexts ?? []).map((c) => c.cloudId).filter((c): c is string => !!c);
    return ids.length === 1 ? ids[0] : undefined;
  } catch {
    return undefined;
  }
}

export async function validateWith(deps: Deps, payload: unknown, ctx?: unknown): Promise<ValidatorResult> {
  try {
    const decoded = decodeValidatorPayload(payload, ctx, appContextCloudId());
    if (!decoded.ok) {
      console.log('TRACEGATE_VALIDATOR_BAD_PAYLOAD', { payloadKeys: keysOf(payload), ctxKeys: keysOf(ctx) });
      return logged(block(GENERIC), 'BAD_PAYLOAD');
    }
    const v = decoded.value;

    return await withDeadline(
      (async (): Promise<ValidatorResult> => {
        const r = await evaluateIssue(deps, { cloudId: v.cloudId, issueId: v.issueId, surface: 'VALIDATOR' });
        if (!r.managed) {
          return logged(block('TraceGate: this work item is not the controlled demo change, so approval is blocked (fail-closed).'), 'NOT_MANAGED');
        }
        if (r.evaluation.primary !== 'PASS' || !r.evaluation.allow) return logged(block(blockMessage(r.evaluation)), r.evaluation.primary);

        // The verdict is only good for the exact state it was computed from.
        const again = await deps.store.load(v.cloudId);
        const before = r.doc?.scenario;
        const after = again.ok ? again.value?.scenario : undefined;
        if (
          !before ||
          !after ||
          after.generation !== before.generation ||
          after.seq !== before.seq ||
          after.phase !== 'READY' ||
          after.phase !== before.phase
        ) {
          return logged(block('TraceGate: the evidence changed while approving. Try again.'), 'CHANGED');
        }
        return logged({ result: true }, 'PASS');
      })(),
      VALIDATOR_DEADLINE_MS,
    );
  } catch (e) {
    return logged(block(GENERIC), `ERROR_${causeForThrown(e)}`);
  }
}

export const validate = (payload: unknown, ctx?: unknown): Promise<ValidatorResult> =>
  validateWith(liveDeps({ deadlineMs: 2500 }), payload, ctx);

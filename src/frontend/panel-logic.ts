/**
 * Pure presentation logic for the issue panel (no React, no bridge), so it runs in plain Vitest.
 * The panel is never an authorization token: the server evaluation decides, this only words it.
 */
import type { Finding, PanelModel } from '../shared/contracts';

export type Tone = 'ok' | 'bad' | 'warn' | 'neutral';

export interface Status {
  label: string;
  tone: Tone;
}

export interface Verdict {
  title: string;
  detail: string;
  tone: Tone;
  glyph: string;
}

export const UNREAD_COPY = 'Evidence could not be read, so a match with the active revision is not confirmed.';
export const VERIFIED_COPY = 'Latest run matches the active revision and build.';
export const REVIEWED_COPY = 'Latest review matches the active revision and live SOP version.';

export function findingFor(m: PanelModel, area: Finding['area']): Finding | undefined {
  return m.evaluation.findings.find((f) => f.area === area && f.code !== 'UNABLE_TO_VERIFY');
}

/** True when some evidence could not be read: either the last refresh failed or the evaluation has unknowns. */
export function evidenceUnread(m: PanelModel, loadError: string | null): boolean {
  return loadError !== null || m.evaluation.findings.some((f) => f.code === 'UNABLE_TO_VERIFY');
}

export function verificationStatus(m: PanelModel, loadError: string | null = null): Status {
  const rev = m.requirement?.rev ?? '?';
  switch (findingFor(m, 'verification')?.code) {
    case 'BLOCKED_FAILED_VERIFICATION':
      return { label: `FAILED FOR REV ${rev}`, tone: 'bad' };
    case 'BLOCKED_MISSING_VERIFICATION':
      return { label: `NO RUN FOR REV ${rev}`, tone: 'bad' };
    case 'BLOCKED_STALE_VERIFICATION':
      return { label: `STALE FOR REV ${rev}`, tone: 'bad' };
    default:
      break;
  }
  const t = m.lastTest;
  if (loadError === null && t && t.result === 'PASS' && t.reqRev === m.requirement?.rev && t.buildId === m.requirement?.buildId) {
    return { label: `PASSED FOR REV ${rev}`, tone: 'ok' };
  }
  return { label: 'UNKNOWN', tone: 'neutral' };
}

export function attestationStatus(m: PanelModel, loadError: string | null = null): Status {
  const rev = m.requirement?.rev ?? '?';
  switch (findingFor(m, 'attestation')?.code) {
    case 'BLOCKED_MISSING_ATTESTATION':
      return { label: 'NO REVIEW RECORDED', tone: 'bad' };
    case 'BLOCKED_STALE_ATTESTATION':
      return { label: `STALE FOR REV ${rev}`, tone: 'bad' };
    default:
      break;
  }
  const a = m.lastReview;
  if (loadError === null && a && a.reqRev === m.requirement?.rev && a.pageVersion === m.page?.version) {
    return { label: `CURRENT FOR REV ${rev}`, tone: 'ok' };
  }
  return { label: 'UNKNOWN', tone: 'neutral' };
}

/** Per-area evidence sentence. Never says "matches" when the evidence could not be read. */
export function verificationCopy(m: PanelModel, loadError: string | null): string {
  return findingFor(m, 'verification')?.message ?? (evidenceUnread(m, loadError) ? UNREAD_COPY : VERIFIED_COPY);
}

export function attestationCopy(m: PanelModel, loadError: string | null): string {
  return findingFor(m, 'attestation')?.message ?? (evidenceUnread(m, loadError) ? UNREAD_COPY : REVIEWED_COPY);
}

/**
 * Banner verdict. A failed refresh means the model on screen may be out of date, so a green
 * "READY TO APPROVE" is demoted to UNABLE TO VERIFY. A blocked result stays blocked.
 */
export function verdict(m: PanelModel, loadError: string | null = null): Verdict {
  const e = m.evaluation;
  if (e.allow && loadError !== null) {
    return {
      title: 'UNABLE TO VERIFY',
      detail: 'The latest refresh failed, so the evidence on screen may be out of date. Approval is blocked until it can be read again.',
      tone: 'warn',
      glyph: '!',
    };
  }
  if (e.allow) {
    return {
      title: 'READY TO APPROVE',
      detail: 'Verification and SOP impact review both match the active requirement revision.',
      tone: 'ok',
      glyph: '✓',
    };
  }
  if (e.primary === 'UNABLE_TO_VERIFY') {
    return {
      title: 'UNABLE TO VERIFY',
      detail: 'Approval is blocked until the evidence can be read and confirmed.',
      tone: 'warn',
      glyph: '!',
    };
  }
  return {
    title: 'BLOCKED',
    detail: 'Approval is blocked: the recorded evidence does not match the active requirement revision.',
    tone: 'bad',
    glyph: '✕',
  };
}

/**
 * Immediate in-flight guard for foreground work (refresh, verify, attest, reset). It is a ref-like
 * object rather than React state so a focus event firing in the same tick as a click still sees it.
 * Quiet focus/visibility refreshes are allowed only while no foreground work is in flight, and only
 * the owner of the current slot may release it, so `busy` can never be left stuck.
 */
export interface FlightGuard {
  /** Claim the foreground slot. Returns a token, or null when something else is already in flight. */
  begin(): symbol | null;
  /** Release the slot. Returns true only when `token` still owns it. */
  end(token: symbol): boolean;
  /** True when a quiet background refresh may start. */
  allowsQuiet(): boolean;
}

export function createFlightGuard(): FlightGuard {
  let current: symbol | null = null;
  return {
    begin() {
      if (current !== null) return null;
      current = Symbol('flight');
      return current;
    },
    end(token) {
      if (current !== token) return false;
      current = null;
      return true;
    },
    allowsQuiet() {
      return current === null;
    },
  };
}

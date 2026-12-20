import { describe, expect, it } from 'vitest';
import {
  REVIEWED_COPY,
  UNREAD_COPY,
  VERIFIED_COPY,
  attestationCopy,
  attestationStatus,
  createFlightGuard,
  evidenceUnread,
  verdict,
  verificationCopy,
  verificationStatus,
} from '../../src/frontend/panel-logic';
import type { Evaluation, Finding, PanelModel } from '../../src/shared/contracts';
import { baseline, page, rev4 } from '../core/fixtures';

const NOW = '2026-12-20T10:00:00.000Z';
const READY: Evaluation = { primary: 'PASS', allow: true, findings: [], checkedAt: NOW };

function model(evaluation: Evaluation = READY): PanelModel {
  const l = baseline();
  return {
    phase: 'READY',
    generation: 1,
    ledgerSeq: l.seq,
    linkMode: 'TEAMWORK_GRAPH',
    requirement: rev4,
    page: page(),
    graph: { ok: false, cause: 'SETUP' },
    // Evidence that matches Rev 4 / build DEMO-004 and the live SOP version.
    lastTest: { ...l.runs[0]!, reqRev: rev4.rev, buildId: rev4.buildId, result: 'PASS' },
    lastReview: { ...l.attestations[0]!, reqRev: rev4.rev, pageVersion: 7 },
    evaluation,
    canVerify: true,
    canAttest: true,
    canReset: true,
  };
}

const unable = (area: Finding['area']): Evaluation => ({
  primary: 'UNABLE_TO_VERIFY',
  allow: false,
  checkedAt: NOW,
  findings: [{ code: 'UNABLE_TO_VERIFY', area, cause: 'TIMEOUT', message: 'The linked SOP could not be resolved.' }],
});

describe('P1-02 stale green banner', () => {
  it('shows READY TO APPROVE only when the evaluation allows and the last refresh succeeded', () => {
    expect(verdict(model(), null)).toMatchObject({ title: 'READY TO APPROVE', tone: 'ok' });
    expect(verdict(model())).toMatchObject({ title: 'READY TO APPROVE', tone: 'ok' });
  });

  it('demotes a green banner to UNABLE TO VERIFY (warn) when a refresh failed', () => {
    const v = verdict(model(), 'Could not reach TraceGate.');
    expect(v).toMatchObject({ title: 'UNABLE TO VERIFY', tone: 'warn' });
    expect(v.title).not.toBe('READY TO APPROVE');
  });

  it('does not soften a blocked or unable result', () => {
    const blocked: Evaluation = {
      primary: 'BLOCKED_MISSING_ATTESTATION',
      allow: false,
      checkedAt: NOW,
      findings: [{ code: 'BLOCKED_MISSING_ATTESTATION', area: 'attestation', message: 'No SOP owner impact review has been recorded.' }],
    };
    expect(verdict(model(blocked), 'x').title).toBe('BLOCKED');
    expect(verdict(model(unable('link')), 'x').title).toBe('UNABLE TO VERIFY');
  });

  it('badges stop saying PASSED / CURRENT after a failed refresh', () => {
    expect(verificationStatus(model())).toMatchObject({ label: 'PASSED FOR REV 4', tone: 'ok' });
    expect(attestationStatus(model())).toMatchObject({ label: 'CURRENT FOR REV 4', tone: 'ok' });
    expect(verificationStatus(model(), 'err')).toEqual({ label: 'UNKNOWN', tone: 'neutral' });
    expect(attestationStatus(model(), 'err')).toEqual({ label: 'UNKNOWN', tone: 'neutral' });
  });

  it('per-area evidence copy says "matches" only when the evidence was read', () => {
    expect(verificationCopy(model(), null)).toBe(VERIFIED_COPY);
    expect(attestationCopy(model(), null)).toBe(REVIEWED_COPY);
    for (const copy of [verificationCopy(model(), 'err'), attestationCopy(model(), 'err')]) {
      expect(copy).toBe(UNREAD_COPY);
      expect(copy).not.toMatch(/\bmatches the\b/);
    }
    // Unreadable evidence inside the evaluation (no refresh error) is treated the same way.
    expect(evidenceUnread(model(unable('link')), null)).toBe(true);
    expect(attestationCopy(model(unable('link')), null)).toBe(UNREAD_COPY);
    expect(verificationCopy(model(unable('setup')), null)).toBe(UNREAD_COPY);
  });

  it('a real blocking finding message still wins over the generic copy', () => {
    const e: Evaluation = {
      primary: 'BLOCKED_STALE_VERIFICATION',
      allow: false,
      checkedAt: NOW,
      findings: [{ code: 'BLOCKED_STALE_VERIFICATION', area: 'verification', message: 'Latest verification tested Rev 3.' }],
    };
    expect(verificationCopy(model(e), 'err')).toBe('Latest verification tested Rev 3.');
  });
});

describe('P1-02 in-flight guard (focus refresh vs. foreground actions)', () => {
  it('skips quiet focus refreshes while a foreground action holds the slot', () => {
    const g = createFlightGuard();
    expect(g.allowsQuiet()).toBe(true);
    const verify = g.begin();
    expect(verify).not.toBeNull();
    expect(g.allowsQuiet()).toBe(false); // focus/visibilitychange load(true) must not start
    expect(g.begin()).toBeNull(); // a second foreground action cannot start either
    expect(g.end(verify!)).toBe(true);
    expect(g.allowsQuiet()).toBe(true);
  });

  it('only the owner can release the slot, so busy is never left stuck or freed early', () => {
    const g = createFlightGuard();
    const first = g.begin()!;
    const stray = Symbol('stray');
    expect(g.end(stray)).toBe(false);
    expect(g.allowsQuiet()).toBe(false); // still held by `first`
    expect(g.end(first)).toBe(true);
    expect(g.end(first)).toBe(false); // double release is a no-op
    const second = g.begin();
    expect(second).not.toBeNull();
    expect(g.end(first)).toBe(false); // a late release from an old op cannot free the new one
    expect(g.allowsQuiet()).toBe(false);
  });

  it('simulated panel: a quiet refresh never overwrites a mutation response or sticks busy', async () => {
    // Mirrors the IssuePanel wiring: tickets discard stale responses, the guard gates quiet loads.
    const g = createFlightGuard();
    let ticket = 0;
    let screen = 'initial';
    let busy: string | null = null;
    const deferred = <T>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    };
    const load = async (quiet: boolean, fetchModel: Promise<string>) => {
      let token: symbol | null = null;
      if (quiet) {
        if (!g.allowsQuiet()) return;
      } else {
        token = g.begin();
        if (!token) return;
        busy = 'refresh';
      }
      const n = ++ticket;
      try {
        const m = await fetchModel;
        if (n === ticket) screen = m;
      } finally {
        if (token && g.end(token)) busy = null;
      }
    };
    const run = async (send: Promise<string>) => {
      const token = g.begin();
      if (!token) return;
      busy = 'verify';
      const n = ++ticket;
      try {
        const m = await send;
        if (n === ticket) screen = m;
      } finally {
        if (g.end(token)) busy = null;
      }
    };

    const verify = deferred<string>();
    const pending = run(verify.promise);
    // The user returns to the tab while verification is running: skipped, nothing starts.
    const skipped = deferred<string>();
    await load(true, skipped.promise);
    expect(busy).toBe('verify');
    verify.resolve('verified');
    await pending;
    expect(screen).toBe('verified');
    expect(busy).toBeNull();

    // A foreground refresh followed by a quiet one: the newer ticket wins, busy is still released.
    const fg = deferred<string>();
    const fgRun = load(false, fg.promise);
    expect(busy).toBe('refresh');
    await load(true, Promise.resolve('quiet')); // skipped: foreground refresh owns the slot
    fg.resolve('foreground');
    await fgRun;
    expect(screen).toBe('foreground');
    expect(busy).toBeNull();

    // A quiet refresh already in flight when a mutation starts is discarded and cannot stick busy.
    const slowQuiet = deferred<string>();
    const quiet = load(true, slowQuiet.promise);
    await run(Promise.resolve('mutated'));
    slowQuiet.resolve('stale');
    await quiet;
    expect(screen).toBe('mutated');
    expect(busy).toBeNull();
  });
});

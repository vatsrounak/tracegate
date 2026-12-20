import { describe, expect, it } from 'vitest';
import { evaluate } from '../../src/core/evaluate';
import {
  advanceSeed,
  applyAttestation,
  applyVerification,
  beginReset,
  completeReset,
  completeSeed,
  fingerprint,
  startSeed,
  type Step,
} from '../../src/core/lifecycle';
import { runVerification } from '../../src/core/verify';
import type { AttestCommand, Command, EvalInput, TenantStoreDoc } from '../../src/shared/contracts';
import { NOW, OWNER, baseline, docOf, input, page, rev3, rev4 } from './fixtures';

function must(s: Step): { doc: TenantStoreDoc; replay: boolean } {
  if (!s.ok) throw new Error(`expected ok, got ${s.error}: ${s.reason}`);
  return s;
}

const cmd = (doc: TenantStoreDoc, requestId: string): Command => ({
  requestId,
  generation: doc.ledger!.generation,
  expectedSeq: doc.ledger!.seq,
});

const evalDoc = (doc: TenantStoreDoc, pg = page()): ReturnType<typeof evaluate> =>
  evaluate({
    ...input({ page: { ok: true, value: pg } }),
    state: doc.scenario,
    ledger: { ok: true, value: doc.ledger! },
  } as EvalInput);

const attestCmd = (doc: TenantStoreDoc, requestId: string, over: Partial<AttestCommand> = {}): AttestCommand => ({
  ...cmd(doc, requestId),
  displayedReqRev: 4,
  displayedPageId: 'page-1',
  displayedPageVersion: 8,
  decision: 'NO_CHANGE_NEEDED',
  rationale: 'Reviewed against Rev 4.',
  ...over,
});

const verifyPass = (doc: TenantStoreDoc, id: string) =>
  must(
    applyVerification(doc, cmd(doc, id), {
      outcome: runVerification('DEMO-004'),
      runId: `run-${id}`,
      now: NOW,
    }),
  ).doc;

describe('lifecycle seed (T12)', () => {
  const p = {
    cloudId: 'cloud-1',
    scenarioId: 'scn-1',
    ownerId: OWNER,
    linkMode: 'TEAMWORK_GRAPH' as const,
    requestId: 'req-a',
    spaceId: 'space-1',
    projectKey: 'TG',
  };

  it('starts a SEEDING scenario at generation 1', () => {
    const doc = must(startSeed(null, p)).doc;
    expect(doc.scenario).toMatchObject({ phase: 'SEEDING', generation: 1, seq: 0 });
    expect(doc.ledger).toBeNull();
  });

  it('duplicate click with the same requestId replays', () => {
    const doc = must(startSeed(null, p)).doc;
    const again = must(startSeed(doc, p));
    expect(again.replay).toBe(true);
    expect(again.doc).toBe(doc);
  });

  it('duplicate click with a new requestId for the same target resumes the one scenario', () => {
    const doc = must(startSeed(null, p)).doc;
    const again = must(startSeed(doc, { ...p, requestId: 'req-b' }));
    expect(again.replay).toBe(true);
    expect(again.doc.scenario.scenarioId).toBe('scn-1');
  });

  it('same requestId with a different payload is rejected', () => {
    const doc = must(startSeed(null, p)).doc;
    const r = startSeed(doc, { ...p, spaceId: 'space-2' });
    expect(r).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('a different target while a scenario exists is rejected', () => {
    const doc = must(startSeed(null, p)).doc;
    expect(startSeed(doc, { ...p, requestId: 'req-c', spaceId: 'space-2' })).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('rejects missing inputs', () => {
    expect(startSeed(null, { ...p, spaceId: '' })).toMatchObject({ ok: false, error: 'INVALID' });
  });

  it('advances and completes seeding', () => {
    let doc = must(startSeed(null, p)).doc;
    doc = must(advanceSeed(doc, 'issues', { changeId: 'chg-1' })).doc;
    expect(doc.scenario.resources).toMatchObject({ spaceId: 'space-1', changeId: 'chg-1' });
    const done = must(completeSeed(doc, baseline(), { baselineReviewedVersion: 6 })).doc;
    expect(done.scenario).toMatchObject({ phase: 'READY', seq: 2 });
    expect(completeSeed(done, baseline())).toMatchObject({ ok: false, error: 'CONFLICT' });
  });
});

describe('lifecycle verification', () => {
  it('records a bound Rev 4 PASS and leaves only the attestation blocker (T11)', () => {
    const start = docOf();
    const doc = verifyPass(start, 'r1');
    const run = doc.ledger!.runs.at(-1)!;
    expect(run).toMatchObject({ reqRev: 4, buildId: 'DEMO-004', testIssueId: 'test-1', result: 'PASS', source: 'DEMO_RUNNER', seq: 3, generation: 1 });
    expect(doc.ledger!.seq).toBe(3);
    expect(doc.scenario.seq).toBe(3);
    expect(evalDoc(doc).findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_ATTESTATION']);
  });

  it('does not mutate the input document', () => {
    const start = docOf();
    const snap = JSON.stringify(start);
    verifyPass(start, 'r1');
    expect(JSON.stringify(start)).toBe(snap);
  });

  it('a FAIL run is recorded and blocks (T05)', () => {
    const doc0 = docOf();
    const doc = must(
      applyVerification(doc0, cmd(doc0, 'r1'), { outcome: runVerification('DEMO-004', 'OMIT'), runId: 'run-1', now: NOW }),
    ).doc;
    expect(evalDoc(doc).primary).toBe('BLOCKED_FAILED_VERIFICATION');
  });

  it('retry with the same requestId replays without a second run (T12)', () => {
    const doc0 = docOf();
    const c = cmd(doc0, 'r1');
    const first = must(applyVerification(doc0, c, { outcome: runVerification('DEMO-004'), runId: 'run-1', now: NOW }));
    const retry = must(applyVerification(first.doc, c, { outcome: runVerification('DEMO-004'), runId: 'run-2', now: NOW }));
    expect(retry.replay).toBe(true);
    expect(retry.doc.ledger!.runs.length).toBe(first.doc.ledger!.runs.length);
  });

  it('same requestId with a different payload is a CONFLICT (T12)', () => {
    const doc = verifyPass(docOf(), 'r1');
    const reuse = applyVerification(doc, { requestId: 'r1', generation: 1, expectedSeq: 99 }, { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW });
    expect(reuse).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('stale expectedSeq or generation is a CONFLICT (T13)', () => {
    const doc = verifyPass(docOf(), 'r1');
    const stale = applyVerification(doc, { requestId: 'r2', generation: 1, expectedSeq: 2 }, { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW });
    expect(stale).toMatchObject({ ok: false, error: 'CONFLICT' });
    const wrongGen = applyVerification(doc, { requestId: 'r3', generation: 2, expectedSeq: 3 }, { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW });
    expect(wrongGen).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('rejects commands while not READY and blank requestIds', () => {
    const resetting = { ...docOf(), scenario: { ...docOf().scenario, phase: 'RESETTING' as const } };
    expect(applyVerification(resetting, cmd(docOf(), 'r1'), { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW })).toMatchObject({ ok: false, error: 'CONFLICT' });
    expect(applyVerification(docOf(), { ...cmd(docOf(), ''), requestId: '' }, { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW })).toMatchObject({ ok: false, error: 'INVALID' });
  });

  it('caps stored samples at 256 characters', () => {
    const doc0 = docOf();
    const doc = must(
      applyVerification(doc0, cmd(doc0, 'r1'), { outcome: { result: 'PASS', expected: 'e'.repeat(900), observed: 'o'.repeat(900) }, runId: 'x', now: NOW }),
    ).doc;
    const run = doc.ledger!.runs.at(-1)!;
    expect(run.expected.length).toBe(256);
    expect(run.observed.length).toBe(256);
  });
});

describe('lifecycle attestation', () => {
  const ready = () => verifyPass(docOf(), 'r1');
  const p8 = page({ version: 8 });
  const ctx = { actorId: OWNER, page: p8, attestationId: 'att-1', now: NOW };

  it('T03: owner NO_CHANGE_NEEDED with rationale reaches PASS', () => {
    const doc = ready();
    const done = must(applyAttestation(doc, attestCmd(doc, 'a1'), ctx)).doc;
    expect(done.ledger!.attestations.at(-1)).toMatchObject({ reqRev: 4, pageVersion: 8, reviewerId: OWNER, source: 'OWNER' });
    expect(evalDoc(done, p8)).toMatchObject({ primary: 'PASS', allow: true });
  });

  it('T04: UPDATED requires a version newer than the reviewed baseline', () => {
    const doc = ready();
    const done = must(applyAttestation(doc, attestCmd(doc, 'a1', { decision: 'UPDATED' }), ctx)).doc;
    expect(evalDoc(done, p8).allow).toBe(true);
    // Baseline is v6; a page still at v6 cannot claim an update.
    const sameVersion = { ...ctx, page: page({ version: 6 }) };
    const r = applyAttestation(doc, attestCmd(doc, 'a2', { decision: 'UPDATED', displayedPageVersion: 6 }), sameVersion);
    expect(r).toMatchObject({ ok: false, error: 'INVALID' });
  });

  it('T04: non-owner is DENIED, blank rationale is INVALID', () => {
    const doc = ready();
    expect(applyAttestation(doc, attestCmd(doc, 'a1'), { ...ctx, actorId: 'someone-else' })).toMatchObject({ ok: false, error: 'DENIED' });
    expect(applyAttestation(doc, attestCmd(doc, 'a2', { rationale: '   ' }), ctx)).toMatchObject({ ok: false, error: 'INVALID' });
    expect(applyAttestation(doc, attestCmd(doc, 'a3', { rationale: 'x'.repeat(1001) }), ctx)).toMatchObject({ ok: false, error: 'INVALID' });
    expect(applyAttestation(doc, attestCmd(doc, 'a4', { decision: 'MAYBE' as never }), ctx)).toMatchObject({ ok: false, error: 'INVALID' });
  });

  it('solo judge: the same account that verified can attest (no separation of duties)', () => {
    // Nothing about the verifier is recorded or compared; the owner is the only identity check.
    const doc = ready();
    expect(applyAttestation(doc, attestCmd(doc, 'a1'), { ...ctx, actorId: OWNER }).ok).toBe(true);
  });

  it('T07: the SOP changed since the view loaded is a CONFLICT', () => {
    const doc = ready();
    const r = applyAttestation(doc, attestCmd(doc, 'a1'), { ...ctx, page: page({ version: 9 }) });
    expect(r).toMatchObject({ ok: false, error: 'CONFLICT' });
    const wrongRev = applyAttestation(doc, attestCmd(doc, 'a2', { displayedReqRev: 3 }), ctx);
    expect(wrongRev).toMatchObject({ ok: false, error: 'CONFLICT' });
    const wrongPage = applyAttestation(doc, attestCmd(doc, 'a3', { displayedPageId: 'other' }), ctx);
    expect(wrongPage).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('T12: retried attestation replays; changed payload is a CONFLICT', () => {
    const doc = ready();
    const c = attestCmd(doc, 'a1');
    const first = must(applyAttestation(doc, c, ctx));
    const retry = must(applyAttestation(first.doc, c, ctx));
    expect(retry.replay).toBe(true);
    expect(retry.doc.ledger!.attestations.length).toBe(first.doc.ledger!.attestations.length);
    expect(applyAttestation(first.doc, { ...c, rationale: 'different' }, ctx)).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('T13: stale browser command after another write returns CONFLICT', () => {
    const doc = ready();
    const stale = attestCmd(doc, 'a1');
    const moved = verifyPass(doc, 'r2');
    expect(applyAttestation(moved, stale, ctx)).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('trims rationale on store', () => {
    const doc = ready();
    const done = must(applyAttestation(doc, attestCmd(doc, 'a1', { rationale: '  ok  ' }), ctx)).doc;
    expect(done.ledger!.attestations.at(-1)!.rationale).toBe('ok');
  });
});

describe('lifecycle instant reset (T13)', () => {
  const resetParams = { newPageVersion: 9, rev3, runId: 'run-reset', attestationId: 'att-reset', now: NOW };

  const passed = () => {
    const doc = verifyPass(docOf(), 'r1');
    return must(applyAttestation(doc, attestCmd(doc, 'a1'), { actorId: OWNER, page: page({ version: 8 }), attestationId: 'att-1', now: NOW })).doc;
  };

  it('increments generation, restores baseline evidence at v(N-1), and blocks again', () => {
    const doc = passed();
    expect(evalDoc(doc, page({ version: 8 })).allow).toBe(true);
    const c = cmd(doc, 'reset-1');
    const resetting = must(beginReset(doc, c)).doc;
    expect(resetting.scenario.phase).toBe('RESETTING');
    // While resetting, other commands are fenced out.
    expect(applyVerification(resetting, cmd(doc, 'late'), { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW })).toMatchObject({ ok: false, error: 'CONFLICT' });
    const done = must(completeReset(resetting, c, resetParams)).doc;
    expect(done.scenario).toMatchObject({ phase: 'READY', generation: 2 });
    expect(done.scenario.resources.baselineReviewedVersion).toBe(8);
    expect(done.ledger).toMatchObject({ generation: 2, seq: 2 });
    expect(done.ledger!.attestations).toHaveLength(1);
    expect(done.ledger!.attestations[0]).toMatchObject({ reqRev: 3, pageVersion: 8, source: 'FIXTURE_BASELINE', generation: 2 });
    expect(done.ledger!.runs[0]).toMatchObject({ reqRev: 3, buildId: 'DEMO-003', result: 'PASS', generation: 2 });
    const e = evalDoc(done, page({ version: 9 }));
    expect(e.allow).toBe(false);
    expect(e.findings.map((f) => f.code)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
  });

  it('earlier generation evidence can never pass after reset', () => {
    const doc = passed();
    const c = cmd(doc, 'reset-1');
    const done = must(completeReset(must(beginReset(doc, c)).doc, c, resetParams)).doc;
    // Splice the old PASS evidence back in: generation fencing must ignore it.
    const old = doc.ledger!;
    const spliced = { ...done, ledger: { ...done.ledger!, runs: [...done.ledger!.runs, ...old.runs], attestations: [...done.ledger!.attestations, ...old.attestations], seq: 10 } };
    expect(evalDoc(spliced, page({ version: 9 })).allow).toBe(false);
  });

  it('a stale browser command from before the reset returns CONFLICT', () => {
    const doc = passed();
    const stale = cmd(doc, 'late-verify');
    const c = cmd(doc, 'reset-1');
    const done = must(completeReset(must(beginReset(doc, c)).doc, c, resetParams)).doc;
    expect(applyVerification(done, stale, { outcome: runVerification('DEMO-004'), runId: 'x', now: NOW })).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('concurrent reset from a stale view is rejected', () => {
    const doc = passed();
    const stale = cmd(doc, 'reset-stale');
    const moved = verifyPass(doc, 'r9');
    expect(beginReset(moved, stale)).toMatchObject({ ok: false, error: 'CONFLICT' });
  });

  it('retried reset with the same requestId replays after completion', () => {
    const doc = passed();
    const c = cmd(doc, 'reset-1');
    const done = must(completeReset(must(beginReset(doc, c)).doc, c, resetParams)).doc;
    const retryBegin = must(beginReset(done, c));
    expect(retryBegin.replay).toBe(true);
    const retryComplete = must(completeReset(done, c, resetParams));
    expect(retryComplete.replay).toBe(true);
    expect(retryComplete.doc.scenario.generation).toBe(2);
  });

  it('rejects completing a reset that was not started, and invalid versions', () => {
    const doc = passed();
    expect(completeReset(doc, cmd(doc, 'x'), resetParams)).toMatchObject({ ok: false, error: 'CONFLICT' });
    const started = must(beginReset(doc, cmd(doc, 'x'))).doc;
    expect(completeReset(started, cmd(doc, 'x'), { ...resetParams, newPageVersion: 1 })).toMatchObject({ ok: false, error: 'INVALID' });
  });

  it('two sequential resets keep incrementing generation', () => {
    let doc = passed();
    for (const id of ['reset-1', 'reset-2']) {
      const c = cmd(doc, id);
      doc = must(completeReset(must(beginReset(doc, c)).doc, c, { ...resetParams, newPageVersion: doc.scenario.generation + 8 })).doc;
    }
    expect(doc.scenario.generation).toBe(3);
  });
});

describe('fingerprint', () => {
  it('is stable across key order and sensitive to values', () => {
    expect(fingerprint('k', { a: 1, b: 2 })).toBe(fingerprint('k', { b: 2, a: 1 }));
    expect(fingerprint('k', { a: 1 })).not.toBe(fingerprint('k', { a: 2 }));
    expect(fingerprint('k', { a: 1 })).not.toBe(fingerprint('j', { a: 1 }));
  });
});

describe('receipts', () => {
  it('are capped at 64 per generation', () => {
    let doc = docOf();
    for (let i = 0; i < 70; i++) doc = verifyPass(doc, `r${i}`);
    expect(doc.ledger!.receipts).toHaveLength(64);
    expect(doc.ledger!.runs.length).toBeLessThanOrEqual(40);
    expect(rev4.rev).toBe(4);
  });
});

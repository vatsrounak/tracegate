import { describe, expect, it } from 'vitest';
import { decodeLedger, decodeRevision } from '../../src/core/decode';
import { evaluate } from '../../src/core/evaluate';
import type { ImpactAttestation, Ledger, VerificationRun } from '../../src/shared/contracts';
import { OWNER, baseline, input, rev4 } from './fixtures';

const run = (over: Partial<VerificationRun>): VerificationRun => ({
  id: `run-${over.seq ?? 3}`,
  generation: 1,
  seq: 3,
  requirementIssueId: 'req-1',
  reqRev: 4,
  testIssueId: 'test-1',
  buildId: 'DEMO-004',
  result: 'PASS',
  expected: 'e',
  observed: 'o',
  at: '2026-12-20T10:01:00.000Z',
  source: 'DEMO_RUNNER',
  ...over,
});
const att = (over: Partial<ImpactAttestation>): ImpactAttestation => ({
  id: `att-${over.seq ?? 4}`,
  generation: 1,
  seq: 4,
  requirementIssueId: 'req-1',
  reqRev: 4,
  pageId: 'page-1',
  pageVersion: 7,
  reviewerId: OWNER,
  decision: 'NO_CHANGE_NEEDED',
  rationale: 'ok',
  at: '2026-12-20T10:02:00.000Z',
  source: 'OWNER',
  ...over,
});

const withEvidence = (runs: VerificationRun[], atts: ImpactAttestation[]): Ledger => {
  const b = baseline();
  return { ...b, seq: 4, runs: [...b.runs, ...runs], attestations: [...b.attestations, ...atts] };
};
const evalLedger = (ledger: Ledger) => evaluate(input({ ledger: { ok: true, value: ledger } }));

describe('P0-04 requirement baseline text', () => {
  it('decodeRevision requires non-empty text', () => {
    expect(decodeRevision(rev4)).toBe(true);
    expect(decodeRevision({ ...rev4, text: '' })).toBe(false);
    expect(decodeRevision({ ...rev4, text: '   ' })).toBe(false);
    expect(decodeRevision({ ...rev4, text: undefined })).toBe(false);
  });

  it('an empty baseline text from Jira fails closed', () => {
    const e = evaluate(input({ jiraBaseline: { ok: true, value: { ...rev4, text: '' } } }));
    expect(e.allow).toBe(false);
    expect(e.primary).toBe('UNABLE_TO_VERIFY');
    expect(e.findings.some((f) => f.cause === 'BAD_DATA')).toBe(true);
  });

  it('an empty text on the ledger revision fails closed', () => {
    const b = baseline();
    const bad: Ledger = { ...b, active: { ...b.active, text: '' } };
    expect(decodeLedger(bad)).toBe(false);
    expect(evalLedger(bad)).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
  });
});

describe('P0-04 duplicate evidence sequence numbers', () => {
  it('a unique, well-ordered ledger still decodes and passes', () => {
    const ok = withEvidence([run({ seq: 3 })], [att({ seq: 4 })]);
    expect(decodeLedger(ok)).toBe(true);
    expect(evalLedger(ok)).toMatchObject({ allow: true, primary: 'PASS' });
  });

  it('duplicate run seq is rejected instead of trusting array order', () => {
    const dup = withEvidence([run({ seq: 3, id: 'run-a', result: 'FAIL' }), run({ seq: 3, id: 'run-b', result: 'PASS' })], [att({ seq: 4 })]);
    expect(decodeLedger(dup)).toBe(false);
    expect(evalLedger(dup)).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
    // Reversing the array must not change the outcome either.
    const rev = { ...dup, runs: [...dup.runs].reverse() };
    expect(evalLedger(rev)).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
  });

  it('duplicate attestation seq is rejected', () => {
    const dup = withEvidence(
      [run({ seq: 3 })],
      [att({ seq: 4, id: 'att-a', pageVersion: 6 }), att({ seq: 4, id: 'att-b', pageVersion: 7 })],
    );
    expect(decodeLedger(dup)).toBe(false);
    expect(evalLedger(dup)).toMatchObject({ allow: false, primary: 'UNABLE_TO_VERIFY' });
  });
});

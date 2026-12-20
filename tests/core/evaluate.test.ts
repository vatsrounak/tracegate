import { describe, expect, it } from 'vitest';
import { evaluate } from '../../src/core/evaluate';
import type { ImpactAttestation, Ledger, VerificationRun } from '../../src/shared/contracts';
import { OWNER, baseline, input, page, rev4 } from './fixtures';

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
  rationale: 'Reviewed against Rev 4; no change needed.',
  at: '2026-12-20T10:02:00.000Z',
  source: 'OWNER',
  ...over,
});

const withEvidence = (runs: VerificationRun[], atts: ImpactAttestation[]): Ledger => {
  const b = baseline();
  const seq = Math.max(2, ...runs.map((r) => r.seq), ...atts.map((a) => a.seq));
  return { ...b, seq, runs: [...b.runs, ...runs], attestations: [...b.attestations, ...atts] };
};

const codes = (e: ReturnType<typeof evaluate>) => e.findings.map((f) => f.code);

describe('evaluate', () => {
  it('T01: Rev 3 PASS + Rev 3/v6 review vs active Rev 4/v7 blocks on both', () => {
    const e = evaluate(input());
    expect(e.allow).toBe(false);
    expect(codes(e)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
    expect(e.primary).toBe('BLOCKED_STALE_VERIFICATION');
  });

  it('T02: live title edit v7 -> v8 still blocks and does not produce evidence', () => {
    const e = evaluate(input({ page: { ok: true, value: page({ version: 8, title: 'SOP-042 (renamed)' }) } }));
    expect(e.allow).toBe(false);
    expect(codes(e)).toEqual(['BLOCKED_STALE_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
  });

  it('T03: Rev 4 PASS + owner NO_CHANGE_NEEDED at Rev 4/v8 passes', () => {
    const ledger = withEvidence([run({ seq: 3 })], [att({ seq: 4, pageVersion: 8 })]);
    const e = evaluate(input({ ledger: { ok: true, value: ledger }, page: { ok: true, value: page({ version: 8 }) } }));
    expect(e).toMatchObject({ primary: 'PASS', allow: true, findings: [] });
  });

  it('T04: UPDATED attestation by the owner passes; a different reviewer is stale', () => {
    const good = withEvidence([run({ seq: 3 })], [att({ seq: 4, pageVersion: 8, decision: 'UPDATED' })]);
    const p8 = { ok: true, value: page({ version: 8 }) } as const;
    expect(evaluate(input({ ledger: { ok: true, value: good }, page: p8 })).allow).toBe(true);
    const other = withEvidence([run({ seq: 3 })], [att({ seq: 4, pageVersion: 8, reviewerId: 'someone-else' })]);
    const e = evaluate(input({ ledger: { ok: true, value: other }, page: p8 }));
    expect(e.primary).toBe('BLOCKED_STALE_ATTESTATION');
  });

  it('T05: Rev 4 FAIL wins over earlier PASS until a newer Rev 4 PASS', () => {
    const failing = withEvidence([run({ seq: 3 }), run({ seq: 4, result: 'FAIL' })], []);
    expect(evaluate(input({ ledger: { ok: true, value: failing } })).primary).toBe('BLOCKED_FAILED_VERIFICATION');
    const fixed = withEvidence([run({ seq: 3 }), run({ seq: 4, result: 'FAIL' }), run({ seq: 5 })], []);
    expect(codes(evaluate(input({ ledger: { ok: true, value: fixed } })))).not.toContain('BLOCKED_FAILED_VERIFICATION');
    const earlierFail = withEvidence([run({ seq: 3, result: 'FAIL' }), run({ seq: 4 })], []);
    expect(codes(evaluate(input({ ledger: { ok: true, value: earlierFail } })))).not.toContain('BLOCKED_FAILED_VERIFICATION');
  });

  it('T06: wrong build or revision is STALE; zero runs for the test is MISSING', () => {
    const wrongBuild = withEvidence([run({ seq: 3, buildId: 'DEMO-004-rc2' })], []);
    expect(codes(evaluate(input({ ledger: { ok: true, value: wrongBuild } })))).toContain('BLOCKED_STALE_VERIFICATION');
    const none: Ledger = { ...baseline(), runs: [] };
    expect(codes(evaluate(input({ ledger: { ok: true, value: none } })))).toContain('BLOCKED_MISSING_VERIFICATION');
    // A run for a different test issue does not count.
    const otherTest: Ledger = { ...baseline(), runs: [run({ seq: 1, testIssueId: 'test-other' })] };
    expect(codes(evaluate(input({ ledger: { ok: true, value: otherTest } })))).toContain('BLOCKED_MISSING_VERIFICATION');
  });

  it('T07: valid Rev 4/v8 attestation goes stale when the SOP is edited to v9', () => {
    const ledger = withEvidence([run({ seq: 3 })], [att({ seq: 4, pageVersion: 8 })]);
    const e = evaluate(input({ ledger: { ok: true, value: ledger }, page: { ok: true, value: page({ version: 9 }) } }));
    expect(e.allow).toBe(false);
    expect(e.primary).toBe('BLOCKED_STALE_ATTESTATION');
  });

  it('T07b: evidence from an earlier generation does not count', () => {
    const b = baseline();
    const ledger: Ledger = {
      ...b,
      seq: 5,
      runs: [...b.runs, run({ seq: 3, generation: 2 })],
      attestations: [...b.attestations, att({ seq: 4, generation: 2, pageVersion: 7 })],
    };
    expect(codes(evaluate(input({ ledger: { ok: true, value: ledger } })))).toEqual([
      'BLOCKED_STALE_VERIFICATION',
      'BLOCKED_STALE_ATTESTATION',
    ]);
  });

  it('T08: link missing, wrong page, or truncated resolves to UNABLE_TO_VERIFY', () => {
    const missing = evaluate(input({ link: { ok: false, cause: 'EMPTY' } }));
    expect(missing).toMatchObject({ primary: 'UNABLE_TO_VERIFY', allow: false });
    expect(missing.findings.find((f) => f.area === 'link')?.cause).toBe('EMPTY');
    const ambiguous = evaluate(input({ link: { ok: false, cause: 'AMBIGUOUS' } }));
    expect(ambiguous.primary).toBe('UNABLE_TO_VERIFY');
    const partial = evaluate(input({ link: { ok: false, cause: 'PARTIAL' } }));
    expect(partial.primary).toBe('UNABLE_TO_VERIFY');
    const wrongPage = evaluate(
      input({
        link: { ok: true, value: { cloudId: 'cloud-1', issueId: 'chg-1', pageId: 'page-x', sourceId: 'rl', host: 'example.atlassian.net', mode: 'TEAMWORK_GRAPH' } },
      }),
    );
    expect(wrongPage.findings.find((f) => f.area === 'link')?.cause).toBe('CONFLICT');
    const wrongIssue = evaluate(
      input({
        link: { ok: true, value: { cloudId: 'cloud-1', issueId: 'chg-2', pageId: 'page-1', sourceId: 'rl', host: 'example.atlassian.net', mode: 'TEAMWORK_GRAPH' } },
      }),
    );
    expect(wrongIssue.primary).toBe('UNABLE_TO_VERIFY');
  });

  it('T08b: hybrid mode. Panel needs Teamwork Graph; validator accepts the Jira remote link', () => {
    const viaJira = {
      ok: true,
      value: { cloudId: 'cloud-1', issueId: 'chg-1', pageId: 'page-1', sourceId: 'rl-1', host: 'example.atlassian.net', mode: 'JIRA_REMOTE_LINK_FALLBACK' },
    } as const;
    const panel = evaluate(input({ surface: 'PANEL', link: viaJira }));
    expect(panel.primary).toBe('UNABLE_TO_VERIFY');
    const rovo = evaluate(input({ surface: 'ROVO', link: viaJira }));
    expect(rovo.primary).toBe('UNABLE_TO_VERIFY');
    const validator = evaluate(input({ surface: 'VALIDATOR', link: viaJira }));
    expect(codes(validator)).not.toContain('UNABLE_TO_VERIFY');
    // Explicit fallback configuration allows the remote link on every surface.
    const fallback = evaluate(
      input({ surface: 'PANEL', link: viaJira, state: { ...input().state, linkMode: 'JIRA_REMOTE_LINK_FALLBACK' } }),
    );
    expect(codes(fallback)).not.toContain('UNABLE_TO_VERIFY');
  });

  it('T08c: validator fails closed when the remote link page differs from the ledger page', () => {
    const e = evaluate(
      input({
        surface: 'VALIDATOR',
        link: { ok: true, value: { cloudId: 'cloud-1', issueId: 'chg-1', pageId: 'page-9', sourceId: 'rl', host: 'example.atlassian.net', mode: 'JIRA_REMOTE_LINK_FALLBACK' } },
      }),
    );
    expect(e).toMatchObject({ primary: 'UNABLE_TO_VERIFY', allow: false });
  });

  it.each(['ACCESS', 'MISSING', 'UPSTREAM', 'TIMEOUT'] as const)('T09: Confluence %s fails closed', (cause) => {
    const e = evaluate(input({ page: { ok: false, cause } }));
    expect(e).toMatchObject({ primary: 'UNABLE_TO_VERIFY', allow: false });
    expect(JSON.stringify(e)).not.toContain('SOP-042');
  });

  it('T09b: Confluence page from the wrong space or page fails closed', () => {
    expect(evaluate(input({ page: { ok: true, value: page({ spaceId: 'space-x' }) } })).primary).toBe('UNABLE_TO_VERIFY');
    expect(evaluate(input({ page: { ok: true, value: page({ pageId: 'page-x' }) } })).primary).toBe('UNABLE_TO_VERIFY');
  });

  it('T10: malformed values fail closed', () => {
    const bad = (v: Partial<ReturnType<typeof page>>) => evaluate(input({ page: { ok: true, value: page(v) } }));
    expect(bad({ version: 0 }).primary).toBe('UNABLE_TO_VERIFY');
    expect(bad({ version: 1.5 }).primary).toBe('UNABLE_TO_VERIFY');
    expect(bad({ editedAt: 'yesterday' }).primary).toBe('UNABLE_TO_VERIFY');
    expect(bad({ ownerId: '' }).primary).toBe('UNABLE_TO_VERIFY');
    expect(bad({ title: '  ' }).primary).toBe('UNABLE_TO_VERIFY');

    const badLedger = (l: unknown) => evaluate(input({ ledger: { ok: true, value: l as Ledger } }));
    const b = baseline();
    expect(badLedger({ ...b, active: { ...b.active, rev: -1 } }).primary).toBe('UNABLE_TO_VERIFY');
    expect(badLedger({ ...b, active: { ...b.active, buildId: '' } }).primary).toBe('UNABLE_TO_VERIFY');
    expect(badLedger({ ...b, attestations: [{ ...b.attestations[0], decision: 'MAYBE' }] }).primary).toBe('UNABLE_TO_VERIFY');
    expect(badLedger({ ...b, runs: [{ ...b.runs[0], at: 'nope' }] }).primary).toBe('UNABLE_TO_VERIFY');
    expect(badLedger(null).primary).toBe('UNABLE_TO_VERIFY');

    expect(evaluate(input({ jiraBaseline: { ok: false, cause: 'MISSING' } })).primary).toBe('UNABLE_TO_VERIFY');
    expect(evaluate(input({ jiraBaseline: { ok: true, value: { ...rev4, rev: 5 } } })).primary).toBe('UNABLE_TO_VERIFY');
    expect(evaluate(input({ jiraBaseline: { ok: true, value: { ...rev4, buildId: '' } } })).primary).toBe('UNABLE_TO_VERIFY');
    expect(evaluate(input({ now: 'garbage' })).primary).toBe('UNABLE_TO_VERIFY');
  });

  it('T10b: scenario not READY or ledger unreadable fails closed and never allows', () => {
    for (const phase of ['EMPTY', 'SEEDING', 'RESETTING', 'RECOVERY'] as const) {
      expect(evaluate(input({ state: { ...input().state, phase } })).allow).toBe(false);
    }
    expect(evaluate(input({ ledger: { ok: false, cause: 'UPSTREAM' } })).allow).toBe(false);
    const mismatch = evaluate(input({ state: { ...input().state, generation: 2 } }));
    expect(mismatch.primary).toBe('UNABLE_TO_VERIFY');
  });

  it('T11: unknown plus known findings are all returned in deterministic priority order', () => {
    const ledger: Ledger = { ...baseline(), runs: [] };
    const e = evaluate(input({ ledger: { ok: true, value: ledger }, link: { ok: false, cause: 'TIMEOUT' } }));
    expect(codes(e)).toEqual(['UNABLE_TO_VERIFY', 'BLOCKED_MISSING_VERIFICATION', 'BLOCKED_STALE_ATTESTATION']);
    expect(e.primary).toBe('UNABLE_TO_VERIFY');
    // Rev 4 PASS but no attestation at all.
    const noAtt: Ledger = { ...withEvidence([run({ seq: 3 })], []), attestations: [] };
    const e2 = evaluate(input({ ledger: { ok: true, value: noAtt } }));
    expect(codes(e2)).toEqual(['BLOCKED_MISSING_ATTESTATION']);
    expect(e2.primary).toBe('BLOCKED_MISSING_ATTESTATION');
  });

  it('T11b: full priority order across all blockers', () => {
    const failed = withEvidence([run({ seq: 3, result: 'FAIL' })], []);
    const e = evaluate(input({ ledger: { ok: true, value: { ...failed, attestations: [] } } }));
    expect(e.primary).toBe('BLOCKED_FAILED_VERIFICATION');
    expect(codes(e)).toEqual(['BLOCKED_FAILED_VERIFICATION', 'BLOCKED_MISSING_ATTESTATION']);
  });

  it('solo judge: the same account may verify, review and approve (no separation of duties)', () => {
    // Verifier, reviewer and page owner are all OWNER. Nothing in the ledger records a verifier.
    const ledger = withEvidence([run({ seq: 3 })], [att({ seq: 4, pageVersion: 7, reviewerId: OWNER })]);
    expect(evaluate(input({ ledger: { ok: true, value: ledger } })).allow).toBe(true);
  });

  it('is deterministic and does not mutate its input', () => {
    const i = input();
    const snapshot = JSON.stringify(i);
    expect(evaluate(i)).toEqual(evaluate(i));
    expect(JSON.stringify(i)).toBe(snapshot);
  });
});

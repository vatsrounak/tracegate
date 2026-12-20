/**
 * Runtime decoding helpers shared by the pure core. No I/O, no clock.
 * Anything that does not decode is treated as BAD_DATA by callers (fail closed).
 */
import type {
  ConfluenceSnapshot,
  ImpactAttestation,
  Ledger,
  RequirementRevision,
  VerificationRun,
} from '../shared/contracts';

export function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

export function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function isInstant(v: unknown): v is string {
  return typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
}

export function decodeRevision(v: unknown): v is RequirementRevision {
  const r = v as Partial<RequirementRevision> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    isNonEmpty(r.requirementIssueId) &&
    isPosInt(r.rev) &&
    isNonEmpty(r.text) &&
    isNonEmpty(r.buildId) &&
    isNonEmpty(r.testIssueId) &&
    isNonEmpty(r.expectedPageId) &&
    isNonEmpty(r.expectedSpaceId) &&
    isNonEmpty(r.ownerId)
  );
}

export function decodeRun(v: unknown): v is VerificationRun {
  const r = v as Partial<VerificationRun> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    isNonEmpty(r.id) &&
    isPosInt(r.generation) &&
    isPosInt(r.seq) &&
    isNonEmpty(r.requirementIssueId) &&
    isPosInt(r.reqRev) &&
    isNonEmpty(r.testIssueId) &&
    isNonEmpty(r.buildId) &&
    (r.result === 'PASS' || r.result === 'FAIL') &&
    typeof r.expected === 'string' &&
    typeof r.observed === 'string' &&
    isInstant(r.at) &&
    (r.source === 'FIXTURE_BASELINE' || r.source === 'DEMO_RUNNER')
  );
}

export function decodeAttestation(v: unknown): v is ImpactAttestation {
  const a = v as Partial<ImpactAttestation> | null;
  return (
    !!a &&
    typeof a === 'object' &&
    isNonEmpty(a.id) &&
    isPosInt(a.generation) &&
    isPosInt(a.seq) &&
    isNonEmpty(a.requirementIssueId) &&
    isPosInt(a.reqRev) &&
    isNonEmpty(a.pageId) &&
    isPosInt(a.pageVersion) &&
    isNonEmpty(a.reviewerId) &&
    (a.decision === 'UPDATED' || a.decision === 'NO_CHANGE_NEEDED') &&
    isNonEmpty(a.rationale) &&
    isInstant(a.at) &&
    (a.source === 'FIXTURE_BASELINE' || a.source === 'OWNER')
  );
}

export function decodeSnapshot(v: unknown): v is ConfluenceSnapshot {
  const p = v as Partial<ConfluenceSnapshot> | null;
  return (
    !!p &&
    typeof p === 'object' &&
    isNonEmpty(p.cloudId) &&
    isNonEmpty(p.spaceId) &&
    isNonEmpty(p.pageId) &&
    isNonEmpty(p.title) &&
    isPosInt(p.version) &&
    isInstant(p.editedAt) &&
    isNonEmpty(p.ownerId) &&
    typeof p.webUrl === 'string'
  );
}

/** Evidence order must come from `seq`, never from array position, so duplicate sequence numbers are rejected. */
function uniqueSeq(items: readonly { seq: number }[]): boolean {
  return new Set(items.map((i) => i.seq)).size === items.length;
}

export function decodeLedger(v: unknown): v is Ledger {
  const l = v as Partial<Ledger> | null;
  return (
    !!l &&
    typeof l === 'object' &&
    isPosInt(l.generation) &&
    isNonNegInt(l.seq) &&
    decodeRevision(l.active) &&
    Array.isArray(l.revisions) &&
    l.revisions.every(decodeRevision) &&
    Array.isArray(l.runs) &&
    l.runs.every(decodeRun) &&
    Array.isArray(l.attestations) &&
    l.attestations.every(decodeAttestation) &&
    uniqueSeq(l.runs) &&
    uniqueSeq(l.attestations) &&
    Array.isArray(l.receipts) &&
    l.receipts.every(
      (r) => !!r && isNonEmpty(r.id) && isNonEmpty(r.kind) && isNonEmpty(r.fingerprint) && isNonNegInt(r.seq),
    )
  );
}

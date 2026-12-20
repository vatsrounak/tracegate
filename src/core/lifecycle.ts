/**
 * Pure lifecycle / idempotency reducer over the single tenant document `{ scenario, ledger }`.
 *
 * Every function takes the current document and returns a new one (never mutates). Callers (the
 * server layer) own persistence, ids and the clock; ids and `now` are passed in so this module
 * stays deterministic and free of I/O.
 *
 * Guarantees:
 *  - `requestId` + fingerprint idempotency: same id and payload replays the earlier result,
 *    same id with a different payload is rejected as CONFLICT.
 *  - `generation` + `expectedSeq` fencing: a stale browser command returns CONFLICT.
 *  - Instant reset increments `generation` and rewrites the ledger in one document value.
 */
import type {
  AttestCommand,
  Command,
  CommandReceipt,
  ConfluenceSnapshot,
  ID,
  ImpactAttestation,
  Instant,
  Ledger,
  LinkMode,
  RequirementRevision,
  Resources,
  ScenarioState,
  TenantStoreDoc,
  VerificationRun,
} from '../shared/contracts';
import { isNonEmpty, isPosInt } from './decode';
import type { VerifyOutcome } from './verify';

export const LIMITS = {
  rationale: 1000,
  sample: 256,
  receipts: 64,
  runs: 40,
  attestations: 40,
} as const;

export type Failure = 'CONFLICT' | 'INVALID' | 'DENIED';

export type Step =
  | { ok: true; doc: TenantStoreDoc; replay: boolean }
  | { ok: false; error: Failure; reason: string };

const fail = (error: Failure, reason: string): Step => ({ ok: false, error, reason });
const ok = (doc: TenantStoreDoc, replay = false): Step => ({ ok: true, doc, replay });

// ---------------------------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------------------------

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}

/** FNV-1a (32-bit, two seeds) over canonical JSON. Deterministic, non-cryptographic. */
export function fingerprint(kind: string, payload: unknown): string {
  const text = `${kind}:${canonical(payload)}`;
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0xdeadbeef;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

const commandFingerprint = (kind: string, cmd: Command) => {
  const { requestId: _ignored, ...rest } = cmd;
  return fingerprint(kind, rest);
};

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

function withReceipt(ledger: Ledger, receipt: CommandReceipt): CommandReceipt[] {
  return [...ledger.receipts, receipt].slice(-LIMITS.receipts);
}

function findReceipt(doc: TenantStoreDoc, requestId: ID): CommandReceipt | undefined {
  return doc.ledger?.receipts.find((r) => r.id === requestId);
}

/**
 * Idempotency and fencing for commands on a READY scenario.
 * Returns a Step when the command is a replay or must be rejected, otherwise undefined.
 */
function gate(doc: TenantStoreDoc, cmd: Command, kind: string, fp: string): Step | undefined {
  if (!isNonEmpty(cmd.requestId)) return fail('INVALID', 'requestId is required.');
  const receipt = findReceipt(doc, cmd.requestId);
  if (receipt) {
    return receipt.kind === kind && receipt.fingerprint === fp
      ? ok(doc, true)
      : fail('CONFLICT', 'requestId was already used with a different request.');
  }
  if (doc.scenario.phase !== 'READY' || !doc.ledger) {
    return fail('CONFLICT', 'Scenario is not ready.');
  }
  if (
    !isPosInt(cmd.generation) ||
    cmd.generation !== doc.ledger.generation ||
    cmd.generation !== doc.scenario.generation
  ) {
    return fail('CONFLICT', 'Scenario was reset; reload and retry.');
  }
  if (cmd.expectedSeq !== doc.ledger.seq) {
    return fail('CONFLICT', 'Evidence changed since this view was loaded; reload and retry.');
  }
  return undefined;
}

function bump(doc: TenantStoreDoc, ledger: Ledger, scenario: Partial<ScenarioState> = {}): TenantStoreDoc {
  return {
    scenario: { ...doc.scenario, ...scenario, seq: ledger.seq },
    ledger,
  };
}

// ---------------------------------------------------------------------------------------------
// Baseline ledger (first seed and instant reset)
// ---------------------------------------------------------------------------------------------

export interface BaselineParams {
  generation: number;
  /** Historical requirement revision (Rev 3 / DEMO-003). */
  rev3: RequirementRevision;
  /** Active requirement revision (Rev 4 / DEMO-004). */
  rev4: RequirementRevision;
  /** SOP version the seeded Rev 3 impact review points at (v6 on first seed, v(N-1) after reset). */
  reviewedVersion: number;
  /** Page owner id; the seeded review is recorded by the owner. */
  reviewerId: ID;
  runId: ID;
  attestationId: ID;
  now: Instant;
  receipts?: CommandReceipt[];
}

/** Fresh ledger: active Rev 4, historical Rev 3 PASS, and a Rev 3 impact review at `reviewedVersion`. */
export function baselineLedger(p: BaselineParams): Ledger {
  const run: VerificationRun = {
    id: p.runId,
    generation: p.generation,
    seq: 1,
    requirementIssueId: p.rev4.requirementIssueId,
    reqRev: p.rev3.rev,
    testIssueId: p.rev4.testIssueId,
    buildId: p.rev3.buildId,
    result: 'PASS',
    expected: 'Exported device event log includes the event time.',
    observed: 'EVT-1,2026-03-29T01:30:00,INFUSION_START | EVT-2,2026-03-29T03:30:00,INFUSION_RATE_CHANGE',
    at: p.now,
    source: 'FIXTURE_BASELINE',
  };
  const attestation: ImpactAttestation = {
    id: p.attestationId,
    generation: p.generation,
    seq: 2,
    requirementIssueId: p.rev4.requirementIssueId,
    reqRev: p.rev3.rev,
    pageId: p.rev4.expectedPageId,
    pageVersion: p.reviewedVersion,
    reviewerId: p.reviewerId,
    decision: 'NO_CHANGE_NEEDED',
    rationale: 'Seeded baseline: SOP reviewed against Rev 3.',
    at: p.now,
    source: 'FIXTURE_BASELINE',
  };
  return {
    generation: p.generation,
    seq: 2,
    active: p.rev4,
    revisions: [p.rev3, p.rev4],
    runs: [run],
    attestations: [attestation],
    receipts: p.receipts ?? [],
  };
}

// ---------------------------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------------------------

export interface SeedParams {
  cloudId: ID;
  scenarioId: ID;
  ownerId: ID;
  linkMode: LinkMode;
  requestId: ID;
  spaceId: ID;
  projectKey?: string;
}

export function seedFingerprint(spaceId: ID, projectKey?: string): string {
  return fingerprint('seed', { spaceId, projectKey: projectKey ?? null });
}

export function startSeed(doc: TenantStoreDoc | null, p: SeedParams): Step {
  if (!isNonEmpty(p.requestId) || !isNonEmpty(p.spaceId) || !isNonEmpty(p.cloudId) || !isNonEmpty(p.ownerId)) {
    return fail('INVALID', 'requestId, spaceId, cloudId and ownerId are required.');
  }
  const fp = seedFingerprint(p.spaceId, p.projectKey);
  if (doc && doc.scenario.phase !== 'EMPTY') {
    const prior = doc.scenario.seedRequest;
    if (prior?.requestId === p.requestId) {
      return prior.fingerprint === fp ? ok(doc, true) : fail('CONFLICT', 'requestId was already used with a different request.');
    }
    // A duplicate click with a fresh requestId for the same target resumes the one scenario.
    return prior?.fingerprint === fp ? ok(doc, true) : fail('CONFLICT', 'A scenario already exists with different settings.');
  }
  const scenario: ScenarioState = {
    schema: 1,
    cloudId: p.cloudId,
    scenarioId: p.scenarioId,
    linkMode: p.linkMode,
    generation: 1,
    seq: 0,
    phase: 'SEEDING',
    step: 'start',
    ownerId: p.ownerId,
    resources: { spaceId: p.spaceId, ...(p.projectKey ? { projectKey: p.projectKey } : {}) },
    seedRequest: { requestId: p.requestId, fingerprint: fp },
  };
  return ok({ scenario, ledger: null });
}

export function advanceSeed(doc: TenantStoreDoc, step: string, resources: Resources): Step {
  if (doc.scenario.phase !== 'SEEDING') return fail('CONFLICT', 'Scenario is not being seeded.');
  return ok({
    scenario: { ...doc.scenario, step, resources: { ...doc.scenario.resources, ...resources } },
    ledger: doc.ledger,
  });
}

export function completeSeed(doc: TenantStoreDoc, ledger: Ledger, resources: Resources = {}): Step {
  if (doc.scenario.phase !== 'SEEDING') return fail('CONFLICT', 'Scenario is not being seeded.');
  if (ledger.generation !== doc.scenario.generation) return fail('CONFLICT', 'Ledger generation mismatch.');
  return ok({
    scenario: {
      ...doc.scenario,
      phase: 'READY',
      step: 'ready',
      seq: ledger.seq,
      resources: { ...doc.scenario.resources, ...resources },
    },
    ledger,
  });
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

export function applyVerification(
  doc: TenantStoreDoc,
  cmd: Command,
  p: { outcome: VerifyOutcome; runId: ID; now: Instant },
): Step {
  const fp = commandFingerprint('verify', cmd);
  const blocked = gate(doc, cmd, 'verify', fp);
  if (blocked) return blocked;
  const ledger = doc.ledger!;
  const active = ledger.active;
  if (p.outcome.result !== 'PASS' && p.outcome.result !== 'FAIL') return fail('INVALID', 'Invalid outcome.');
  const seq = ledger.seq + 1;
  const run: VerificationRun = {
    id: p.runId,
    generation: ledger.generation,
    seq,
    requirementIssueId: active.requirementIssueId,
    reqRev: active.rev,
    testIssueId: active.testIssueId,
    buildId: active.buildId,
    result: p.outcome.result,
    expected: clip(p.outcome.expected, LIMITS.sample),
    observed: clip(p.outcome.observed, LIMITS.sample),
    at: p.now,
    source: 'DEMO_RUNNER',
  };
  const next: Ledger = {
    ...ledger,
    seq,
    runs: [...ledger.runs, run].slice(-LIMITS.runs),
    receipts: withReceipt(ledger, { id: cmd.requestId, kind: 'verify', fingerprint: fp, seq }),
  };
  return ok(bump(doc, next));
}

// ---------------------------------------------------------------------------------------------
// Owner impact attestation
// ---------------------------------------------------------------------------------------------

export function applyAttestation(
  doc: TenantStoreDoc,
  cmd: AttestCommand,
  p: { actorId: ID; page: ConfluenceSnapshot; attestationId: ID; now: Instant },
): Step {
  const fp = commandFingerprint('attest', cmd);
  const blocked = gate(doc, cmd, 'attest', fp);
  if (blocked) return blocked;
  const ledger = doc.ledger!;
  const active = ledger.active;

  // Solo-judge rule: the SOP owner records the review. The verifier may be the same person.
  if (!isNonEmpty(p.actorId) || p.actorId !== p.page.ownerId) {
    return fail('DENIED', 'Only the SOP owner can record the impact review.');
  }
  if (
    p.page.pageId !== active.expectedPageId ||
    cmd.displayedPageId !== active.expectedPageId ||
    cmd.displayedReqRev !== active.rev ||
    cmd.displayedPageVersion !== p.page.version
  ) {
    return fail('CONFLICT', 'The requirement or SOP changed since this view was loaded; reload and retry.');
  }
  if (cmd.decision !== 'UPDATED' && cmd.decision !== 'NO_CHANGE_NEEDED') {
    return fail('INVALID', 'Decision must be UPDATED or NO_CHANGE_NEEDED.');
  }
  const rationale = typeof cmd.rationale === 'string' ? cmd.rationale.trim() : '';
  if (rationale.length === 0 || rationale.length > LIMITS.rationale) {
    return fail('INVALID', `Rationale is required (max ${LIMITS.rationale} characters).`);
  }
  if (cmd.decision === 'UPDATED' && !(p.page.version > (doc.scenario.resources.baselineReviewedVersion ?? 0))) {
    return fail('INVALID', 'UPDATED requires the SOP to have a newer version than the reviewed baseline.');
  }
  const seq = ledger.seq + 1;
  const attestation: ImpactAttestation = {
    id: p.attestationId,
    generation: ledger.generation,
    seq,
    requirementIssueId: active.requirementIssueId,
    reqRev: active.rev,
    pageId: active.expectedPageId,
    pageVersion: p.page.version,
    reviewerId: p.actorId,
    decision: cmd.decision,
    rationale,
    at: p.now,
    source: 'OWNER',
  };
  const next: Ledger = {
    ...ledger,
    seq,
    attestations: [...ledger.attestations, attestation].slice(-LIMITS.attestations),
    receipts: withReceipt(ledger, { id: cmd.requestId, kind: 'attest', fingerprint: fp, seq }),
  };
  return ok(bump(doc, next));
}

// ---------------------------------------------------------------------------------------------
// Instant reset: beginReset (RESETTING) then completeReset (generation + 1)
// ---------------------------------------------------------------------------------------------

export function beginReset(doc: TenantStoreDoc, cmd: Command): Step {
  const fp = commandFingerprint('reset', cmd);
  const blocked = gate(doc, cmd, 'reset', fp);
  if (blocked) return blocked;
  return ok({ scenario: { ...doc.scenario, phase: 'RESETTING', step: 'resetting' }, ledger: doc.ledger });
}

export interface ResetParams {
  /** The new SOP version `vN` published by the reset. The seeded Rev 3 review points at N-1. */
  newPageVersion: number;
  rev3: RequirementRevision;
  runId: ID;
  attestationId: ID;
  now: Instant;
}

export function completeReset(doc: TenantStoreDoc, cmd: Command, p: ResetParams): Step {
  const fp = commandFingerprint('reset', cmd);
  const receipt = findReceipt(doc, cmd.requestId);
  if (receipt) {
    return receipt.kind === 'reset' && receipt.fingerprint === fp
      ? ok(doc, true)
      : fail('CONFLICT', 'requestId was already used with a different request.');
  }
  if (doc.scenario.phase !== 'RESETTING' || !doc.ledger) return fail('CONFLICT', 'Reset was not started.');
  if (cmd.generation !== doc.scenario.generation || cmd.generation !== doc.ledger.generation) {
    return fail('CONFLICT', 'Scenario generation changed during reset.');
  }
  if (!isPosInt(p.newPageVersion) || p.newPageVersion < 2) return fail('INVALID', 'Invalid SOP version for reset.');
  const generation = doc.scenario.generation + 1;
  const base = baselineLedger({
    generation,
    rev3: p.rev3,
    rev4: doc.ledger.active,
    reviewedVersion: p.newPageVersion - 1,
    reviewerId: doc.scenario.ownerId,
    runId: p.runId,
    attestationId: p.attestationId,
    now: p.now,
  });
  const ledger: Ledger = {
    ...base,
    receipts: [{ id: cmd.requestId, kind: 'reset', fingerprint: fp, seq: base.seq }],
  };
  return ok({
    scenario: {
      ...doc.scenario,
      generation,
      seq: ledger.seq,
      phase: 'READY',
      step: 'ready',
      lastError: undefined,
      resources: { ...doc.scenario.resources, baselineReviewedVersion: p.newPageVersion - 1 },
    },
    ledger,
  });
}

/** Mark a stuck scenario for recovery (for example a reset that failed after Confluence published). */
export function markRecovery(doc: TenantStoreDoc, cause: ScenarioState['lastError']): TenantStoreDoc {
  return { scenario: { ...doc.scenario, phase: 'RECOVERY', step: 'recovery', lastError: cause }, ledger: doc.ledger };
}

/**
 * Pure deterministic evaluator. Single source of truth for the TraceGate gate.
 * No @forge/*, DOM, fetch, or Date.now(); time and snapshots arrive via EvalInput.
 *
 * Fail closed: any missing, empty, ambiguous, malformed, or inaccessible dependency adds an
 * UNABLE_TO_VERIFY finding and allow is false. allow is true only when there are zero findings.
 * Solo-judge rule: an attestation is valid when reviewerId === page.ownerId. There is deliberately
 * no check against the verifier or the transition actor.
 */
import type {
  ConfluenceSnapshot,
  Evaluation,
  EvalInput,
  Finding,
  ImpactAttestation,
  Ledger,
  Reason,
  RequirementRevision,
  UnknownCause,
  VerificationRun,
} from '../shared/contracts';
import { decodeLedger, decodeRevision, decodeSnapshot, isInstant, isNonEmpty } from './decode';

/** Deterministic priority order for `primary`. */
export const PRIORITY: readonly Exclude<Reason, 'PASS'>[] = [
  'UNABLE_TO_VERIFY',
  'BLOCKED_FAILED_VERIFICATION',
  'BLOCKED_MISSING_VERIFICATION',
  'BLOCKED_STALE_VERIFICATION',
  'BLOCKED_MISSING_ATTESTATION',
  'BLOCKED_STALE_ATTESTATION',
];

function unknown(area: Finding['area'], cause: UnknownCause, message: string): Finding {
  return { code: 'UNABLE_TO_VERIFY', area, cause, message };
}

/** Latest by seq. Array order never decides: `decodeLedger` rejects duplicate sequence numbers. */
function latest<T extends { seq: number }>(items: T[]): T | undefined {
  let best: T | undefined;
  for (const it of items) if (!best || it.seq > best.seq) best = it;
  return best;
}

export function evaluate(input: EvalInput): Evaluation {
  const findings: Finding[] = [];
  const { state } = input;
  const checkedAt = isInstant(input.now) ? input.now : '1970-01-01T00:00:00.000Z';
  if (!isInstant(input.now)) findings.push(unknown('setup', 'BAD_DATA', 'Evaluation clock is invalid.'));

  // --- 1. Scenario state ---------------------------------------------------------------
  if (!state || state.schema !== 1 || state.phase !== 'READY') {
    findings.push(unknown('setup', 'SETUP', 'Scenario is not ready (seed or reset in progress, or not set up).'));
  }

  // --- 2. Ledger -------------------------------------------------------------------------
  let ledger: Ledger | undefined;
  if (!input.ledger.ok) {
    findings.push(unknown('setup', input.ledger.cause, 'Evidence ledger could not be read.'));
  } else if (!decodeLedger(input.ledger.value)) {
    findings.push(unknown('setup', 'BAD_DATA', 'Evidence ledger is malformed.'));
  } else if (input.ledger.value.generation !== state?.generation) {
    findings.push(unknown('setup', 'CONFLICT', 'Evidence ledger belongs to a different scenario generation.'));
  } else {
    ledger = input.ledger.value;
  }
  const active = ledger?.active;

  // --- 3. Jira baseline must equal the ledger's active revision --------------------------
  if (!input.jiraBaseline.ok) {
    findings.push(unknown('setup', input.jiraBaseline.cause, 'Requirement revision could not be read from Jira.'));
  } else if (!decodeRevision(input.jiraBaseline.value)) {
    findings.push(unknown('setup', 'BAD_DATA', 'Requirement revision from Jira is malformed.'));
  } else if (active && !sameRevision(input.jiraBaseline.value, active)) {
    findings.push(unknown('setup', 'CONFLICT', 'Jira requirement revision does not match the evidence ledger.'));
  }

  // --- 4. SOP link ------------------------------------------------------------------------
  if (!input.link.ok) {
    findings.push(unknown('link', input.link.cause, 'The linked SOP could not be resolved.'));
  } else {
    const l = input.link.value;
    if (
      !isNonEmpty(l.pageId) ||
      !isNonEmpty(l.issueId) ||
      !isNonEmpty(l.cloudId) ||
      !isNonEmpty(l.sourceId) ||
      !isNonEmpty(l.host)
    ) {
      findings.push(unknown('link', 'BAD_DATA', 'SOP link is malformed.'));
    } else if (
      l.cloudId !== state?.cloudId ||
      (state?.resources.changeId !== undefined && l.issueId !== state.resources.changeId) ||
      (active !== undefined && l.pageId !== active.expectedPageId)
    ) {
      findings.push(unknown('link', 'CONFLICT', 'Resolved SOP does not match the expected controlled SOP.'));
    } else if (
      state.linkMode === 'TEAMWORK_GRAPH' &&
      input.surface !== 'VALIDATOR' &&
      l.mode !== 'TEAMWORK_GRAPH'
    ) {
      // Hybrid mode: panel and Rovo must use Teamwork Graph. No silent fallback.
      findings.push(unknown('link', 'SETUP', 'SOP link was not resolved through Teamwork Graph.'));
    }
  }

  // --- 5. Live Confluence page ------------------------------------------------------------
  let page: ConfluenceSnapshot | undefined;
  if (!input.page.ok) {
    findings.push(unknown('link', input.page.cause, 'Live SOP metadata could not be read from Confluence.'));
  } else if (!decodeSnapshot(input.page.value)) {
    findings.push(unknown('link', 'BAD_DATA', 'Live SOP metadata is malformed.'));
  } else if (
    input.page.value.cloudId !== state?.cloudId ||
    (active !== undefined &&
      (input.page.value.pageId !== active.expectedPageId || input.page.value.spaceId !== active.expectedSpaceId))
  ) {
    findings.push(unknown('link', 'CONFLICT', 'Live SOP does not match the expected controlled SOP.'));
  } else {
    page = input.page.value;
  }

  // --- 5b. The link must point at this site's own Confluence, not a foreign host with the same page id ----
  if (page && input.link.ok && isNonEmpty(input.link.value.host)) {
    const siteHost = hostOf(page.webUrl);
    if (!siteHost || siteHost !== input.link.value.host.toLowerCase()) {
      findings.push(unknown('link', 'CONFLICT', 'SOP link host does not match the live Confluence site.'));
    }
  }

  // --- 6. Verification evidence -----------------------------------------------------------
  if (ledger && active) {
    const f = verificationFinding(ledger, active);
    if (f) findings.push(f);
    // --- 7. Attestation evidence ------------------------------------------------------------
    const a = attestationFinding(ledger, active, page);
    if (a) findings.push(a);
  }

  const primary: Reason = PRIORITY.find((code) => findings.some((f) => f.code === code)) ?? 'PASS';
  return {
    primary,
    allow: findings.length === 0,
    findings: sortFindings(findings),
    checkedAt,
  };
}

/** Lower-case hostname of a plain `https://host[/...]` URL, or undefined. Pure; no URL globals. */
function hostOf(url: string): string | undefined {
  const m = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#]|$)/.exec(url);
  return m?.[1]?.toLowerCase();
}

function sameRevision(a: RequirementRevision, b: RequirementRevision): boolean {
  return (
    a.requirementIssueId === b.requirementIssueId &&
    a.rev === b.rev &&
    isNonEmpty(a.text) &&
    a.text === b.text &&
    a.buildId === b.buildId &&
    a.testIssueId === b.testIssueId &&
    a.expectedPageId === b.expectedPageId &&
    a.expectedSpaceId === b.expectedSpaceId
  );
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((x, y) => PRIORITY.indexOf(x.code) - PRIORITY.indexOf(y.code));
}

/** Runs relevant to the active test in the current generation. */
export function runsFor(ledger: Ledger, active: RequirementRevision): VerificationRun[] {
  return ledger.runs.filter(
    (r) =>
      r.generation === ledger.generation &&
      r.requirementIssueId === active.requirementIssueId &&
      r.testIssueId === active.testIssueId,
  );
}

/** Attestations relevant to the active requirement and controlled page in the current generation. */
export function attestationsFor(ledger: Ledger, active: RequirementRevision): ImpactAttestation[] {
  return ledger.attestations.filter(
    (a) =>
      a.generation === ledger.generation &&
      a.requirementIssueId === active.requirementIssueId &&
      a.pageId === active.expectedPageId,
  );
}

export function latestRun(ledger: Ledger, active: RequirementRevision): VerificationRun | undefined {
  return latest(runsFor(ledger, active));
}

export function latestAttestation(ledger: Ledger, active: RequirementRevision): ImpactAttestation | undefined {
  return latest(attestationsFor(ledger, active));
}

function verificationFinding(ledger: Ledger, active: RequirementRevision): Finding | undefined {
  const runs = runsFor(ledger, active);
  if (runs.length === 0) {
    return {
      code: 'BLOCKED_MISSING_VERIFICATION',
      area: 'verification',
      message: `No verification run exists for ${active.testIssueId}.`,
    };
  }
  const matching = runs.filter((r) => r.reqRev === active.rev && r.buildId === active.buildId);
  const last = latest(matching);
  if (!last) {
    const seen = latest(runs)!;
    return {
      code: 'BLOCKED_STALE_VERIFICATION',
      area: 'verification',
      message: `Latest verification tested Rev ${seen.reqRev} (${seen.buildId}), but Rev ${active.rev} (${active.buildId}) is active.`,
    };
  }
  if (last.result === 'FAIL') {
    return {
      code: 'BLOCKED_FAILED_VERIFICATION',
      area: 'verification',
      message: `Verification of Rev ${active.rev} (${active.buildId}) failed.`,
    };
  }
  return undefined;
}

function attestationFinding(
  ledger: Ledger,
  active: RequirementRevision,
  page: ConfluenceSnapshot | undefined,
): Finding | undefined {
  const last = latestAttestation(ledger, active);
  if (!last) {
    return {
      code: 'BLOCKED_MISSING_ATTESTATION',
      area: 'attestation',
      message: 'No SOP owner impact review has been recorded.',
    };
  }
  if (last.reqRev !== active.rev) {
    return {
      code: 'BLOCKED_STALE_ATTESTATION',
      area: 'attestation',
      message: `Last impact review covers Rev ${last.reqRev} at SOP v${last.pageVersion}, but Rev ${active.rev} is active.`,
    };
  }
  if (page) {
    if (last.pageVersion !== page.version) {
      return {
        code: 'BLOCKED_STALE_ATTESTATION',
        area: 'attestation',
        message: `Last impact review covers SOP v${last.pageVersion}, but the live SOP is v${page.version}.`,
      };
    }
    if (last.reviewerId !== page.ownerId) {
      return {
        code: 'BLOCKED_STALE_ATTESTATION',
        area: 'attestation',
        message: 'Last impact review was not recorded by the current SOP owner.',
      };
    }
  }
  return undefined;
}


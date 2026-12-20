/**
 * TraceGate shared contracts. Owner: `lead` (exclusive write).
 * Frozen for Wave 1; see .kiro/specs/tracegate/design.md section 2.
 *
 * Hybrid linkMode (docs/platform-checks.md section 6):
 *  - `jira:issuePanel` and Rovo (asUser) resolve the SOP through Teamwork Graph (`TEAMWORK_GRAPH`).
 *  - `jira:workflowValidator` (asApp) resolves the same controlled Jira remote link
 *    (`JIRA_REMOTE_LINK_FALLBACK` as the SopLink.mode actually used) and must match the
 *    ledger's expectedPageId. Any mismatch, missing link or error is UNABLE_TO_VERIFY.
 *
 * All network, bridge and KVS values must be runtime-decoded at the boundary. Empty strings,
 * unparseable ISO timestamps, non-positive integers and unknown enums fail closed as BAD_DATA.
 */

export type ID = string;
export type Instant = string;
export type Phase = 'EMPTY' | 'SEEDING' | 'READY' | 'RESETTING' | 'RECOVERY';
export type Decision = 'UPDATED' | 'NO_CHANGE_NEEDED';
/** Configured scenario link mode, and the mode a given SopLink was actually resolved with. */
export type LinkMode = 'TEAMWORK_GRAPH' | 'JIRA_REMOTE_LINK_FALLBACK';
/** Which entry point is evaluating. The validator runs asApp and cannot call Teamwork Graph. */
export type EvalSurface = 'PANEL' | 'VALIDATOR' | 'ROVO';
/** How the workflow validator attachment was confirmed. */
export type WorkflowCheckSource = 'WORKFLOWS_API' | 'NEGATIVE_PROBE';

export interface RequirementRevision {
  requirementIssueId: ID;
  rev: number;
  text: string;
  buildId: ID;
  testIssueId: ID;
  expectedPageId: ID;
  expectedSpaceId: ID;
  ownerId: ID;
}

export interface VerificationRun {
  id: ID;
  generation: number;
  seq: number;
  requirementIssueId: ID;
  reqRev: number;
  testIssueId: ID;
  buildId: ID;
  result: 'PASS' | 'FAIL';
  expected: string;
  observed: string;
  at: Instant;
  source: 'FIXTURE_BASELINE' | 'DEMO_RUNNER';
}

export interface ImpactAttestation {
  id: ID;
  generation: number;
  seq: number;
  requirementIssueId: ID;
  reqRev: number;
  pageId: ID;
  pageVersion: number;
  reviewerId: ID;
  decision: Decision;
  rationale: string;
  at: Instant;
  source: 'FIXTURE_BASELINE' | 'OWNER';
}

export interface ConfluenceSnapshot {
  cloudId: ID;
  spaceId: ID;
  pageId: ID;
  title: string;
  version: number;
  editedAt: Instant; // normalized from Confluence v2 version.createdAt
  ownerId: ID;
  webUrl: string;
}

export type UnknownCause =
  | 'ACCESS'
  | 'MISSING'
  | 'EMPTY'
  | 'AMBIGUOUS'
  | 'PARTIAL'
  | 'BAD_DATA'
  | 'TIMEOUT'
  | 'UPSTREAM'
  | 'SETUP'
  | 'CONFLICT';

export type Read<T> = { ok: true; value: T } | { ok: false; cause: UnknownCause };

export interface SopLink {
  cloudId: ID;
  issueId: ID;
  pageId: ID;
  /** Jira remote link id (or Teamwork Graph node id) the page id was derived from. */
  sourceId: ID;
  /** Lower-case hostname of the HTTPS link the page id was parsed from. Must equal the live Confluence site host. */
  host: string;
  /** The source actually used for this resolution. */
  mode: LinkMode;
}

export type GraphResolution = Read<SopLink>;

export type Reason =
  | 'PASS'
  | 'UNABLE_TO_VERIFY'
  | 'BLOCKED_FAILED_VERIFICATION'
  | 'BLOCKED_MISSING_VERIFICATION'
  | 'BLOCKED_STALE_VERIFICATION'
  | 'BLOCKED_MISSING_ATTESTATION'
  | 'BLOCKED_STALE_ATTESTATION';

export interface Finding {
  code: Exclude<Reason, 'PASS'>;
  area: 'setup' | 'link' | 'verification' | 'attestation';
  cause?: UnknownCause;
  message: string;
}

export interface Evaluation {
  primary: Reason;
  allow: boolean;
  findings: Finding[];
  checkedAt: Instant;
}

export interface Resources {
  projectId?: ID;
  projectKey?: string;
  approveTransitionId?: ID;
  reopenTransitionId?: ID;
  spaceId?: ID;
  changeId?: ID;
  changeKey?: string;
  requirementId?: ID;
  testId?: ID;
  pageId?: ID;
  remoteLinkId?: ID;
  /** Issue type id of the Change issue; `checkSetup` passes it to POST /rest/api/3/workflows (projectAndIssueTypes). */
  changeIssueTypeId?: ID;
  /** Id of the `Approved` status (target of the gated transition); used to find the validator in the workflow. */
  approvedStatusId?: ID;
  /** Baseline SOP title; the instant reset restores it as the next Confluence version. */
  pageTitle?: string;
  baselineReviewedVersion?: number; // e.g., 6 on first seed, (N-1) after instant reset
}

export interface SeedRequest {
  requestId: ID;
  fingerprint: string;
}

export interface ScenarioState {
  schema: 1;
  cloudId: ID;
  scenarioId: ID;
  linkMode: LinkMode;
  generation: number;
  seq: number;
  phase: Phase;
  step: string;
  ownerId: ID;
  resources: Resources;
  lastError?: UnknownCause;
  seedRequest?: SeedRequest;
  workflowProbe?: { transitionId: ID; at: Instant; blocked: boolean };
}

export interface CommandReceipt {
  id: ID;
  kind: string;
  fingerprint: string;
  seq: number;
}

export interface Ledger {
  generation: number;
  seq: number;
  active: RequirementRevision;
  revisions: RequirementRevision[];
  runs: VerificationRun[];
  attestations: ImpactAttestation[];
  receipts: CommandReceipt[];
}

export interface TenantStoreDoc {
  scenario: ScenarioState;
  ledger: Ledger | null;
}

export interface EvalInput {
  now: Instant;
  surface: EvalSurface;
  state: ScenarioState;
  ledger: Read<Ledger>;
  link: GraphResolution;
  page: Read<ConfluenceSnapshot>;
  jiraBaseline: Read<RequirementRevision>;
}

export interface PanelModel {
  phase: Phase;
  generation: number;
  ledgerSeq: number;
  linkMode: LinkMode;
  requirement?: RequirementRevision;
  page?: ConfluenceSnapshot;
  graph: GraphResolution;
  lastTest?: VerificationRun;
  lastReview?: ImpactAttestation;
  evaluation: Evaluation;
  canVerify: boolean;
  canAttest: boolean;
  /** True only for the scenario seed owner (who also owns the SOP). Reset is destructive and owner-only. */
  canReset: boolean;
  /** Optional seeded scenario note shown next to live Confluence metadata. */
  scenarioNote?: string;
}

export interface ConfluenceSpaceOption {
  id: ID;
  key: string;
  name: string;
}

export interface SetupModel {
  phase: Phase;
  linkMode: LinkMode;
  workflow: 'UNKNOWN' | 'MISSING' | 'CONFIGURED' | 'PROBE_CONFIRMED';
  workflowSource?: WorkflowCheckSource;
  step: string;
  changeUrl?: string;
  instructions: string;
  projectKeyCollision?: { key: string; canReplace: boolean; expectedSeq: number };
  /** Confluence spaces the setup user can see (only filled while the scenario is not seeded yet). */
  spaces?: ConfluenceSpaceOption[];
}

export interface Command {
  requestId: ID;
  generation: number;
  expectedSeq: number;
}

export interface AttestCommand extends Command {
  displayedReqRev: number;
  displayedPageId: ID;
  displayedPageVersion: number;
  decision: Decision;
  rationale: string;
}

export interface Draft {
  key: string;
  parentId: ID;
  summary: string;
  description: string;
}

export type Empty = Record<string, never>;

export interface RPC {
  getSetup: [Empty, SetupModel];
  seed: [{ requestId: ID; spaceId: ID; projectKey?: string }, SetupModel];
  resume: [{ requestId: ID; replacement?: { projectKey: string; expectedSeq: number } }, SetupModel];
  getPanel: [Empty, PanelModel];
  runVerification: [Command, PanelModel];
  attest: [AttestCommand, PanelModel];
  reset: [Command, PanelModel];
  checkSetup: [Empty, SetupModel];
}

export type RpcResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: 'DENIED' | 'CONFLICT' | 'INVALID' | 'UNAVAILABLE';
      retry: boolean;
      /** Optional finer-grained reason the UI can explain (never carries user data). */
      reason?: 'PROJECT_KEY_IN_USE';
    };

export interface AgentActions {
  explain: [
    { issueKey: string },
    {
      evaluation: Evaluation;
      requirement?: RequirementRevision;
      lastTest?: VerificationRun;
      lastReview?: ImpactAttestation;
      page?: ConfluenceSnapshot;
      /** Omitted when the site base URL or the work item key is unknown. */
      panelUrl?: string;
    },
  ];
  draftRemediation: [{ issueKey: string; area: 'verification' | 'attestation' }, Draft | null];
}

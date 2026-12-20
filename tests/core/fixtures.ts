import { baselineLedger } from '../../src/core/lifecycle';
import type {
  ConfluenceSnapshot,
  EvalInput,
  Ledger,
  RequirementRevision,
  ScenarioState,
  TenantStoreDoc,
} from '../../src/shared/contracts';

export const NOW = '2026-12-20T10:00:00.000Z';
export const OWNER = 'acct-judge';

export const rev3: RequirementRevision = {
  requirementIssueId: 'req-1',
  rev: 3,
  text: 'Exported device event log must include the event time.',
  buildId: 'DEMO-003',
  testIssueId: 'test-1',
  expectedPageId: 'page-1',
  expectedSpaceId: 'space-1',
  ownerId: OWNER,
};

export const rev4: RequirementRevision = {
  ...rev3,
  rev: 4,
  text: 'Exported device event log must also include the UTC offset.',
  buildId: 'DEMO-004',
};

export const scenario = (over: Partial<ScenarioState> = {}): ScenarioState => ({
  schema: 1,
  cloudId: 'cloud-1',
  scenarioId: 'scn-1',
  linkMode: 'TEAMWORK_GRAPH',
  generation: 1,
  seq: 2,
  phase: 'READY',
  step: 'ready',
  ownerId: OWNER,
  resources: { changeId: 'chg-1', baselineReviewedVersion: 6, pageId: 'page-1', spaceId: 'space-1' },
  ...over,
});

export const baseline = (): Ledger =>
  baselineLedger({
    generation: 1,
    rev3,
    rev4,
    reviewedVersion: 6,
    reviewerId: OWNER,
    runId: 'run-0',
    attestationId: 'att-0',
    now: NOW,
  });

export const page = (over: Partial<ConfluenceSnapshot> = {}): ConfluenceSnapshot => ({
  cloudId: 'cloud-1',
  spaceId: 'space-1',
  pageId: 'page-1',
  title: 'SOP-042 Device Event Log Export',
  version: 7,
  editedAt: '2026-12-19T09:00:00.000Z',
  ownerId: OWNER,
  webUrl: 'https://example.atlassian.net/wiki/spaces/S/pages/page-1',
  ...over,
});

export const input = (over: Partial<EvalInput> = {}): EvalInput => ({
  now: NOW,
  surface: 'PANEL',
  state: scenario(),
  ledger: { ok: true, value: baseline() },
  link: {
    ok: true,
    value: { cloudId: 'cloud-1', issueId: 'chg-1', pageId: 'page-1', sourceId: 'rl-1', host: 'example.atlassian.net', mode: 'TEAMWORK_GRAPH' },
  },
  page: { ok: true, value: page() },
  jiraBaseline: { ok: true, value: rev4 },
  ...over,
});

export const docOf = (ledger: Ledger = baseline(), state: Partial<ScenarioState> = {}): TenantStoreDoc => ({
  scenario: scenario({ seq: ledger.seq, ...state }),
  ledger,
});

# TraceGate — Wave 0 Platform Checks

> Owner: `lead`. Captured 2026-12-20 (IST) on demo site `one-atlas-h0r8q.atlassian.net`.
> Sources: Atlassian Forge MCP (`search-forge-docs`, `forge-app-manifest-guide`, `get-api-required-scopes`, `fetch-api-operation`) plus live calls on the dev site.
> Tenant IDs, tokens and page bodies are intentionally omitted.

## Current Status

**Read §9 and §11 first.** They hold the latest live results: §9 is the Rovo-enabled development site (G1–G7 on `one-atlas-h0r8q.atlassian.net`, dev v2.7.0) and §11 is the cold production site (G1–G6 on `tracegate-prod-verify.atlassian.net`, production v3.2.0). Everything between §1 and §8 is the original spike record. Statements there about pending checks, native-UI results, the negative probe as a backup, an uninstalled production app, or an unverified panel refresh are **superseded** by §9 to §11 and are kept as history. The setup **Check approval gate** button only inspects the workflow through the Jira workflows API and never transitions a Jira issue. The one open housekeeping item is the unused development variable `SPIKE_TOKEN`.

## 1. Pinned toolchain

| Item | Version | Note |
| :--- | :--- | :--- |
| Node (local) | 24.24.0 | meets `>= 24.22.1` |
| Forge CLI | 16.2.0 | `non-interactive = on` |
| Forge runtime | `nodejs24.x`, arm64, 256 MB | MCP lists `nodejs26.x` (recommended), `nodejs24.x`, `nodejs22.x`. We keep 24 to match local Node and CONTEXT.md. |
| `@forge/api` | 8.6.1 | `asUser().requestTeamworkGraph(query, variables?, operationName?, extensions?, headers?)`; **not** on `asApp()` |
| `@forge/kvs` | 2.1.5 | `kvs.get/set/delete`, `keyPolicy`, 128 KiB value / 500 B key limit (KVS secret docs) |
| `@forge/resolver` | 2.0.2 | |
| `@forge/bridge` | 7.5.1 | frontend `requestTeamworkGraph(query, variables)` runs as current user |
| react / react-dom | 19.3.1 | |
| vite / @vitejs/plugin-react | 8.4.4 / 6.3.1 | |
| vitest | 5.1.2 | |
| typescript | 5.9.3 | TS 7 exists, but the Forge CLI bundles with ts-loader; stay on 5.x |

App: `ari:cloud:ecosystem::app/4133af81-6261-4d8d-a703-742e0a9ef2db` in Developer Space `tracegate`. Development environment installed in Jira and Confluence on the demo site.

## 2. Verified manifest schemas (MCP + `forge lint` clean)

- `jira:issuePanel` (Custom UI): requires `key`, `title`, `icon`, `resource`; `resolver.function`; optional `viewportSize`. Custom UI `resources[].path` must be a **directory** (we use `src/frontend/dist`). `resources[].key` max 23 chars.
- `jira:adminPage` (Custom UI): `key`, `title`, `resource`, `resolver`. No top-level `route`.
- `jira:workflowValidator` (Preview), function-backed: `key`, `name`, `description`, `function` (mutually exclusive with `expression`). Optional `projectTypes` (default `['company-managed']`).
- `webtrigger`: `key`, `function` (Wave 0 dev driver only; must be removed before production).
- `rovo:agent` / `rovo:skill` / `action`: not used in Wave 0. Note: `app.rovo` metadata is **required** when a manifest defines `rovo:skill` or `rovo:mcp`. Re-verify full schema in Wave 2.4.

## 3. Verified scopes

| Call | Scope (from `get-api-required-scopes`) |
| :--- | :--- |
| `GET /wiki/api/v2/pages/{id}` | `read:page:confluence` |
| `POST /wiki/api/v2/pages`, `PUT /wiki/api/v2/pages/{id}` | `write:page:confluence` |
| `POST /rest/api/3/issue/{key}/remotelink` | `write:jira-work` |
| `GET /rest/api/3/workflow/rule/config` | `manage:jira-configuration` |
| `POST /rest/api/3/workflows` (bulk read), `/workflows/create`, `/workflows/capabilities` | `manage:jira-configuration` |
| `POST /rest/api/3/project` | `manage:jira-configuration` |
| Forge KVS | `storage:app` |
| TWG `JiraWorkItem` / `JiraWorkItemRemoteLink` / `ConfluencePage` | `read:graph:issue:jira` / `read:graph:issue-remote-link:jira` / `read:graph:page:confluence` (reference only: the shipped traversal never requests the page scope and `manifest.yml` does not declare it) |

TWG scopes are per object type, including intermediate hops. A missing scope returns **success with empty rows**, not an error. Installing TWG-scoped apps requires an org admin.

## 4. Verified API contracts

### Confluence v2 `GET /wiki/api/v2/pages/{id}`
- Fields: `id`, `title`, `spaceId`, `ownerId` (nullable), `authorId`, `version.number` (int32), `version.createdAt` (ISO `YYYY-MM-DDTHH:mm:ss.sssZ`), `version.authorId`, `_links.webui`.
- Errors: 404 covers both "not found" and "no permission".
- **Live:** created page at v1. Title-only `PUT` with `version.number = 2` gave live `version.number = 2` and a new `version.createdAt` (read ~185 ms). Unknown page id gave **404** (→ `MISSING` → `UNABLE_TO_VERIFY`).
- Caveat: a page created via `asApp()` is owned by the **app account** (`ownerId` = app user). Wave 2 seeding must create the SOP **asUser** so that `ownerId === judgeAccountId`.

### `jira:workflowValidator` function contract
- Payload (observed live keys): `issue {id,key}`, `configuration`, `modifiedFields`, `context {cloudId}`, `user {accountId}`, `transition {from{id}, to{id}}`.
- Return: `{ result: boolean, errorMessage?: string }`. When `result: false`, Jira returns HTTP 400 with `errorMessages: [errorMessage]` to REST callers.
- Inside the validator, `api.asUser().requestTeamworkGraph(...)` failed with `NEEDS_AUTHENTICATION_ERR` on app-initiated transitions. `api.asApp().requestJira` → 200.

### Workflow rule attach & inspection
- `GET /rest/api/3/workflows/capabilities?projectId&issueTypeId` lists our rule under `forgeRules`: `ruleKey: forge:expression-validator`, `id: ari:cloud:ecosystem::extension/<appId>/<envId>/static/tracegate-approve`. This is the same `ruleKey` for function-backed validators.
- **Attach is automatable:** `POST /rest/api/3/workflows/create` (validated first via `/workflows/create/validation`) with transition `validators: [{ ruleKey: 'forge:expression-validator', parameters: { key: <extension ARI>, config: '{}' } }]`, then `POST /rest/api/3/workflowscheme` + `PUT /rest/api/3/workflowscheme/project`. No manual Jira UI click was needed.
- **Inspection:** `GET /rest/api/3/workflow/rule/config?types=validator&workflowNames=...` returned the workflow with `validators: []`, so it does **not** list Forge function validators. Use `POST /rest/api/3/workflows` (`projectAndIssueTypes`) instead: it returns the transition's validators with `ruleKey` + `parameters.key` (verified). Spec R1.3 / design §5 / T18 should switch to this endpoint. (Historical: a negative transition probe was once planned as a backup. The shipped **Check approval gate** uses only this read-only inspection and never transitions an issue; see Current Status.)
- Environment ID is part of the extension ARI. Production and development need separate attachments.

### Teamwork Graph
- Raw `cypherQuery` is unavailable to new apps. Use curated fields or persisted queries.
- No curated field covers Jira work item → remote link / Confluence page (catalog: `jiraWorkItemHierarchy`, `jiraWorkItemDevelopmentArtifacts`, `confluencePageOwners`, ...).
- **Persisted query** registration: TWG Labs UI or `POST https://<site>/gateway/api/twg/cypher-queries` `{appId, name, cypher, paramsSchema}`. Requires an **app contributor user identity**. About 1 min propagation (`QUERY_NOT_FOUND` until then). Execute via `customQuery(queryKey, queryParams, first<=25)`. Only the owning app can execute it.
- Chosen traversal: `MATCH (item:JiraWorkItem {ari: $id})-[:jira_work_item_links_jira_work_item_remote_link]->(link:JiraWorkItemRemoteLink) RETURN link`. `JiraWorkItemRemoteLink` fields: `id`, `title`, `webUrl`, `relationship`.
- Execution errors arrive as **HTTP 200** with `data.customQuery = null` and `errors[].extensions.code`. These must map to `UNABLE_TO_VERIFY`.
- **Auth constraint:** TWG is **user-context only** ("Forge apps can't call the Teamwork Graph API as the app"). This conflicts with design §1, which assumes the validator runs the same TWG lookup. See §6.

## 5. Live Go/No-Go results

### Check B — `jira:workflowValidator` on a Company-managed project: **PASS**
- Project `TGS` (company-managed `software`, classic) with custom workflow `TraceGate Spike Workflow (TGS)`: `In Review (10001) --Approve(11)--> Approved (10022)`, `Reopen(21)` back.
- KVS spike ledger `{requiredRev: 4, evidenceRev: 3}` → `POST /issue/TGS-1/transitions {id:11}` → **HTTP 400** `"TraceGate: evidence is for Rev 3, but this change requires Rev 4."` Status stayed `In Review`.
- Set `evidenceRev: 4` → same transition → **HTTP 204**, status `Approved`.
- Reopen + Rev 3 → blocked again (twice).
- Validator latency (in-function, includes 1 KVS read, 2 diagnostic calls, 2 KVS writes): **cold 730 ms**, warm 389 / 279 / 197 ms. End-to-end blocked transition REST round trip 563–2268 ms (first call cold).
- Pending (human): the same block confirmed by clicking Approve in the Jira UI.

### Check A — TWG + Confluence + fail-closed: **PARTIAL**
- Confluence live metadata: **PASS** (§4).
- Title edit increments live version: **PASS** (v1 → v2, new `createdAt`).
- Missing page fails closed: **PASS** at the adapter level (404). Removed-link / removed-scope cases are reproduced in Wave 1 adapter tests T08/T09.
- Jira REST remote link resolution: **PASS** (`GET /issue/TGS-1/remotelink` returns the controlled link with page URL; page id parsable).
- TWG link resolution: **PENDING**. It needs (1) a human contributor to register the persisted query, and (2) a user-context call from the issue panel resolver (`probe`).

## 6. `linkMode` decision

**Locked: Hybrid `linkMode` (Wave 1).**

- `jira:issuePanel` and Rovo (`asUser`) resolve the SOP with `requestTeamworkGraph` and the persisted query `MATCH (item:JiraWorkItem {ari: $id})-[:jira_work_item_links_jira_work_item_remote_link]->(link:JiraWorkItemRemoteLink) RETURN link`. The query key comes from the `TWG_QUERY_KEY` environment variable. `SopLink.mode = 'TEAMWORK_GRAPH'`.
- The panel falls back to the Jira remote link **only** when the scenario is explicitly configured with `linkMode = 'JIRA_REMOTE_LINK_FALLBACK'`. In `TEAMWORK_GRAPH` scenarios, a Teamwork Graph failure is `UNABLE_TO_VERIFY`, never a silent fallback.
- `jira:workflowValidator` (`asApp`) cannot call Teamwork Graph. It resolves the same controlled Jira remote link (`SopLink.mode = 'JIRA_REMOTE_LINK_FALLBACK'`) plus live Confluence v2 metadata and requires the page id to equal `ledger.active.expectedPageId`. A mismatch, missing link or any error is `UNABLE_TO_VERIFY` (`allow: false`).
- Workflow validator attachment is inspected with `POST /rest/api/3/workflows` (`projectAndIssueTypes`) per section 4, with the negative transition probe as backup (`WorkflowCheckSource`).
- The seeder creates the Confluence SOP `asUser()` so `ownerId === judgeAccountId`.
- Contract additions: `EvalInput.surface` (`PANEL | VALIDATOR | ROVO`), `SetupModel.workflowSource`, `ScenarioState.seedRequest`, `PanelModel.scenarioNote`.
- The persisted-query live probe (TWG link resolution from the panel) is still pending a human contributor registering the query.

## 7. Dev-site resources created by the spike (for cleanup)

Developer Space `tracegate`, app `tracegate` (envs: development/staging/production), Jira project `TGS` (id 10201), workflow `TraceGate Spike Workflow (TGS)`, workflow scheme 10202, issue `TGS-1`, remote link 10102, Confluence page 3670017 (personal space), webtrigger `spike-trigger` (dev only), encrypted env var `SPIKE_TOKEN` (development).

## 8. Wave 2 verification (2026-12-20)

Sources: Atlassian Forge MCP (`search-forge-docs`, `get-api-required-scopes`, `fetch-api-operation`), the Rovo module reference pages, `forge lint` (clean) and `forge deploy -e development` (app version 2.2.0).

### Rovo manifest schema (verified, deployed)

- `app.rovo` (required once a manifest defines `rovo:skill` or `rovo:mcp`; enforced from 2027-01-05): `tag` (<= 8 chars), `description` (<= 100 chars), `keywords` (string list, combined length <= 50 chars). Ours: tag `tgate`, keywords `traceability`, `change-control`, `evidence`.
- `rovo:agent`: `key`, `name` (<= 30 chars), `prompt` (inline string or `resource:<resourceKey>;<relative path>`, Forge CLI >= 10.6), optional `description`, `conversationStarters[]`, `actions[]` (action keys), `skills[]` (skill keys), `followUpPrompt`, `icon`. We use `prompt: resource:rovo-assets;agent.md` with the resource `rovo-assets` pointing at the directory `src/rovo`.
- `rovo:skill` (Preview): `key`, `source.dir` (directory containing `SKILL.md`, name must equal the directory name, <= 55 chars, lowercase letters, digits, single hyphens), optional `dependencies.tools[]` (action keys of the same app; `SKILL.md` `allowed-tools` must list them). Executable scripts in the skill directory are not supported. The skill name is prefixed with `app.rovo.tag` at runtime (`tgate-review-change`).
- `action`: `key`, `name`, `function`, `actionVerb` (`GET | CREATE | UPDATE | DELETE | TRIGGER`), `description`, `inputs.<name>.{title,type,required,description}`. Input values are model-filled, so authorization never relies on them; the work item and cloud id come from `payload.context` (`context.cloudId`, `context.jira.{issueId,issueKey,url}`). Automation-triggered agents do not invoke non-GET verbs; both TraceGate actions are `GET`.
- Manifest result: 2 actions (both `GET`), 1 skill, 1 agent, no write/approve/attest action exposed to Rovo. No new scopes were needed, so the existing installations stayed `Up-to-date` (no `--upgrade` required).

### Scopes for the new Wave 2 calls (all already declared)

| Call | Scope |
| :--- | :--- |
| `GET /rest/api/3/issuetype/project`, `GET /rest/api/3/project/{key}`, `POST /rest/api/3/search/jql` | `read:jira-work` |
| `PUT /rest/api/3/issue/{id}/properties/{key}` | `write:jira-work` |
| `GET /rest/api/3/statuses/search`, `GET /rest/api/3/workflows/search`, `POST /rest/api/3/workflowscheme`, `PUT /rest/api/3/workflowscheme/project` | `manage:jira-configuration` |
| `GET /wiki/api/v2/spaces`, `GET /wiki/api/v2/pages` | `read:space:confluence`, `read:page:confluence` |

`PUT /rest/api/3/workflowscheme/project` only works while the project has no issues, and only for company-managed (classic) projects. The seeder therefore creates the workflow scheme before any issue, and refuses team-managed projects (validators do not run there).

### Runtime facts used by the server

- `getAppContext()` (`@forge/api`) gives `appAri.appId` and `environmentAri.environmentId`, from which the seeder builds the validator extension ARI `ari:cloud:ecosystem::extension/<appId>/<envId>/static/tracegate-approve` at runtime, so the same code attaches the right validator in development, staging and production.
- UI resolvers stop at 25 s. The seeder works against a 17 s budget per invocation, persists after every step and returns `SEEDING`; Setup then calls `resume` automatically.
- KVS plain keys have no compare-and-set (conditions apply to entities only). The store uses `keyPolicy: FAIL_IF_EXISTS` for the first write and a read-then-write fence on `(generation, seq, phase, step)` for later writes. This narrows but does not eliminate a double-writer window; the pure lifecycle (`generation`, `expectedSeq`, `requestId`) and the validator's post-evaluation re-read cover the rest.

### linkMode at seed time

A new scenario is `TEAMWORK_GRAPH` only when the environment variable `TWG_QUERY_KEY` (persisted query key) is set; otherwise it is stored as `JIRA_REMOTE_LINK_FALLBACK` and Setup says so. The persisted query is still pending a human contributor (section 6), so the development site currently seeds in fallback mode and the Graph bonus claim stays unproven.

### Wave 2 status

- Deployed to development (`2.2.0`), `Up-to-date` in Jira and Confluence on the demo site.
- Throwaway `src/server/spike.ts` and the `spike-trigger` webtrigger module are removed. The development variable `SPIKE_TOKEN` is now unused and should be deleted (`forge variables unset SPIKE_TOKEN -e development`) before any production deploy.
- Not yet verified live (Task 2.3): the full judge loop on the site, the validator reading the judge-owned page as the app user (the invoking-user fallback exists if the app user cannot see it), reset latency on Atlassian, and Rovo answers in chat.

## 9. Wave 2.3 live verification (2026-12-20, development, app v2.7.0)

Source: `tmp/live-verification-report.md`. Site `one-atlas-h0r8q.atlassian.net`, change TGDEMO-1 (Rev 4 / DEMO-004), SOP page v9 to v11. The requested target was v2.6.0; the deploy reported 2.7.0, so these results describe 2.7.0. Keys, tokens and page bodies are omitted.

| Gate | Result | Evidence |
| :--- | :--- | :--- |
| Teamwork Graph activation | PASS | After reset the footer read `SOP linked via Teamwork Graph · generation 3`; a later reset kept it active at generation 4. No `UNABLE TO VERIFY` state. |
| Initial stale-evidence block | PASS | Native Approve rejected with the TraceGate evidence message; issue stayed `In Review`. Validator logged `primary: BLOCKED_STALE_VERIFICATION`. |
| Confluence title-edit trap | PASS | Title-only edit moved the SOP v9 to v10. Jira showed the new title and version, both Rev 3 blockers remained, and a second native Approve was blocked (`BLOCKED_STALE_VERIFICATION`). |
| Rev 4 resolution and approval | PASS | Rev 4 / DEMO-004 verification passed, owner impact review ("No change needed", rationale recorded) made the panel `READY TO APPROVE`, native Approve succeeded. Validator logged `{ result: true, primary: 'PASS' }`. |
| Reset | PARTIAL | `TRACEGATE_RESET_MS` 994 ms and 650 ms (both under the 2 s target). Same issue and SOP reused, SOP v10 to v11, both stale blockers restored, Teamwork Graph generation 4. Jira's top-level status pill still showed `Approved` until reload. Fixed in section 10 (not yet re-verified live). |
| Rovo Reviewer | PASS | `explain` returned the live Rev 4 stale-evidence explanation (verdict `BLOCKED_STALE_VERIFICATION`, SOP v11 versus review at v10). `draftRemediation` returned a verification-task draft with the verbatim draft key `<changeId>/4/4/verification`. No Jira issue was created. |
| Setup / approval-gate check (G2) | NOT RUN in the final pass | Covered earlier by the seed flow; re-run on a second site in Task 3.1. |

Unit tests at this point: `156/156` (Vitest). Validator events were read with `forge logs -e development`.

## 10. Wave 3 production deploy (2026-12-20)

- UI fix: after a successful `reset`, `IssuePanel.tsx` calls `view.refresh()` from `@forge/bridge` (best-effort, `try/catch`) so Jira's status pill reloads. Verified by build and typecheck only; live confirmation is pending.
- `npm test` 156/156, `npx tsc --noEmit` clean, `npm run build` OK, `forge lint` no issues.
- `TWG_QUERY_KEY` copied to the `production` environment (value not logged; 36 characters). The production variable list shows the key.
- `forge deploy -e production` succeeded (app version 2.0.0 in production; major versions are per environment). No production installation exists yet. Production needs the persisted Teamwork Graph query to be owned by this app ID (same app, so the key applies); verify on the second site.
- Still open: Forge Sharing link, cold install on a second site, validator attach on production (the seeder builds the production extension ARI at runtime), and the unused development variable `SPIKE_TOKEN`.

## 11. Cold second-site production verification (2026-12-20, production v3.2.0)

Source: `tmp/prod-verification-report.md`. Fresh second site `tracegate-prod-verify.atlassian.net`, installed via the external Forge Sharing link on both Jira and Confluence (`version 3`, `Up-to-date`). Unit tests: `199/199` (Vitest).

Cold-site testing caught one real platform requirement: on a fresh site where `In Review` and `Approved` do not yet exist, `POST /rest/api/3/workflows/create` requires UUID `statusReference` values for newly created statuses. Fixed in `v3.2.0` (`crypto.randomUUID()`), after which all production gates passed:

| Gate | Result | Production Evidence (`tracegate-prod-verify.atlassian.net`) |
| :--- | :--- | :--- |
| G1 — Teamwork Graph (prod) | PASS | Footer read `SOP linked via Teamwork Graph · generation 1` (and `generation 2` after reset). Persisted `TWG_QUERY_KEY` worked on a cold site without per-site registration. |
| G2 — Cold Setup & auto-attach | PASS | `Apps -> Your apps -> TraceGate Setup` reached `READY`, seeded `TGDEMO-1`, and confirmed `VALIDATOR ATTACHED checked through the Jira workflows API` via read-only `Check approval gate`. |
| G3 — Initial native block | PASS | Native Jira Approve rejected; status stayed `In Review`. Production log: `TRACEGATE_VALIDATOR_RESULT { result: false, primary: 'BLOCKED_STALE_VERIFICATION' }`. |
| G4 — Confluence title-edit trap | PASS | Title-only publish moved SOP to `v8`; panel refreshed cleanly without freezing; native Approve still blocked (`BLOCKED_STALE_VERIFICATION`). |
| G5 — Rev 4 verification, review & Approve | PASS | `DEMO-004` + Owner Impact Review (`No change needed`) switched panel to `READY TO APPROVE`; native Approve succeeded (`Approved`). Production log: `TRACEGATE_VALIDATOR_RESULT { result: true, primary: 'PASS' }`. |
| G6 — Instant Reset & `view.refresh()` | PASS | `TRACEGATE_RESET_MS 858` ms. Without a manual browser reload, Jira's top-level status pill flipped automatically from `Approved` back to `In Review`, and both Rev 3 blockers returned at `generation 2`. |
| G7 — Rovo Reviewer | **Unrun on `tracegate-prod-verify.atlassian.net`**; verified on dev (§9) | On `tracegate-prod-verify.atlassian.net` there was no Rovo chat control and the admin view listed no agents, so G7 was not run there. This observation is about that site only; it is not a claim about every Cloud Developer Bundle or about the exact redirect behaviour. Rovo Reviewer (`explain` + `draftRemediation` with verbatim `Draft key`) was verified on the Rovo-enabled dev site `one-atlas-h0r8q.atlassian.net`, dev v2.7.0 (§9). Read the table as **Production G1–G6 · Rovo-enabled dev G7**. |

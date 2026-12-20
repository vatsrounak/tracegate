# TraceGate

**Activity is not evidence.** A green test badge or a Confluence page "edited yesterday" tells you something happened. It does not tell you the work matches the requirement revision under approval. TraceGate is a native Jira approval gate that checks revision-bound evidence and blocks the `In Review -> Approved` transition until it matches.

> *"This test passed. Let me show you why it can't approve this change."*

TraceGate is presented as a team's **configured design-change control**, in the context of FDA's revised 21 CFR Part 820 (Quality Management System Regulation, QMSR, effective Feb 2, 2026, incorporating ISO 13485:2016). It does not confer regulatory clearance and does not prevent recalls.

## The demo scenario

- **Requirement Rev 3:** the exported device event log includes the event time.
- **Requirement Rev 4 (active change):** the export must also include the **UTC offset**.
- The linked test is green, but it ran against **Rev 3 / DEMO-003**.
- The linked Confluence SOP was reviewed for **Rev 3 at an older SOP version**. Editing its title only bumps the page version.

TraceGate requires two things for the active revision: a verification run bound to **Rev 4 / DEMO-004**, and an **owner impact review** of the live SOP version.

## Judge installation and setup (about 5 minutes, one Atlassian account)

Prerequisites: an Atlassian Cloud site with Jira and Confluence, and admin rights. Installing a Teamwork Graph app needs an org admin, which is normally the same person on a fresh site.

1. Open the Forge Sharing install link: **[INSERT FORGE SHARING LINK]**
2. Choose your site and install on **both Jira and Confluence**. Accept the permissions.
3. In Jira, open **Apps -> Your apps -> TraceGate Setup**.
4. Choose a Confluence space (the first one is preselected).
5. Click **Seed demo**. Setup creates a company-managed project with the TraceGate validator on `In Review -> Approved`, the change issue, and an SOP page owned by you. Wait until it shows **Ready**.
6. Open the seeded change issue from the Setup page.

Everything below runs with that single account. No second user is needed.

## 90-second walkthrough

1. **Initial block.** On the change issue, the TraceGate panel shows `BLOCKED`. Verification is `Passed - tested Rev 3 / DEMO-003 -> STALE FOR REV 4`. The SOP review is for Rev 3 at an older SOP version and is also stale. Click Jira's native **Approve**. Jira rejects it with a TraceGate message and the issue stays `In Review`.
2. **Title-edit trap.** Open the linked SOP in Confluence, change only the title, and publish. Back in Jira, the panel shows the new title and version, and both blockers remain. Click **Approve** again. It is still blocked.
3. **Rev 4 verification.** Click **Run Rev 4 Verification (DEMO-004)**. A deterministic exporter test checks the UTC offset (including `+05:30`) and passes. One blocker is left.
4. **Owner impact review.** Choose **No change needed** (or **Updated**), add a rationale, and submit. The reviewer is the SOP owner, which is you. The panel shows `READY TO APPROVE`.
5. **Native Approve.** Click **Approve** in Jira. The transition succeeds.
6. **Reset.** Click **Reset Scenario** and confirm. In under a second the issue returns to `In Review` and both blockers are back.
7. **Rovo.** Open the **TraceGate Reviewer** agent and ask:
   - `Why am I blocked from approving this change?`
   - `Draft a task for the missing verification`

   The agent explains the blocker and returns a draft with a draft key. It never creates issues, records evidence, or transitions anything.

## Architecture

- **Hybrid Teamwork Graph link.** The issue panel and Rovo resolve the SOP through `requestTeamworkGraph` with a persisted query (raw `cypherQuery` is unavailable to new apps). The workflow validator runs as the app, where Teamwork Graph is not available, so it reads the same controlled Jira remote link and live Confluence v2 metadata and requires the same page id.
- **Fail-closed.** Missing, empty, ambiguous, malformed, timed-out or permission-denied data from Teamwork Graph, Confluence, Jira or storage yields `UNABLE_TO_VERIFY` with `allow: false`. A cached positive result is never reused.
- **Pure deterministic core.** `src/core/` has no Forge, DOM, network or clock imports. Time and snapshots are passed in, so tests run in milliseconds. The panel, the workflow validator and Rovo all call one evaluation service. The panel's result is never an authorization token.
- **Single-document state.** One Forge KVS key per tenant holds scenario and ledger with `generation`, `seq` and `requestId` idempotency.
- **Instant reset.** Reset reuses the same issue, SOP page and Graph link. It publishes the baseline as the next Confluence version and bumps `generation`.
- **Read-only Rovo.** One agent, one skill and two `GET` actions (`explain`, `draftRemediation`). No LLM calls from Forge code and no external paid APIs. Auth is platform-managed, so no credentials expire during judging.

## Local commands

```bash
npm install
npm test            # Vitest, 156 tests
npx tsc --noEmit    # typecheck
npm run build       # Custom UI bundle into src/frontend/dist
forge lint          # manifest validation
```

Deploy: `forge deploy -e production`. Set `TWG_QUERY_KEY` (persisted Teamwork Graph query key) per environment with `forge variables set`. Without it the seeder falls back to the Jira remote link and the panel footer says so.

## Known limits

- The workflow validator only runs on **company-managed** Jira projects. Setup refuses team-managed projects.
- Forge workflow validators are a Preview module.
- Setup attaches the validator through Jira workflow APIs. If that fails on your site, Setup reports it, and you can add the `TraceGate` validator to `In Review -> Approved` by hand.

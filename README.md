# TraceGate

**Activity is not evidence.** A green test badge or a Confluence page "edited yesterday" tells you something happened. It does not tell you the work matches the requirement revision under approval. TraceGate is a native Jira approval gate that checks revision-bound evidence and blocks the `In Review -> Approved` transition until it matches.

> *"This test passed. Let me show you why it can't approve this change."*

**Demo video:** [Watch on YouTube](https://youtu.be/6fuY-fn4yc8)

TraceGate is presented as a team's **configured design-change control**, in the context of FDA's revised 21 CFR Part 820 (Quality Management System Regulation, QMSR, effective Feb 2, 2026, incorporating ISO 13485:2016). It does not confer regulatory clearance and does not prevent recalls.

## The demo scenario

- **Requirement Rev 3:** the exported device event log includes the event time.
- **Requirement Rev 4 (active change):** the export must also include the **UTC offset**.
- The linked test is green, but it ran against **Rev 3 / DEMO-003**.
- The linked Confluence SOP was reviewed for **Rev 3 at an older SOP version**. Editing its title only bumps the page version.

TraceGate requires two things for the active revision: a verification run bound to **Rev 4 / DEMO-004**, and an **owner impact review** of the live SOP version.

## Judge installation and setup (estimated 5 minutes, one Atlassian account)

**Verified status:** Production G1–G6 · Rovo-enabled dev G7. The gate, Graph link, title-edit trap, Rev 4 approval and reset were exercised on the production build. The Rovo agent was exercised only on a Rovo-enabled development site (G7); it was not run on the cold production site, which had no Rovo chat control.

Prerequisites: an Atlassian Cloud site with Jira and Confluence, and admin rights. Installing a Teamwork Graph app needs an org admin, which is normally the same person on a fresh site.

1. Open the Forge Sharing install link: [Install TraceGate (Jira + Confluence)](https://developer.atlassian.com/console/install/4133af81-6261-4d8d-a703-742e0a9ef2db?signature=AYABeLWJmj3VuMyGR%2BvdXgCgMrsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBaynK8xQil3gC6xKAJ0IlUQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJDUxh2jPCBahLrysAIBEIA7TU%2BdFeGy%2By3jOYHMBSGh3qQuNcecatXlK5INHAD2iSWxl%2BKb4O2k2M6w0YkwDF0ar12AUK8OoStpDYAAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFMToyRz%2BqQVOpXGuhF3IKEAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMDgtqtpGSeSgYcOZOAgEQgDvxxwkvz0e9zdr5qrA1wdeAwlYiyGRcEyQlbd18kVDWCYZmX2TE6R5%2BcRkjp2mUhRBwzazq4jw%2FV%2FTpFgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAT037AVS8E2XVvhK2jakXxsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy94uCIS%2FZB%2FZ4impcCARCAO%2BvrNCttVW%2F9u%2BJrSuOmtAIeHSuYjFx8Nf6wxluHGtXbbP8df6p4FzNXH5amPRHCSiwVEo9WBltFS0pyAgAAAAAMAAAQAAAAAAAAAAAAAAAAANh8eWgQzrRSpPHtg7egVhf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIfYC0SZKAiDLf8VXQgtQsrVRdkbZ%2F%2BugwBtZfsQP%2FDhk9ecTLe26y8BgBw0YSUzMP9aiMDm5gsXzTB3CziqDG%2F9uA%3D&product=confluence&product=jira)
2. Choose your site and install on **both Jira and Confluence**. Accept the permissions.
3. In Jira, open **Apps -> Your apps -> TraceGate Setup**.
4. Choose a Confluence space (the first one is preselected). Use an **unused demo project key** before you click Seed: the default `TGDEMO` must not already exist on the site. Setup refuses a key that belongs to another project.
5. Click **Seed demo**. Setup creates a company-managed project with the TraceGate validator on `In Review -> Approved`, the change issue, and an SOP page owned by you. Wait until it shows **Ready**.
6. Open the seeded change issue from the Setup page.

Everything below runs with that single account. No second user is needed.

## Walkthrough (estimated 90 seconds, not timed end to end)

1. **Initial block.** On the change issue, the TraceGate panel shows `BLOCKED`. Verification is `Passed - tested Rev 3 / DEMO-003 -> STALE FOR REV 4`. The SOP review is for Rev 3 at an older SOP version and is also stale. Click Jira's native **Approve**. Jira rejects it with a TraceGate message and the issue stays `In Review`.
2. **Title-edit trap.** Open the linked SOP in Confluence, change only the title, and publish. Back in Jira, press the panel's **Refresh** if the new title and version are not showing yet. Both blockers remain. Click **Approve** again. It is still blocked.
3. **Rev 4 verification.** Click **Run Rev 4 Verification (DEMO-004)**. A deterministic exporter test checks the UTC offset (including `+05:30`) and passes. One blocker is left.
4. **Owner impact review.** Choose **No change needed** (or **Updated**), add a rationale, and submit. The reviewer is the SOP owner, which is you. The panel shows `READY TO APPROVE`.
5. **Native Approve.** Click **Approve** in Jira. The transition succeeds.
6. **Reset.** Click **Reset Scenario** and confirm. The server logged 858 ms in one production run (not a click-to-screen measurement); the issue returns to `In Review` and both blockers are back.
7. **Rovo (Rovo-enabled sites only; verified on a Rovo-enabled dev site, not on the cold production site).** Open the **TraceGate Reviewer** agent on the change issue and ask:
   - `Why am I blocked from approving this change?`
   - `Draft a task for the missing SOP impact review` (or `Draft a task for the missing verification`)

   The agent explains the blocker and returns a text-only draft with a verbatim `Draft key: <key>`. It never creates issues, records evidence, or transitions anything.

## Architecture

- **Hybrid Teamwork Graph link.** The issue panel and Rovo resolve the SOP through `requestTeamworkGraph` with a persisted query (raw `cypherQuery` is unavailable to new apps). The workflow validator runs as the app, where Teamwork Graph is not available, so it reads the same controlled Jira remote link and live Confluence v2 metadata and requires the same page id.
- **Fail-closed.** Missing, empty, ambiguous, malformed, timed-out or permission-denied data from Teamwork Graph, Confluence, Jira or storage yields `UNABLE_TO_VERIFY` with `allow: false`. The SOP link must be an HTTPS link on the site's own Confluence host with the expected page id, and the Jira requirement text must equal the ledger's. A cached positive result is never reused.
- **Pure deterministic core.** `src/core/` has no Forge, DOM, network or clock imports. Time and snapshots are passed in, so tests run in milliseconds. The panel, the workflow validator and Rovo all call one evaluation service. The panel's result is never an authorization token.
- **Single-document state.** One Forge KVS key per tenant holds scenario and ledger with `generation`, `seq` and `requestId` idempotency.
- **Instant reset.** Reset reuses the same issue, SOP page and Graph link. It publishes the baseline as the next Confluence version and bumps `generation`.
- **Read-only Rovo.** One agent, one skill and two `GET` actions (`explain`, `draftRemediation`). No LLM calls from Forge code and no external paid APIs. Auth is platform-managed, so no credentials expire during judging.

## Local commands

```bash
npm install
npm test            # Vitest
npx tsc --noEmit    # typecheck
npm run build       # Custom UI bundle into src/frontend/dist
forge lint          # manifest validation
```

Deploy: `forge deploy -e production`. Set `TWG_QUERY_KEY` (persisted Teamwork Graph query key) per environment with `forge variables set`. Without it the seeder falls back to the Jira remote link and the panel footer says so.

## Known limits

- The workflow validator only runs on **company-managed** Jira projects. Setup refuses team-managed projects.
- Forge workflow validators are a Preview module.
- Setup attaches the validator through Jira workflow APIs. If that fails on your site, Setup reports it, and you can add the `TraceGate` validator to `In Review -> Approved` by hand.

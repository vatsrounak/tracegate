# TraceGate: Devpost submission

**Category:** Apps for Specialized Industries
**Bonuses:** Best apps with Teamwork Graph integration; Best Agents (Rovo / Assignable agents)
**Install:** [Install TraceGate (Jira + Confluence)](https://developer.atlassian.com/console/install/4133af81-6261-4d8d-a703-742e0a9ef2db?signature=AYABeLWJmj3VuMyGR%2BvdXgCgMrsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBaynK8xQil3gC6xKAJ0IlUQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJDUxh2jPCBahLrysAIBEIA7TU%2BdFeGy%2By3jOYHMBSGh3qQuNcecatXlK5INHAD2iSWxl%2BKb4O2k2M6w0YkwDF0ar12AUK8OoStpDYAAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFMToyRz%2BqQVOpXGuhF3IKEAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMDgtqtpGSeSgYcOZOAgEQgDvxxwkvz0e9zdr5qrA1wdeAwlYiyGRcEyQlbd18kVDWCYZmX2TE6R5%2BcRkjp2mUhRBwzazq4jw%2FV%2FTpFgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAT037AVS8E2XVvhK2jakXxsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy94uCIS%2FZB%2FZ4impcCARCAO%2BvrNCttVW%2F9u%2BJrSuOmtAIeHSuYjFx8Nf6wxluHGtXbbP8df6p4FzNXH5amPRHCSiwVEo9WBltFS0pyAgAAAAAMAAAQAAAAAAAAAAAAAAAAANh8eWgQzrRSpPHtg7egVhf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIfYC0SZKAiDLf8VXQgtQsrVRdkbZ%2F%2BugwBtZfsQP%2FDhk9ecTLe26y8BgBw0YSUzMP9aiMDm5gsXzTB3CziqDG%2F9uA%3D&product=confluence&product=jira) · **Video:** [INSERT YOUTUBE LINK] · **Setup:** see `README.md`

## Inspiration

Teams approve unsafe changes because Jira and Confluence show recent activity, not revision-bound evidence. A green test badge may belong to the previous requirement revision. A procedure page "edited yesterday" may have had only its title changed. In regulated medical device work, where design changes are controlled, that gap matters. We built TraceGate to separate activity from evidence.

## What it does

TraceGate puts a gate on Jira's native `In Review -> Approved` transition. The demo change is a device event log export that must now include the UTC offset (Rev 4). The linked test is green but ran against Rev 3. The linked Confluence SOP was reviewed at an older version.

- The panel shows both blockers beside the live Confluence version and timestamp.
- Editing the SOP title raises the page version but does not clear the blocker. Jira still rejects Approve.
- The reviewer runs a deterministic Rev 4 verification (DEMO-004, UTC offset including `+05:30`) and the SOP owner records an impact review for the live version.
- Native Approve then succeeds. Reset restores the blocked state in under a second (858 ms on a cold production site, automatically refreshing Jira's status pill from `Approved` back to `In Review`).
- A Rovo agent, TraceGate Reviewer, explains the block and drafts remediation tasks. It is read-only.

One Atlassian account can run the whole loop.

## How we built it

- Forge with a Custom UI (React/Vite) issue panel, a setup page, and a `jira:workflowValidator`.
- **Teamwork Graph:** the panel and Rovo resolve the SOP through `requestTeamworkGraph` with a persisted query, since raw `cypherQuery` is closed to new apps. The validator runs as the app and cannot call Teamwork Graph, so it reads the same Jira remote link and live Confluence metadata and requires the same page id.
- **Pure core:** a deterministic TypeScript evaluator with no Forge, network or clock access. The panel, validator and Rovo share one evaluation service.
- **Rovo:** `rovo:agent`, `rovo:skill` and two `GET` actions (`explain`, `draftRemediation`).
- **State:** one Forge KVS document per tenant with generation, sequence and request-id idempotency.
- No Forge LLMs, no external paid APIs, no expiring credentials.
- 199 unit tests. Verified live on both a Rovo-enabled dev site and a cold second site installed via the production Forge Sharing link (Setup auto-attach, Teamwork Graph link resolution, initial block, title-edit trap, Rev 4 approval, and sub-second reset with automatic status refresh).

## Challenges

- Teamwork Graph is user-context only, so the app-context validator cannot use it. We split resolution by surface and kept fail-closed behavior on both.
- A missing Teamwork Graph scope returns empty rows instead of an error. We treat empty or ambiguous results as `UNABLE_TO_VERIFY`.
- Validator payloads arrived with numeric ids and varying context, which caused `BAD_PAYLOAD` until we normalised decoding.
- On a brand-new site without pre-existing `In Review`/`Approved` statuses, `POST /rest/api/3/workflows/create` required UUID `statusReference` values — caught and fixed during cold second-site production testing.
- Reset had to be fast. Reusing the same issue, SOP page and Graph link avoided re-indexing, and calling `view.refresh()` after reset automatically flips Jira's status pill back to `In Review` (verified live on production v3.2.0 at 858 ms).

## What we're proud of

- A gate that survives the "title edit" shortcut and says why in Jira's own error message.
- Fail-closed behavior everywhere, with no cached passes.
- A one-account demo, a sub-second reset, and a read-only Rovo agent.

## Honest scope

- TraceGate is a team's configured design-change control, contextualized by FDA 21 CFR Part 820 (QMSR, effective Feb 2, 2026, incorporating ISO 13485:2016). It does not provide regulatory clearance or prevent recalls.
- The verification run is a deterministic demo exporter, not a connection to a real test system.
- Workflow validators run only on company-managed Jira projects, and the module is Preview.
- The Teamwork Graph link covers the panel and Rovo. The validator uses the Jira remote link.

---

# Demo video script (target 3:45 to 4:00, under 5:00)

| Time | Screen | Voiceover |
| :--- | :--- | :--- |
| 0:00 to 0:10 | Jira change issue, TraceGate panel, green test badge in view | "This test passed. Let me show you why it can't approve this change." |
| 0:10 to 0:35 | Zoom on the Rev 4 requirement text (UTC offset), then the evidence row `Passed, Rev 3 / DEMO-003 -> STALE FOR REV 4` | "The change is Rev 4: exports must include the UTC offset. The green test ran against Rev 3. That is activity, not evidence." |
| 0:35 to 0:55 | SOP row showing SOP version, "heading corrected yesterday", and the Rev 3 review marked stale | "The procedure was touched recently, but its last impact review is for Rev 3 and an older version." |
| 0:55 to 1:15 | Click native Approve. Toast appears. Status stays In Review | "Jira's own Approve button. TraceGate's validator rejects it and names the reason." |
| 1:15 to 1:50 | Open the Confluence SOP, edit the title only, publish. Return to Jira: new title and version, blockers remain. Click Approve again: blocked | "Now the trap. I change only the title. The version goes up and the blocker stays. A recent edit is not a review of this revision." |
| 1:50 to 2:20 | Click Run Rev 4 Verification. Panel shows `PASSED Rev 4 / DEMO-004`, one blocker left | "A deterministic run bound to Rev 4, build DEMO-004, checks the UTC offset, including plus five thirty." |
| 2:20 to 2:50 | Owner impact review form: No change needed, type rationale, submit. Panel shows `READY TO APPROVE` | "The SOP owner, which is me on this one-account site, records an impact review of the live version for Rev 4." |
| 2:50 to 3:05 | Click Approve. Status becomes Approved | "Same native button. Now it passes." |
| 3:05 to 3:20 | Click Reset Scenario, confirm. Panel returns to BLOCKED; status returns to In Review | "Reset takes under a second and reuses the same issue, page and graph link." |
| 3:20 to 3:40 | Open TraceGate Reviewer (best right after Rev 4 verification, or after Reset). Ask "Why am I blocked from approving this change?", then "Draft a task for the missing SOP impact review". Show the live SOP version and verbatim `Draft key` | "A read-only Rovo agent explains the block and drafts the follow-up with a deterministic draft key. It cannot approve, attest, or create issues." |
| 3:40 to 3:52 | Panel footer `SOP linked via Teamwork Graph`, then an architecture slide: Teamwork Graph (Jira-to-SOP link discovery), Confluence REST (live version/owner), fail-closed validator, pure core, read-only Rovo | "Teamwork Graph discovers the Jira-to-SOP link, Confluence supplies live version and owner metadata, and anything missing or unreadable fails closed. No LLM calls and no expiring keys." |
| 3:52 to 4:00 | Title card with install link and README | "TraceGate is a configured design-change control for regulated teams, not a clearance. Install it in five minutes from the link below." |

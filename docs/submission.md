# TraceGate: Devpost submission

**Category:** Apps for Specialized Industries
**Bonuses:** Best apps with Teamwork Graph integration; Best Agents (Rovo / Assignable agents)
**Install:** [Install TraceGate (Jira + Confluence)](https://developer.atlassian.com/console/install/4133af81-6261-4d8d-a703-742e0a9ef2db?signature=AYABeLWJmj3VuMyGR%2BvdXgCgMrsAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBaynK8xQil3gC6xKAJ0IlUQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJDUxh2jPCBahLrysAIBEIA7TU%2BdFeGy%2By3jOYHMBSGh3qQuNcecatXlK5INHAD2iSWxl%2BKb4O2k2M6w0YkwDF0ar12AUK8OoStpDYAAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFMToyRz%2BqQVOpXGuhF3IKEAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMDgtqtpGSeSgYcOZOAgEQgDvxxwkvz0e9zdr5qrA1wdeAwlYiyGRcEyQlbd18kVDWCYZmX2TE6R5%2BcRkjp2mUhRBwzazq4jw%2FV%2FTpFgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAT037AVS8E2XVvhK2jakXxsAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy94uCIS%2FZB%2FZ4impcCARCAO%2BvrNCttVW%2F9u%2BJrSuOmtAIeHSuYjFx8Nf6wxluHGtXbbP8df6p4FzNXH5amPRHCSiwVEo9WBltFS0pyAgAAAAAMAAAQAAAAAAAAAAAAAAAAANh8eWgQzrRSpPHtg7egVhf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIfYC0SZKAiDLf8VXQgtQsrVRdkbZ%2F%2BugwBtZfsQP%2FDhk9ecTLe26y8BgBw0YSUzMP9aiMDm5gsXzTB3CziqDG%2F9uA%3D&product=confluence&product=jira) · **Video:** [Watch on YouTube](https://youtu.be/6fuY-fn4yc8) · **Setup:** see `README.md`
**Verified status:** Production G1–G6 · Rovo-enabled dev G7 (the Rovo agent was exercised on a Rovo-enabled development site, not on the cold production site).

## Inspiration

Teams approve unsafe changes because Jira and Confluence show recent activity, not revision-bound evidence. A green test badge may belong to the previous requirement revision. A procedure page "edited yesterday" may have had only its title changed. In regulated medical device work, where design changes are controlled, that gap matters. We built TraceGate to separate activity from evidence.

## What it does

TraceGate puts a gate on Jira's native `In Review -> Approved` transition. The demo change is a device event log export that must now include the UTC offset (Rev 4). The linked test is green but ran against Rev 3. The linked Confluence SOP was reviewed at an older version.

- The panel shows both blockers beside the live Confluence version and timestamp.
- Editing the SOP title raises the page version but does not clear the blocker. Jira still rejects Approve.
- The reviewer runs a deterministic Rev 4 verification (DEMO-004, UTC offset including `+05:30`) and the SOP owner records an impact review for the live version.
- Native Approve then succeeds. Reset restores the blocked state (the server logged 858 ms in one production run) and the panel refreshes Jira's status pill from `Approved` back to `In Review`.
- A Rovo agent, TraceGate Reviewer, explains the block and drafts remediation tasks. It is read-only. It was verified on a Rovo-enabled development site (G7), not on the production site.

One Atlassian account can run the whole loop.

## How we built it

- Forge with a Custom UI (React/Vite) issue panel, a setup page, and a `jira:workflowValidator`.
- **Teamwork Graph:** the panel and Rovo resolve the SOP through `requestTeamworkGraph` with a persisted query, since raw `cypherQuery` is closed to new apps. The validator runs as the app and cannot call Teamwork Graph, so it reads the same Jira remote link and live Confluence metadata and requires the same page id.
- **Pure core:** a deterministic TypeScript evaluator with no Forge, network or clock access. The panel, validator and Rovo share one evaluation service.
- **Rovo:** `rovo:agent`, `rovo:skill` and two `GET` actions (`explain`, `draftRemediation`).
- **State:** one Forge KVS document per tenant with generation, sequence and request-id idempotency.
- The Forge code makes no LLM calls, uses no external paid APIs, and uses no expiring credentials.
- 225 unit tests. Production G1–G6 were verified on a cold second site installed via the production Forge Sharing link (Setup auto-attach, Teamwork Graph link resolution, initial block, title-edit trap, Rev 4 approval, and reset with automatic status refresh). Rovo G7 was verified on a Rovo-enabled development site only.

## Challenges

- Teamwork Graph is user-context only, so the app-context validator cannot use it. We split resolution by surface and kept fail-closed behavior on both.
- A missing Teamwork Graph scope returns empty rows instead of an error. We treat empty or ambiguous results as `UNABLE_TO_VERIFY`.
- Validator payloads arrived with numeric ids and varying context, which caused `BAD_PAYLOAD` until we normalised decoding.
- On a brand-new site without pre-existing `In Review`/`Approved` statuses, `POST /rest/api/3/workflows/create` required UUID `statusReference` values — caught and fixed during cold second-site production testing.
- Reset had to be fast. Reusing the same issue, SOP page and Graph link avoided re-indexing, and calling `view.refresh()` after reset automatically flips Jira's status pill back to `In Review` (the server logged 858 ms in one production run).

## What we're proud of

- A gate that survives the "title edit" shortcut and says why in Jira's own error message.
- Fail-closed at the boundaries we check: an unreadable, empty, ambiguous or mismatched Jira requirement, Teamwork Graph or Jira link, Confluence page, or stored ledger returns `UNABLE_TO_VERIFY`. The link must be HTTPS on the site's own Confluence host, and the requirement text must match. No cached passes.
- A one-account demo, a fast reset, and a read-only Rovo agent.

## Honest scope

- TraceGate is a team's configured design-change control, contextualized by FDA 21 CFR Part 820 (QMSR, effective Feb 2, 2026, incorporating ISO 13485:2016). It does not provide regulatory clearance or prevent recalls.
- The verification run is a deterministic demo exporter, not a connection to a real test system.
- Workflow validators run only on company-managed Jira projects, and the module is Preview.
- The Teamwork Graph link covers the panel and Rovo. The validator uses the Jira remote link.
- Setup needs an unused demo project key. It refuses a key that already belongs to another project.
- Setup and walkthrough durations in the docs are estimates, not a timed end-to-end run.

---

# Demo video script (seven beats, target 3:55, under 5:00)

Keep the issue key and native Jira status readable. Use the versions and generation actually on screen in the take. After publishing the title edit, press the panel's **Refresh** if needed. Record the Rovo insert separately on the Rovo-enabled site so chat latency does not set the cut.

| Time | Exact shot | Voiceover |
| :--- | :--- | :--- |
| 0:00 to 0:26 | Open on the change issue with the green Rev 3 badge beside the stale Rev 4 evidence. Cut briefly to the linked Requirement issue for the UTC-offset requirement text, then back. | "I'm reviewing an infusion-pump change. Across a clock change, our quality engineer needs the UTC offset on every exported event. This green run tested the previous build." |
| 0:26 to 0:52 | Flash Setup's `VALIDATOR ATTACHED · checked through the Jira workflows API`. Return to the stale verification and stale SOP review. Click Jira's native Approve and hold the toast and the `In Review` pill. | "The first refusal comes from Jira's workflow validator." |
| 0:52 to 1:27 | Open the linked SOP, change only the title, publish. Return, press Refresh, show the new title and version, the clean Graph footer, and the second native rejection. Optional overlay: `Jira work item -> remote link`. | "Teamwork Graph resolves this change's SOP link. Confluence supplies the current version and owner. Publishing a new title left the prior review stale." |
| 1:27 to 1:55 | Run **Rev 4 Verification (DEMO-004)**. Expand **What was checked**, zoom on the observed event containing `+05:30`, then hold the one remaining SOP blocker. | "The demo exporter checked the offset against the event's recorded instant. Verification is current. The owner still has a decision to make." |
| 1:55 to 2:31 | Label the insert **Rovo-enabled Forge demo site · seeded stale state**. Show that site's panel revision and live SOP version. Ask "Why am I blocked from approving this change?" then "Draft a task for the missing verification." Hold the returned `Draft key` and build. | "On our Rovo-enabled site, Reviewer reads the change and drafts the next task. A person takes the action." |
| 2:31 to 3:19 | Label the return **Production · after Rev 4 verification**. As the SOP owner choose **No change needed** with the rationale "The export step is unchanged. DEMO-004 now writes the offset automatically." Show Rev 4 and the current SOP version, `READY TO APPROVE`, then the same native button taking the change to Approved. | "Jira reads the controlled remote link and live Confluence metadata again at transition time." |
| 3:19 to 3:55 | Reset and confirm. Hold the uncut pill change back to `In Review`, both blockers, and the new generation. Caption "Production verification run · the server logged 858 ms in the v3.2.0 production verification run" (if the live take's `TRACEGATE_RESET_MS` log was captured during recording, use that logged number instead). Finish on the readable public README destination. | "Install on Jira and Confluence. An org admin can run the gate end to end with one account. The Forge code makes no LLM calls. This is a team-configured design-change control." |

**Captions to keep honest:** "Production G1–G6 · Rovo-enabled dev G7". The Rovo clip is labelled "Rovo-enabled Forge demo site" because the cold production site had no Rovo chat control.

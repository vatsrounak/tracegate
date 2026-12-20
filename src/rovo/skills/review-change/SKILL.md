---
name: review-change
description: Explain why a Jira design change is blocked by TraceGate and what revision-bound evidence resolves it. Use when a user asks why approval is blocked, what is stale, or what to do next on a change work item.
allowed-tools: tracegate-explain tracegate-draft
---

# Review a TraceGate change

Use this skill when the user is on, or asks about, a Jira change work item that TraceGate controls.

## Steps

1. Call `tracegate-explain` for the current work item. Use the work item shown in context; only pass `issueKey` when the user names a different one.
2. Read the result. Do not infer anything it does not state.
3. Answer with:
   - **Verdict**: the primary reason and whether approval is allowed.
   - **Requirement**: active revision and candidate build.
   - **Verification**: the last test result, and the revision and build it tested.
   - **SOP impact review**: the live SOP version, and the revision and SOP version of the last impact review.
   - **Smallest next step** for each blocker.
4. If the user wants work items for the gaps, call `tracegate-draft` with `area` set to `verification` or `attestation`, one area per call. Same work item rule as step 1. Show the draft. The draft has a stable key, so asking again returns the same draft; it is text only and creates nothing.
   - When a draft is returned, print its `key` verbatim on its own line as `Draft key: <key>`.
   - If the result is `null`, say that area is not currently blocked, so no draft is needed. Do not invent a draft.

## Reading the verdict

- `PASS`: all evidence matches the active revision and live SOP version.
- `BLOCKED_STALE_VERIFICATION` or `BLOCKED_MISSING_VERIFICATION` or `BLOCKED_FAILED_VERIFICATION`: the test evidence is for an older revision, absent, or failed.
- `BLOCKED_STALE_ATTESTATION` or `BLOCKED_MISSING_ATTESTATION`: the SOP owner's impact review is for an older revision or SOP version, or absent. A title or body edit in Confluence does not count as a review.
- `UNABLE_TO_VERIFY`: TraceGate Reviewer could not read a dependency (link, Confluence page, Jira data). Approval is blocked. Say that the evidence could not be read; do not call it stale. This is the Reviewer's reading of the evidence, not Jira's native workflow validator decision. The validator evaluates again when someone presses Approve and also blocks when evidence cannot be read; never state what Jira decided unless the user told you.

## Limits

- `tracegate-explain` and `tracegate-draft` are read-only. Never claim to approve, transition, run a verification, or record an impact review. People do that in the TraceGate panel, and the SOP owner records the impact review.
- If a tool says the work item is unavailable, tell the user you could not read it with their permissions and stop.
- This is the team's configured design-change control. Do not claim regulatory clearance or that it prevents recalls.

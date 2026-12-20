# Privacy Policy — TraceGate

**Effective Date:** December 20, 2026  
**Developer:** Rounak Vats  
**Contact:** rounakvats01@gmail.com

## 1. Overview

TraceGate is an Atlassian Forge application that enforces revision-bound verification and procedure (SOP) impact evidence on Jira approval transitions. TraceGate runs entirely on Atlassian's Forge infrastructure ("Runs on Atlassian") and does not transmit customer data to any external servers, databases, or third-party AI APIs.

## 2. Data Accessed and Processed

TraceGate accesses only the Atlassian Cloud data required to evaluate change-control evidence and run the seeded demo scenario, strictly within the scopes declared in `manifest.yml`:

- **Jira (`read:jira-work`, `write:jira-work`, `manage:jira-configuration`):** Reads and updates the seeded Change, Requirement and Verification work items, issue properties (`tracegate.revision`), remote links, and the configured `In Review -> Approved` workflow validator.
- **Confluence (`read:page:confluence`, `write:page:confluence`, `read:space:confluence`):** Reads live SOP page metadata (page ID, title, version number, version timestamp, and page owner account ID) and creates/updates the seeded demo SOP page during setup or reset.
- **Atlassian Teamwork Graph (`read:graph:issue:jira`, `read:graph:issue-remote-link:jira`):** Resolves the linked SOP for a Jira Change work item in the Issue Panel and Rovo Reviewer using Atlassian's native Teamwork Graph API.
- **Forge Storage (`storage:app`):** Stores the tenant-scoped scenario state and evidence ledger (verification run records, SOP impact attestations with the rationale text the reviewer typed, reviewer Atlassian account IDs, and timestamps) in Atlassian Forge Key-Value Storage (`tg1:<cloudId>:state`).
- **Rovo Agent (`TraceGate Reviewer`):** Operates strictly read-only (`GET` actions) to explain the current evidence verdict and generate text-only remediation drafts. It does not mutate Jira or Confluence data.

## 3. No External Egress or Third-Party Sharing

TraceGate declares **no external fetch permissions** in `manifest.yml`. All computation and storage occur inside Atlassian's cloud environment:

- No customer data leaves Atlassian Cloud.
- No external analytics, telemetry, advertising SDKs, or external LLM APIs are used.
- No personal data is sold, rented, or shared with third parties.

## 4. Logging

Runtime logs emitted to Forge are limited to non-sensitive diagnostic metadata: verdict codes, reason codes, reset timing, and, for failed setup calls, the setup step, the operation (HTTP method and path with numeric ids masked) and the HTTP status. Jira response bodies, issue descriptions, Confluence page content, rationales, and user names are not logged.

## 5. Data Retention and Deletion

- Verification runs and SOP impact reviews (including the rationale text) are stored in your site's isolated Forge Key-Value Storage while the app is installed. Each kind is capped on a rolling basis: only the newest 40 verification runs and the newest 40 SOP impact reviews are kept, and older records are dropped as new ones are recorded.
- Clicking **Reset Scenario** replaces the stored ledger: earlier verification runs and reviews are discarded and a new ledger with the seeded baseline records is written for the demo scenario.
- The seeded Jira project, the Change, Requirement and Verification work items, and the Confluence SOP page live in your own Atlassian site, not in TraceGate storage. Reset does not delete them, and uninstalling TraceGate does not remove them.
- Uninstalling TraceGate from your Atlassian site revokes all app access to Jira, Confluence, and Teamwork Graph. Under Atlassian's Forge hosted-storage lifecycle, storage for an uninstalled app is retained for 28 days and then removed.

## 6. Changes and Contact

Updates to this Privacy Policy will be published in this repository. For privacy questions or data inquiries, contact **rounakvats01@gmail.com**.

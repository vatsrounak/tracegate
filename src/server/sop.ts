/**
 * Seeded SOP content and Confluence page helpers used by the seeder and the instant reset.
 * Page bodies are written here only; they are never read back or logged.
 */
import { isNonEmptyString, isObject, requestJson, safeId, type HttpFn } from '../integrations/http';
import type { ID, Read } from '../shared/contracts';

export const SOP_BASE_TITLE = 'SOP-042 Device Event Log Export';
export const SCENARIO_NOTE = 'Scenario history: heading corrected yesterday';

/** Version at which the seeded SOP was last reviewed for Rev 3. */
export const BASELINE_REVIEWED_VERSION = 6;
/** Version of the seeded SOP after the heading-only fix. */
export const SEEDED_PAGE_VERSION = 7;

/**
 * Storage-format body for SOP version `v`. Versions 1..6 differ only by draft notes and carry the
 * misspelled heading; version 7 is the clean baseline that the instant reset publishes again.
 */
export function sopBody(v: number): string {
  const clean = v >= SEEDED_PAGE_VERSION;
  const heading = clean ? 'Procedure: Export the device event log' : 'Procedure: Exprot the device event log';
  const notes = clean ? '' : `<p>Draft note ${v}: wording reviewed.</p>`;
  return (
    '<h1>SOP-042 Device Event Log Export</h1>' +
    '<p>Controlled procedure for exporting the infusion pump event log for design review.</p>' +
    `<h2>${heading}</h2>` +
    '<ol>' +
    '<li>Connect the service interface and start the export.</li>' +
    '<li>Confirm every exported line carries the event time.</li>' +
    '<li>Archive the file with the build identifier.</li>' +
    '</ol>' +
    notes
  );
}

/** Pages in `spaceId` with exactly this title. `ok: true, value: null` when none exists. */
export async function findPageByTitle(http: HttpFn, spaceId: ID, title: string): Promise<Read<ID | null>> {
  const space = safeId(spaceId);
  if (!space || !/^\d+$/.test(space)) return { ok: false, cause: 'BAD_DATA' };
  const res = await requestJson(
    http,
    `/wiki/api/v2/pages?space-id=${space}&title=${encodeURIComponent(title)}&limit=5`,
    { headers: { Accept: 'application/json' } },
  );
  if (!res.ok) return res;
  const j = res.value.json;
  if (!isObject(j) || !Array.isArray(j.results)) return { ok: false, cause: 'BAD_DATA' };
  const ids = j.results
    .filter((r): r is Record<string, unknown> => isObject(r) && r.title === title && isNonEmptyString(r.id))
    .map((r) => String(r.id));
  if (ids.length > 1) return { ok: false, cause: 'AMBIGUOUS' };
  return { ok: true, value: ids[0] ?? null };
}

/**
 * Deterministic MedTech device event-log exporter fixture and an independent UTC-offset assertion.
 *
 * Requirement Rev 3 (DEMO-003): exported event log includes the event time.
 * Requirement Rev 4 (DEMO-004): exported event log also includes the UTC offset, so reviewers can
 * tell apart events recorded on either side of a clock change.
 *
 * The exporter and the assertion are written separately on purpose. The assertion never calls the
 * exporter's formatting code: it parses each exported line and recomputes the UTC instant from
 * local time minus the stated offset, then compares it with the fixture's true instant.
 *
 * Pure: no clock, no I/O.
 */

export type BuildId = 'DEMO-003' | 'DEMO-004';

export interface DeviceEvent {
  id: string;
  /** True instant, UTC, ISO with trailing Z. */
  instantUtc: string;
  /** Offset of the device's local clock at that instant, in minutes east of UTC. */
  offsetMinutes: number;
  code: string;
}

/**
 * Events recorded around the 2026-03-29 Europe/Berlin clock change (01:00 UTC), plus a half-hour
 * offset device (India, +05:30) and a negative half-hour offset device (Newfoundland, -02:30).
 */
export const FIXTURE_EVENTS: readonly DeviceEvent[] = [
  { id: 'EVT-1', instantUtc: '2026-03-29T00:30:00Z', offsetMinutes: 60, code: 'INFUSION_START' },
  { id: 'EVT-2', instantUtc: '2026-03-29T01:30:00Z', offsetMinutes: 120, code: 'INFUSION_RATE_CHANGE' },
  { id: 'EVT-3', instantUtc: '2026-03-29T03:30:00Z', offsetMinutes: 330, code: 'OCCLUSION_ALARM' },
  { id: 'EVT-4', instantUtc: '2026-03-29T04:00:00Z', offsetMinutes: -150, code: 'ALARM_CLEARED' },
];

/** Fault injection for tests and the demo runner. Production uses EXACT. */
export type OffsetMode = 'EXACT' | 'OMIT' | 'WRONG';

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function localStamp(instantUtc: string, offsetMinutes: number): string {
  const d = new Date(Date.parse(instantUtc) + offsetMinutes * 60_000);
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

/**
 * Export the device event log as lines `id,timestamp,code`.
 * DEMO-003 writes local event time only. DEMO-004 appends the UTC offset.
 */
export function exportEventLog(
  build: BuildId,
  events: readonly DeviceEvent[] = FIXTURE_EVENTS,
  mode: OffsetMode = 'EXACT',
): string[] {
  return events.map((e) => {
    const local = localStamp(e.instantUtc, e.offsetMinutes);
    let ts = local;
    if (build === 'DEMO-004' && mode !== 'OMIT') {
      const off = mode === 'WRONG' ? e.offsetMinutes + 60 : e.offsetMinutes;
      ts = `${local}${formatOffset(off)}`;
    }
    return `${e.id},${ts},${e.code}`;
  });
}

export interface OffsetAssertion {
  ok: boolean;
  /** Human-readable reasons, one per failing line. */
  failures: string[];
}

const LINE = /^([^,]+),(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|[+-]\d{2}:\d{2})?,([^,]+)$/;

/**
 * Independent assertion: every line must carry an explicit offset, and (local time - offset)
 * must equal the true instant of the matching fixture event.
 */
export function assertUtcOffsets(
  lines: readonly string[],
  events: readonly DeviceEvent[] = FIXTURE_EVENTS,
): OffsetAssertion {
  const failures: string[] = [];
  if (lines.length !== events.length) {
    failures.push(`expected ${events.length} events, got ${lines.length}`);
  }
  const byId = new Map(events.map((e) => [e.id, e]));
  for (const line of lines) {
    const m = LINE.exec(line);
    if (!m) {
      failures.push(`unparseable line: ${line.slice(0, 60)}`);
      continue;
    }
    const [, id, y, mo, d, h, mi, s, off] = m;
    const ev = byId.get(id!);
    if (!ev) {
      failures.push(`${id}: unknown event`);
      continue;
    }
    if (!off) {
      failures.push(`${id}: no UTC offset`);
      continue;
    }
    let offMin = 0;
    if (off !== 'Z') {
      const sign = off.startsWith('-') ? -1 : 1;
      offMin = sign * (Number(off.slice(1, 3)) * 60 + Number(off.slice(4, 6)));
    }
    const localAsUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    const impliedInstant = localAsUtc - offMin * 60_000;
    if (offMin !== ev.offsetMinutes || impliedInstant !== Date.parse(ev.instantUtc)) {
      failures.push(`${id}: offset ${off} does not match the recorded instant`);
    }
  }
  return { ok: failures.length === 0, failures };
}

export interface VerifyOutcome {
  result: 'PASS' | 'FAIL';
  expected: string;
  observed: string;
}

export const EXPECTED_SUMMARY =
  'Every exported event timestamp carries its exact UTC offset (e.g. 2026-03-29T03:30:00+02:00, 2026-03-29T09:00:00+05:30).';

const clip = (s: string, n = 256) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Run the exporter for `build` and assert it against Rev 4's requirement. */
export function runVerification(
  build: BuildId,
  mode: OffsetMode = 'EXACT',
  events: readonly DeviceEvent[] = FIXTURE_EVENTS,
): VerifyOutcome {
  const lines = exportEventLog(build, events, mode);
  const check = assertUtcOffsets(lines, events);
  const sample = lines.slice(0, 3).join(' | ');
  return {
    result: check.ok ? 'PASS' : 'FAIL',
    expected: clip(EXPECTED_SUMMARY),
    observed: clip(check.ok ? sample : `${check.failures[0]} ; ${sample}`),
  };
}

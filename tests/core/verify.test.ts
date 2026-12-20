import { describe, expect, it } from 'vitest';
import {
  FIXTURE_EVENTS,
  assertUtcOffsets,
  exportEventLog,
  runVerification,
  type DeviceEvent,
} from '../../src/core/verify';

describe('verify (T17)', () => {
  it('DEMO-003 exports event time only and fails the Rev 4 assertion', () => {
    const lines = exportEventLog('DEMO-003');
    expect(lines.every((l) => !/[+-]\d{2}:\d{2},|Z,/.test(l))).toBe(true);
    const r = runVerification('DEMO-003');
    expect(r.result).toBe('FAIL');
    expect(r.observed).toContain('no UTC offset');
  });

  it('DEMO-004 with exact offsets passes, including +05:30', () => {
    const lines = exportEventLog('DEMO-004');
    expect(lines).toContain('EVT-3,2026-03-29T09:00:00+05:30,OCCLUSION_ALARM');
    expect(lines).toContain('EVT-2,2026-03-29T03:30:00+02:00,INFUSION_RATE_CHANGE');
    expect(lines).toContain('EVT-4,2026-03-29T01:30:00-02:30,ALARM_CLEARED');
    expect(runVerification('DEMO-004').result).toBe('PASS');
  });

  it('omitted offset fails', () => {
    expect(runVerification('DEMO-004', 'OMIT').result).toBe('FAIL');
  });

  it('wrong offset fails', () => {
    const r = runVerification('DEMO-004', 'WRONG');
    expect(r.result).toBe('FAIL');
    expect(r.observed).toContain('does not match');
  });

  it('assertion is independent: an offset that is right in format but wrong for the instant fails', () => {
    const lines = exportEventLog('DEMO-004');
    const tampered = lines.map((l) => l.replace('+05:30', '+05:00'));
    expect(assertUtcOffsets(tampered).ok).toBe(false);
    // Local time shifted but offset left alone also fails.
    const shifted = lines.map((l) => l.replace('09:00:00+05:30', '08:00:00+05:30'));
    expect(assertUtcOffsets(shifted).ok).toBe(false);
  });

  it('rejects missing, extra, and unparseable lines', () => {
    const lines = exportEventLog('DEMO-004');
    expect(assertUtcOffsets(lines.slice(1)).ok).toBe(false);
    expect(assertUtcOffsets([...lines, 'EVT-9,2026-03-29T00:00:00Z,X']).ok).toBe(false);
    expect(assertUtcOffsets(['garbage']).ok).toBe(false);
  });

  it('handles the clock change: same local hour range, different offsets', () => {
    const lines = exportEventLog('DEMO-004');
    expect(lines[0]).toContain('+01:00');
    expect(lines[1]).toContain('+02:00');
  });

  it('is deterministic and clips samples to 256 chars', () => {
    expect(runVerification('DEMO-004')).toEqual(runVerification('DEMO-004'));
    const many: DeviceEvent[] = Array.from({ length: 40 }, (_, i) => ({ ...FIXTURE_EVENTS[0]!, id: `E${i}` }));
    const r = runVerification('DEMO-004', 'OMIT', many);
    expect(r.observed.length).toBeLessThanOrEqual(256);
    expect(r.expected.length).toBeLessThanOrEqual(256);
  });
});

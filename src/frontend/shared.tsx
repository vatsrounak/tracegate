import type { ReactNode } from 'react';
import type { LinkMode, UnknownCause } from '../shared/contracts';

import type { Tone } from './panel-logic';

export type { Tone };

const GLYPH: Record<Tone, string> = { ok: '✓', bad: '✕', warn: '!', neutral: '•' };

/** Badge: text always carries the meaning; the glyph and color only reinforce it. */
export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`badge badge-${tone}`}>
      <span aria-hidden="true" className="badge-glyph">
        {GLYPH[tone]}
      </span>
      {children}
    </span>
  );
}

export function formatInstant(iso: string | undefined): string {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatClock(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(undefined, { timeStyle: 'medium' });
}

export const causeLabel: Record<UnknownCause, string> = {
  ACCESS: 'access denied',
  MISSING: 'not found',
  EMPTY: 'no result',
  AMBIGUOUS: 'more than one match',
  PARTIAL: 'incomplete result',
  BAD_DATA: 'unreadable data',
  TIMEOUT: 'timed out',
  UPSTREAM: 'upstream error',
  SETUP: 'setup incomplete',
  CONFLICT: 'does not match',
};

export const linkModeLabel: Record<LinkMode, string> = {
  TEAMWORK_GRAPH: 'Teamwork Graph',
  JIRA_REMOTE_LINK_FALLBACK: 'Jira remote link (fallback)',
};

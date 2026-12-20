/** Controlled SOP link conventions shared by the Teamwork Graph and Jira remote link adapters. */

/** Jira remote link `relationship` value that marks the one controlled SOP link on a Change issue. */
export const SOP_LINK_RELATIONSHIP = 'TraceGate SOP';

/**
 * Extract the Confluence page id from a page URL. Only well-formed `https://` URLs are accepted;
 * non-HTTPS, malformed or non-page URLs return undefined.
 */
export function pageIdFromUrl(url: string): string | undefined {
  return parseSopUrl(url)?.pageId;
}

/**
 * Like `pageIdFromUrl`, but also returns the lower-case hostname so callers can bind the link to the
 * site's own Confluence host. URLs with embedded credentials or a non-default port are rejected.
 */
export function parseSopUrl(url: string): { pageId: string; host: string } | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.port) return undefined;
  const m = /\/pages\/(\d+)(?:[/?#]|$)/.exec(u.pathname) ?? /^\d+$/.exec(u.searchParams.get('pageId') ?? '');
  const pageId = m ? (m[1] ?? m[0]) : undefined;
  return pageId ? { pageId, host: u.hostname.toLowerCase() } : undefined;
}

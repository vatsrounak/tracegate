/** Controlled SOP link conventions shared by the Teamwork Graph and Jira remote link adapters. */

/** Jira remote link `relationship` value that marks the one controlled SOP link on a Change issue. */
export const SOP_LINK_RELATIONSHIP = 'TraceGate SOP';

/** Extract the Confluence page id from a page URL; undefined when it is not a page URL. */
export function pageIdFromUrl(url: string): string | undefined {
  const m = /\/pages\/(\d+)(?:[/?#]|$)/.exec(url) ?? /[?&]pageId=(\d+)(?:&|$)/.exec(url);
  return m?.[1];
}

/** Only the plain chord saves; with Shift it is the editor's strikethrough. */
export function isSaveShortcut(event: {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
}): boolean {
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's';
}

const COMMON_DOMAIN = /^(?:[a-z0-9-]+\.)+(?:com|cn|net|org|io|dev|app|ai|co|edu|gov|info|me|top|xyz)(?=$|[/?#:])/i;

/** An address typed without a scheme would otherwise be read as a path on this site. */
export function normalizeLink(input: string): string {
  const url = input.trim();
  if (/^(?:[a-z][a-z0-9+.-]*:|[/#.?])/i.test(url)) return url;
  if (/^[^\s@/]+@[^\s@/]+\.[a-z]{2,}$/i.test(url)) return `mailto:${url}`;
  return /^www\./i.test(url) || COMMON_DOMAIN.test(url) ? `https://${url}` : url;
}

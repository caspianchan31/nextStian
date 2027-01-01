export type ParsedRange = { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Reads one `Range: bytes=...` header against an object of `size` bytes (RFC 9110, section 14).
 * Returns `null` when the whole object should be sent: no header, a header that does not parse,
 * or several ranges. A range that starts past the end is unsatisfiable (416).
 */
export function parseRangeHeader(header: string | null | undefined, size: number): ParsedRange | null {
  if (!header) return null;
  const match = SINGLE_RANGE.exec(header.trim().replace(/\s+/g, ''));
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  if (rawStart.length > 16 || rawEnd.length > 16) return null;

  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'range', start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(rawStart);
  if (start >= size) return { kind: 'unsatisfiable' };
  const end = rawEnd === '' ? size - 1 : Number(rawEnd);
  if (end < start) return null;
  return { kind: 'range', start, end: Math.min(end, size - 1) };
}

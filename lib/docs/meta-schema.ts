import { z } from 'zod';
import { DocsError } from '../errors';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const PATH_SEGMENT_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const GROUP_SEGMENT_PATTERN = /^\([\p{L}\p{N}_][\p{L}\p{N}_ .:-]*\)$/u;
const SEPARATOR_PATTERN =
  /^(?:---|---(?:\[[^\]\u0000-\u001F\u007F]{1,60}\])?[^\u0000-\u001F\u007F]{1,120}---)$/u;
const LINK_ENTRY_PATTERN =
  /^(?:external:)?(?:\[([^\]\u0000-\u001F\u007F]{1,60})\])?\[([^\]\u0000-\u001F\u007F]{1,120})\]\(([^)\u0000-\u001F\u007F]{1,300})\)$/u;
const DANGEROUS_SCHEME_PATTERN = /^(?:javascript|data|vbscript):/i;
const EXTERNAL_PREFIX_PATTERN = /^(?:\s*external\s*:\s*)+/i;
const MAX_PAGES = 200;
const MAX_ENTRY_LENGTH = 500;

function isValidMetaPathSegment(segment: string): boolean {
  if (!segment || CONTROL_CHAR_PATTERN.test(segment)) return false;
  if (GROUP_SEGMENT_PATTERN.test(segment)) {
    const inner = segment.slice(1, -1);
    return inner.trim().length > 0 && !inner.includes('..') && !inner.endsWith('.');
  }
  return PATH_SEGMENT_PATTERN.test(segment) && !segment.endsWith('.') && !segment.includes('..');
}

function isValidRelativePagePath(value: string): boolean {
  if (!value || value.length > 200 || CONTROL_CHAR_PATTERN.test(value)) return false;
  const segments = value.split('/');
  return segments.every(isValidMetaPathSegment);
}

function isSafeMetaLinkUrl(rawUrl: string): boolean {
  if (!rawUrl || CONTROL_CHAR_PATTERN.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  const stripped = trimmed.replace(EXTERNAL_PREFIX_PATTERN, '').trim();
  if (!stripped) return false;

  const compactRaw = trimmed.replace(/\s+/g, '').toLowerCase();
  const compactStripped = stripped.replace(/\s+/g, '').toLowerCase();
  if (DANGEROUS_SCHEME_PATTERN.test(compactRaw) || DANGEROUS_SCHEME_PATTERN.test(compactStripped)) {
    return false;
  }

  // Site-relative paths (`/docs/...`, `/`) — disallow protocol-relative `//` and `/\`.
  if (stripped.startsWith('/')) {
    return !stripped.startsWith('//') && !stripped.startsWith('/\\') && !/\s/.test(stripped);
  }

  // In-page anchors (`#section`) and explicit relative paths (`./guide`, `../guide`).
  if (stripped.startsWith('#')) {
    return stripped.length > 1 && !/\s/.test(stripped);
  }
  if (stripped.startsWith('./') || stripped.startsWith('../')) {
    return !/\s/.test(stripped);
  }

  // External HTTP(S) links only.
  if (/^https?:\/\//i.test(stripped)) {
    if (/\s/.test(stripped)) return false;
    try {
      const parsed = new URL(stripped);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
    } catch {
      return false;
    }
  }

  return false;
}

function isValidMetaLinkEntry(entry: string): boolean {
  const match = LINK_ENTRY_PATTERN.exec(entry);
  if (!match) return false;
  const [, icon, label, url] = match;
  if (icon !== undefined && icon.trim().length === 0) return false;
  if (!label || label.trim().length === 0) return false;
  return isSafeMetaLinkUrl(url);
}

/**
 * Validates a single entry in folder `meta.json` `pages`.
 * Permits valid slugs/relative paths, `(group)` folder groups, Fumadocs wildcards
 * (`...`, `z...a`, `a...z`, `...dir`, `!item`), separators (`---`, `---Label---`,
 * `---[Icon]Label---`), and safe links (`[Title](https://...)`, `[Title](/docs/...)`,
 * `[Icon][Title](url)`, `external:[Title](url)`, `[Title](external:url)`).
 * Rejects dangerous schemes (`javascript:`, `data:`, `vbscript:`), bare URLs,
 * control characters, and NUL bytes.
 */
export function isValidMetaPageEntry(entry: string): boolean {
  if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_ENTRY_LENGTH) return false;
  if (CONTROL_CHAR_PATTERN.test(entry)) return false;
  if (entry === '...' || entry === 'z...a' || entry === 'a...z') return true;
  if (SEPARATOR_PATTERN.test(entry)) return true;
  if (isValidMetaLinkEntry(entry)) return true;
  if (entry.startsWith('...')) {
    return isValidRelativePagePath(entry.slice(3));
  }
  if (entry.startsWith('!')) {
    return isValidRelativePagePath(entry.slice(1));
  }
  return isValidRelativePagePath(entry);
}

const safeMetaString = (field: string, maxLength: number) =>
  z
    .string()
    .max(maxLength, `meta.${field} must be at most ${maxLength} characters`)
    .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
      message: `meta.${field} must not contain NUL bytes or ASCII control characters`,
    });

export const MetaPageEntrySchema = z.string().refine(isValidMetaPageEntry, {
  message:
    'pages entries must be valid slugs/(group) paths, "...", "z...a", "...dir", "!item", "---Separator---", or safe "[Title](url)" links',
});

export const FolderMetaSchema = z
  .object({
    title: safeMetaString('title', 200).optional(),
    description: safeMetaString('description', 500).optional(),
    icon: safeMetaString('icon', 100).optional(),
    root: z.union([z.boolean(), safeMetaString('root', 200)]).optional(),
    defaultOpen: z.boolean().optional(),
    collapsible: z.boolean().optional(),
    pages: z.array(MetaPageEntrySchema).max(MAX_PAGES).optional(),
  })
  .strict();

export type FolderMetaData = z.infer<typeof FolderMetaSchema>;

/**
 * Strictly validates folder metadata before persistence.
 * Throws `DocsError('bad_request', ...)` (400) on any invalid field or unsafe `pages` entry.
 */
export function validateFolderMeta(raw: unknown): FolderMetaData {
  const parsed = FolderMetaSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathPrefix = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    throw new DocsError(
      'bad_request',
      `Invalid folder metadata: ${pathPrefix}${issue?.message ?? 'schema mismatch'}`,
    );
  }
  return parsed.data;
}

/**
 * Defensively sanitizes folder metadata read from storage.
 * Strips invalid types, unknown keys, NUL bytes, control characters, and disallowed `pages` entries,
 * following the exact same legality rules as `validateFolderMeta`.
 * Never throws so malformed rows in the database can never take down the site.
 */
export function sanitizeFolderMeta(raw: unknown): FolderMetaData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const input = raw as Record<string, unknown>;
  const out: FolderMetaData = {};

  if (typeof input.title === 'string' && !CONTROL_CHAR_PATTERN.test(input.title)) {
    out.title = input.title.slice(0, 200);
  }
  if (typeof input.description === 'string' && !CONTROL_CHAR_PATTERN.test(input.description)) {
    out.description = input.description.slice(0, 500);
  }
  if (typeof input.icon === 'string' && !CONTROL_CHAR_PATTERN.test(input.icon)) {
    out.icon = input.icon.slice(0, 100);
  }
  if (typeof input.root === 'boolean') {
    out.root = input.root;
  } else if (typeof input.root === 'string' && !CONTROL_CHAR_PATTERN.test(input.root)) {
    out.root = input.root.slice(0, 200);
  }
  if (typeof input.defaultOpen === 'boolean') {
    out.defaultOpen = input.defaultOpen;
  }
  if (typeof input.collapsible === 'boolean') {
    out.collapsible = input.collapsible;
  }
  if (Array.isArray(input.pages)) {
    const validPages: string[] = [];
    for (const entry of input.pages) {
      if (validPages.length >= MAX_PAGES) break;
      if (typeof entry === 'string' && isValidMetaPageEntry(entry)) {
        validPages.push(entry);
      }
    }
    // If all entries were invalid, omit `pages` instead of turning it into `[]` (which hides all docs).
    if (validPages.length > 0 || input.pages.length === 0) {
      out.pages = validPages;
    }
  }

  return out;
}

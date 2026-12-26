import { z } from 'zod';
import { DocsError } from '../errors';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const PATH_SEGMENT_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const SEPARATOR_PATTERN = /^---[^\u0000-\u001F\u007F[\]():\\]{0,60}---$/u;
const MAX_PAGES = 200;

function isValidRelativePagePath(value: string): boolean {
  if (!value || value.length > 200 || CONTROL_CHAR_PATTERN.test(value)) return false;
  const segments = value.split('/');
  return segments.every(
    (segment) =>
      PATH_SEGMENT_PATTERN.test(segment) &&
      !segment.endsWith('.') &&
      !segment.includes('..'),
  );
}

/**
 * Validates a single entry in folder `meta.json` `pages`.
 * Permits valid slugs/relative paths, separators (`---Label---`), and Fumadocs
 * wildcards (`...`, `z...a`, `a...z`, `...dir`, `!item`).
 * Rejects link injection (`[x](javascript:...)`, `http://...`), control characters, and NUL bytes.
 */
export function isValidMetaPageEntry(entry: string): boolean {
  if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) return false;
  if (CONTROL_CHAR_PATTERN.test(entry)) return false;
  if (entry === '...' || entry === 'z...a' || entry === 'a...z') return true;
  if (SEPARATOR_PATTERN.test(entry)) return true;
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
    .refine((value) => !value.includes('\0'), {
      message: `meta.${field} must not contain NUL bytes`,
    });

export const MetaPageEntrySchema = z.string().refine(isValidMetaPageEntry, {
  message:
    'pages entries must be valid slugs/relative paths, "...", "z...a", "...dir", "!item", or "---Separator---"',
});

export const FolderMetaSchema = z
  .object({
    title: safeMetaString('title', 200).optional(),
    description: safeMetaString('description', 500).optional(),
    icon: safeMetaString('icon', 100).optional(),
    root: z.boolean().optional(),
    defaultOpen: z.boolean().optional(),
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
 * Strips invalid types, unknown keys, NUL bytes, and disallowed `pages` entries.
 * Never throws so malformed rows in the database can never take down the site.
 */
export function sanitizeFolderMeta(raw: unknown): FolderMetaData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const input = raw as Record<string, unknown>;
  const out: FolderMetaData = {};

  if (typeof input.title === 'string' && !input.title.includes('\0')) {
    out.title = input.title.slice(0, 200);
  }
  if (typeof input.description === 'string' && !input.description.includes('\0')) {
    out.description = input.description.slice(0, 500);
  }
  if (typeof input.icon === 'string' && !input.icon.includes('\0')) {
    out.icon = input.icon.slice(0, 100);
  }
  if (typeof input.root === 'boolean') {
    out.root = input.root;
  }
  if (typeof input.defaultOpen === 'boolean') {
    out.defaultOpen = input.defaultOpen;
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

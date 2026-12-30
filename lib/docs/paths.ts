import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import {
  canAccessFolderInSpace,
  isPathAllowedInSpace,
  parseBoundPathPrefix,
  type ParsedPathPrefix,
} from '../auth/types';
import { DocsError } from '../errors';

export { canAccessFolderInSpace, isPathAllowedInSpace, parseBoundPathPrefix, type ParsedPathPrefix };

export const DOCS_PREFIX = 'content/docs';
export const DEFAULT_SPACE_SLUG = 'main' as const;

export function projectRoot(): string {
  return process.env.NEXTSTIAN_ROOT ? path.resolve(process.env.NEXTSTIAN_ROOT) : process.cwd();
}

export function docsDir(): string {
  return path.join(/* turbopackIgnore: true */ projectRoot(), 'content', 'docs');
}

export function dataDir(): string {
  if (process.env.NEXTSTIAN_DATA_DIR?.trim()) {
    return path.resolve(process.env.NEXTSTIAN_DATA_DIR.trim());
  }
  return path.join(/* turbopackIgnore: true */ projectRoot(), '.nextstian');
}

const segmentPattern = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const reservedWindowsName = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const unsafeControlOrBidiPattern = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

export function hasUnsafeControlOrBidiChars(input: string): boolean {
  return unsafeControlOrBidiPattern.test(input);
}

/**
 * Returns true when a normalized relative document path starts with `<spaceSlug>/`
 * (case-insensitive), indicating a potentially redundant space prefix.
 */
export function hasRepeatedSpacePrefix(docPath: string, spaceSlug: string): boolean {
  const slash = docPath.indexOf('/');
  if (slash <= 0) return false;
  return docPath.slice(0, slash).toLowerCase() === spaceSlug.toLowerCase();
}

export const RESERVED_SPACE_SLUGS: ReadonlySet<string> = new Set([
  'api',
  'edit',
  'keys',
  'playground',
  'spaces',
  'login',
  'setup',
  'invite',
  'llms.txt',
  'llms-full.txt',
  'docs',
  'admin',
  // Windows reserved device names
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

export const SPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;

function checkSegment(segment: string, input: string) {
  if (!segmentPattern.test(segment) || segment.endsWith('.') || reservedWindowsName.test(segment)) {
    throw new DocsError('bad_request', `Illegal path segment "${segment}" in "${input}"`);
  }
}

export function validateSpaceSlug(input: string): string {
  if (typeof input !== 'string') {
    throw new DocsError('bad_request', 'Space slug must be a string');
  }
  if (input.includes('\0')) {
    throw new DocsError('bad_request', 'Space slug must not contain NUL bytes');
  }
  if (!SPACE_SLUG_REGEX.test(input)) {
    throw new DocsError(
      'bad_request',
      `Invalid space slug "${input}": use 1-63 lowercase letters, digits, or hyphens starting with a letter or digit`,
    );
  }
  if (RESERVED_SPACE_SLUGS.has(input)) {
    throw new DocsError('bad_request', `Space slug "${input}" is reserved`);
  }
  return input;
}

export function normalizeSpaceSlug(input: string): string {
  if (typeof input !== 'string') {
    throw new DocsError('bad_request', 'Space slug must be a string');
  }
  if (input.includes('\0')) {
    throw new DocsError('bad_request', 'Space slug must not contain NUL bytes');
  }
  if (hasUnsafeControlOrBidiChars(input)) {
    throw new DocsError('bad_request', `Invalid space slug "${input}": contains illegal control characters`);
  }
  const slug = input.trim().toLowerCase();
  if (!SPACE_SLUG_REGEX.test(slug)) {
    throw new DocsError(
      'bad_request',
      `Invalid space slug "${input}": use 1-63 lowercase letters, digits, or hyphens`,
    );
  }
  return slug;
}

/** Splits a user supplied path into checked segments relative to content/docs. */
export function toSegments(input: string): string[] {
  if (typeof input !== 'string' || input.length > 240) {
    throw new DocsError('bad_request', 'Path must be a string of at most 240 characters');
  }
  if (
    input.includes('\\') ||
    input.includes('\0') ||
    input.includes('%') ||
    input.includes(':') ||
    hasUnsafeControlOrBidiChars(input)
  ) {
    throw new DocsError('bad_request', `Illegal character in path "${input}"`);
  }
  let value = input.normalize('NFC').replace(/^\/+|\/+$/g, '');
  if (value === DOCS_PREFIX) value = '';
  else if (value.startsWith(`${DOCS_PREFIX}/`)) value = value.slice(DOCS_PREFIX.length + 1);
  if (value === '') return [];
  const segments = value.split('/');
  for (const segment of segments) checkSegment(segment, input);
  return segments;
}

/** Canonical document path relative to a space root (or content/docs), always ending in .md or .mdx. */
export function normalizeDocPath(input: string): string {
  const segments = toSegments(input);
  if (segments.length === 0) throw new DocsError('bad_request', 'Document path is empty');
  const last = segments[segments.length - 1];
  if (/\.(md|mdx)$/i.test(last)) {
    segments[segments.length - 1] = last.replace(/\.(mdx?)$/i, (_, ext: string) => `.${ext.toLowerCase()}`);
  } else {
    if (/\.(json|js|ts|tsx|jsx)$/i.test(last)) {
      throw new DocsError('bad_request', 'Only .md and .mdx documents are addressable');
    }
    segments[segments.length - 1] = `${last}.mdx`;
  }
  return segments.join('/');
}

export function normalizeFolderPath(input: string): string {
  return toSegments(input).join('/');
}

/**
 * Prefix rules are stored relative to a space (or content/docs). `""` grants the whole tree,
 * `"mcp"` grants the folder `mcp/` and the document `mcp.mdx`.
 */
export function normalizePathPrefix(input: string): string {
  const trimmed = input.trim().replace(/\/?\*+$/, '');
  return toSegments(trimmed).join('/');
}

export function isWithinPrefixes(relativePath: string, prefixes: readonly string[]): boolean {
  const target = relativePath.normalize('NFC').replace(/^\/+|\/+$/g, '');
  return prefixes.some((rawRule) => {
    const rule = rawRule.normalize('NFC').trim().replace(/^\/+|\/+$/g, '').replace(/\/?\*+$/, '');
    if (rule === '') return true;
    if (target === rule || target.startsWith(`${rule}/`)) return true;
    return target === `${rule}.md` || target === `${rule}.mdx`;
  });
}

export interface ResolvedDocTarget {
  spaceSlug: string;
  path: string;
  /** True when the target space was explicitly named via `explicitSpace`, `main/...`, or `<visibleSpace>/...`. */
  matchedSpace: boolean;
  hasSlash: boolean;
  /** Leading path segment when `matchedSpace` is false and `hasSlash` is true. */
  firstSegment?: string;
}

/**
 * Resolves a document path with strict single-layer space stripping:
 * - When `explicitSpace` is provided, locks that space and keeps `input` intact (no stripping).
 * - Otherwise, strips at most ONE leading `main/` or `<visibleSpace>/` segment.
 */
export function resolveSpaceDocTarget(
  input: string,
  visibleSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
  explicitSpace?: string,
): ResolvedDocTarget {
  const trimmedExplicit = explicitSpace?.trim();
  if (trimmedExplicit) {
    const spaceSlug = normalizeSpaceSlug(trimmedExplicit);
    const docPath = normalizeDocPath(input);
    return {
      spaceSlug,
      path: docPath,
      matchedSpace: true,
      hasSlash: docPath.includes('/'),
    };
  }

  const segments = toSegments(input);
  if (segments.length === 0) throw new DocsError('bad_request', 'Document path is empty');

  const firstLower = segments[0].toLowerCase();
  const visible = new Set(visibleSpaces.map((s) => s.toLowerCase()));
  if (segments.length >= 2 && (firstLower === DEFAULT_SPACE_SLUG || visible.has(firstLower))) {
    const stripped = normalizeDocPath(segments.slice(1).join('/'));
    return {
      spaceSlug: firstLower,
      path: stripped,
      matchedSpace: true,
      hasSlash: true,
    };
  }

  const docPath = normalizeDocPath(segments.join('/'));
  return {
    spaceSlug: DEFAULT_SPACE_SLUG,
    path: docPath,
    matchedSpace: false,
    hasSlash: segments.length >= 2,
    firstSegment: segments.length >= 2 ? segments[0] : undefined,
  };
}

export interface ResolvedFolderTarget {
  spaceSlug: string;
  folder: string;
  matchedSpace: boolean;
  firstSegment?: string;
}

/**
 * Resolves a folder path with strict single-layer space stripping:
 * - When `explicitSpace` is provided, locks that space and keeps `input` intact.
 * - Otherwise, strips at most ONE leading `main` or `<visibleSpace>` segment.
 */
export function resolveSpaceFolderTarget(
  input: string,
  visibleSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
  explicitSpace?: string,
): ResolvedFolderTarget {
  const trimmedExplicit = explicitSpace?.trim();
  if (trimmedExplicit) {
    const spaceSlug = normalizeSpaceSlug(trimmedExplicit);
    return {
      spaceSlug,
      folder: normalizeFolderPath(input),
      matchedSpace: true,
    };
  }

  const segments = toSegments(input);
  if (segments.length === 0) {
    return {
      spaceSlug: DEFAULT_SPACE_SLUG,
      folder: '',
      matchedSpace: false,
    };
  }

  const firstLower = segments[0].toLowerCase();
  const visible = new Set(visibleSpaces.map((s) => s.toLowerCase()));
  if (firstLower === DEFAULT_SPACE_SLUG || visible.has(firstLower)) {
    return {
      spaceSlug: firstLower,
      folder: segments.slice(1).join('/'),
      matchedSpace: true,
    };
  }

  return {
    spaceSlug: DEFAULT_SPACE_SLUG,
    folder: segments.join('/'),
    matchedSpace: false,
    firstSegment: segments[0],
  };
}

/**
 * Resolves a space-aware document path.
 * Accepts both bare paths (`mcp/overview`, `content/docs/mcp/overview.mdx`)
 * and space-prefixed paths (`main/mcp/overview`, `main/mcp/overview.mdx`).
 */
export function parseSpaceDocPath(
  input: string,
  knownSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
): { spaceSlug: string; path: string } {
  const segments = toSegments(input);
  if (segments.length === 0) throw new DocsError('bad_request', 'Document path is empty');
  const known = new Set(knownSpaces.map((s) => s.toLowerCase()));
  const firstLower = segments[0].toLowerCase();
  if (segments.length >= 2 && known.has(firstLower)) {
    return {
      spaceSlug: firstLower,
      path: normalizeDocPath(segments.slice(1).join('/')),
    };
  }
  return {
    spaceSlug: DEFAULT_SPACE_SLUG,
    path: normalizeDocPath(segments.join('/')),
  };
}

/**
 * Resolves a space-aware folder path.
 * `""`, `"main"`, `"main/"` -> `{ spaceSlug: "main", folder: "" }`.
 * `"main/mcp"` or `"mcp"` -> `{ spaceSlug: "main", folder: "mcp" }`.
 */
export function parseSpaceFolderPath(
  input: string,
  knownSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
): { spaceSlug: string; folder: string } {
  const segments = toSegments(input);
  if (segments.length === 0) {
    return { spaceSlug: DEFAULT_SPACE_SLUG, folder: '' };
  }
  const known = new Set(knownSpaces.map((s) => s.toLowerCase()));
  const firstLower = segments[0].toLowerCase();
  if (known.has(firstLower)) {
    return {
      spaceSlug: firstLower,
      folder: segments.slice(1).join('/'),
    };
  }
  return {
    spaceSlug: DEFAULT_SPACE_SLUG,
    folder: segments.join('/'),
  };
}

/**
 * Checks whether a document at `(spaceSlug, relativePath)` is covered by a principal's `pathPrefixes`.
 * Supports both space-qualified prefixes (e.g. `main/mcp`, `main`) and legacy space-relative prefixes
 * (`""`, `mcp`) which apply to the default space `main` (or all spaces when `""`).
 */
export function isWithinSpacePrefixes(
  spaceSlug: string,
  relativePath: string,
  prefixes: readonly string[],
  knownSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
): boolean {
  const normalizedSpace = spaceSlug.toLowerCase();
  const target = relativePath.normalize('NFC').replace(/^\/+|\/+$/g, '');
  const known = new Set([...knownSpaces.map((s) => s.toLowerCase()), normalizedSpace]);
  return prefixes.some((rawRule) => {
    const rule = rawRule.normalize('NFC').trim().replace(/^\/+|\/+$/g, '').replace(/\/?\*+$/, '');
    if (rule === '') return true;
    const slash = rule.indexOf('/');
    const head = (slash === -1 ? rule : rule.slice(0, slash)).toLowerCase();
    if (known.has(head)) {
      if (head !== normalizedSpace) return false;
      const rest = slash === -1 ? '' : rule.slice(slash + 1);
      return isWithinPrefixes(target, [rest]);
    }
    if (normalizedSpace !== DEFAULT_SPACE_SLUG) return false;
    return isWithinPrefixes(target, [rule]);
  });
}

/**
 * Parses `/docs/[[...slug]]` route params into `(spaceSlug, docSlug, hasExplicitSpace)`.
 * Rejects any unsafe segments to prevent traversal.
 */
export function parseDocsRouteSlug(
  slug: readonly string[] | undefined,
  knownSpaces: readonly string[] = [DEFAULT_SPACE_SLUG],
): { spaceSlug: string; docSlug: string[]; hasExplicitSpace: boolean } {
  if (!slug || slug.length === 0) {
    return { spaceSlug: DEFAULT_SPACE_SLUG, docSlug: [], hasExplicitSpace: false };
  }
  const checked = slug.map((raw) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new DocsError('bad_request', `Invalid URL segment "${raw}"`);
    }
    const parts = toSegments(decoded);
    if (parts.length !== 1) {
      throw new DocsError('bad_request', `Illegal route segment "${raw}"`);
    }
    return parts[0];
  });

  const known = new Set(knownSpaces.map((s) => s.toLowerCase()));
  const firstLower = checked[0].toLowerCase();
  if (known.has(firstLower)) {
    return {
      spaceSlug: firstLower,
      docSlug: checked.slice(1),
      hasExplicitSpace: true,
    };
  }
  return {
    spaceSlug: DEFAULT_SPACE_SLUG,
    docSlug: checked,
    hasExplicitSpace: false,
  };
}

/** Absolute path inside content/docs; rejects links and names whose case differs from disk. */
export async function resolveInDocs(relativePath: string): Promise<string> {
  const root = docsDir();
  const absolute = path.resolve(/* turbopackIgnore: true */ root, relativePath);
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new DocsError('bad_request', `Path escapes ${DOCS_PREFIX}: ${relativePath}`);
  }
  const realRoot = await realpath(root);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    const parent = current;
    current = path.join(/* turbopackIgnore: true */ current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (!(await readdir(parent)).includes(segment)) {
      throw new DocsError('bad_request', `Path case does not match the file on disk: ${relativePath}`);
    }
    const real = await realpath(current);
    const fromRoot = path.relative(realRoot, real);
    if (info.isSymbolicLink() || fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) {
      throw new DocsError('bad_request', `Linked paths are not allowed: ${relativePath}`);
    }
  }
  return absolute;
}

/**
 * Space-aware document URL.
 * `spaceDocUrl('index.mdx')` -> `/docs/main`
 * `spaceDocUrl('mcp/overview.mdx')` -> `/docs/main/mcp/overview`
 */
export function spaceDocUrl(relativePath: string, spaceSlug: string = DEFAULT_SPACE_SLUG): string {
  const slug = normalizeSpaceSlug(spaceSlug);
  const slugs = relativePath
    .replace(/\.mdx?$/, '')
    .split('/')
    .filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment));
  if (slugs[slugs.length - 1] === 'index') slugs.pop();
  return ['/docs', slug, ...slugs.map((segment) => encodeURI(segment))].join('/');
}

/**
 * The part of a page URL after `/docs/<space>/`, lowercased. This is the key of an old-link redirect:
 * `Guides/Intro.mdx` -> `guides/intro`, `guides/index.mdx` -> `guides`, `index.mdx` -> `""`.
 */
export function redirectSlug(relativePath: string): string {
  const segments = relativePath
    .normalize('NFC')
    .replace(/\.mdx?$/i, '')
    .toLowerCase()
    .split('/')
    .filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment));
  if (segments[segments.length - 1] === 'index') segments.pop();
  return segments.join('/');
}

/** A readable file stem built from a page title. Always a legal path segment. */
export function slugifyTitle(title: string): string {
  const cleaned = title
    .normalize('NFKC')
    .replace(/\.mdx?\s*$/i, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-');
  const stem =
    Array.from(cleaned.replace(/^-+/, '')).slice(0, 60).join('').replace(/-+$/, '') || 'page';
  return stem.toLowerCase() === 'index' || reservedWindowsName.test(stem) ? `${stem}-page` : stem;
}

/**
 * Legacy helper: `mcp/overview.mdx` -> `/docs/mcp/overview` (or `/docs/<space>/mcp/overview` when `spaceSlug` is given).
 */
export function docUrl(relativePath: string, spaceSlug?: string): string {
  if (spaceSlug) return spaceDocUrl(relativePath, spaceSlug);
  const slugs = relativePath
    .replace(/\.mdx?$/, '')
    .split('/')
    .filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment));
  if (slugs[slugs.length - 1] === 'index') slugs.pop();
  return ['/docs', ...slugs.map((segment) => encodeURI(segment))].join('/');
}

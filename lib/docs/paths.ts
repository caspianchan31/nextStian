import path from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { DocsError } from '../errors';

export const DOCS_PREFIX = 'content/docs';

export function projectRoot(): string {
  return process.env.NEXTSTIAN_ROOT ? path.resolve(process.env.NEXTSTIAN_ROOT) : process.cwd();
}

export function docsDir(): string {
  return path.join(/* turbopackIgnore: true */ projectRoot(), 'content', 'docs');
}

export function dataDir(): string {
  return path.join(/* turbopackIgnore: true */ projectRoot(), '.nextstian');
}

const segmentPattern = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const reservedWindowsName = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function checkSegment(segment: string, input: string) {
  if (!segmentPattern.test(segment) || segment.endsWith('.') || reservedWindowsName.test(segment)) {
    throw new DocsError('bad_request', `Illegal path segment "${segment}" in "${input}"`);
  }
}

/** Splits a user supplied path into checked segments relative to content/docs. */
export function toSegments(input: string): string[] {
  if (typeof input !== 'string' || input.length > 240) {
    throw new DocsError('bad_request', 'Path must be a string of at most 240 characters');
  }
  if (input.includes('\\') || input.includes('\0') || input.includes('%') || input.includes(':')) {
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

/** Canonical document path relative to content/docs, always ending in .md or .mdx. */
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
 * Prefix rules are stored relative to content/docs. `""` grants the whole tree,
 * `"mcp"` grants the folder `mcp/` and the document `mcp.mdx`.
 */
export function normalizePathPrefix(input: string): string {
  const trimmed = input.trim().replace(/\/?\*+$/, '');
  return toSegments(trimmed).join('/');
}

export function isWithinPrefixes(relativePath: string, prefixes: string[]): boolean {
  const target = relativePath;
  return prefixes.some((rule) => {
    if (rule === '') return true;
    if (target === rule || target.startsWith(`${rule}/`)) return true;
    return target === `${rule}.md` || target === `${rule}.mdx`;
  });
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

/** `mcp/overview.mdx` -> `/docs/mcp/overview` */
export function docUrl(relativePath: string): string {
  const slugs = relativePath
    .replace(/\.mdx?$/, '')
    .split('/')
    .filter((segment) => !/^\(.+\)$/.test(segment));
  if (slugs[slugs.length - 1] === 'index') slugs.pop();
  return ['/docs', ...slugs.map((segment) => encodeURI(segment))].join('/');
}

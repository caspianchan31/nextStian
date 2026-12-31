import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { strToU8, unzipSync, zipSync, type UnzipFileInfo, type Zippable } from 'fflate';
import {
  canReadSpaceWithRole,
  canWriteSpaceWithRole,
  effectiveSpaceRole,
  isPathAllowedInSpace,
  isValidSpaceRole,
  SYSTEM_ACTOR,
  type ActorInfo,
  type Principal,
  type SpaceRole,
  type SpaceVisibility,
} from '../auth/types';
import { ensureDbReady, schema, type AppDb, type AppDbOrTx, type AppTx } from '../db';
import type { FolderMetaRow } from '../db/schema';
import { DocsError } from '../errors';
import {
  FolderMetaSchema,
  isValidMetaPageEntry,
  validateFolderMeta as validateCanonicalFolderMeta,
} from './meta-schema';
import {
  DEFAULT_SPACE_SLUG,
  normalizeDocPath,
  normalizeFolderPath,
  normalizeSpaceSlug,
} from './paths';
import { canReadPageChain, listPagePermissionsForSpace } from './page-permissions';

const NOT_FOUND_MESSAGE = 'Document or space not found';

async function getSpaceMemberRole(
  db: AppDbOrTx,
  principal: Principal,
  spaceId: string,
): Promise<SpaceRole | null> {
  if (principal.kind === 'anonymous') return null;
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(
      and(
        eq(schema.spaceMembers.spaceId, spaceId),
        eq(schema.spaceMembers.userId, principal.userId),
      ),
    )
    .limit(1);
  return row && isValidSpaceRole(row.role) ? row.role : null;
}

function isSpaceVisible(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility },
  memberRole: SpaceRole | null,
): boolean {
  if (principal.kind === 'anonymous') {
    return space.visibility === 'public';
  }
  if (principal.kind === 'user') {
    if (space.visibility === 'public' || space.visibility === 'internal') return true;
    return effectiveSpaceRole(principal.role, memberRole) !== null;
  }
  if (!principal.spaceIds.includes(space.id)) return false;
  if (space.visibility === 'public' || space.visibility === 'internal') return true;
  return effectiveSpaceRole(principal.userRole, memberRole) !== null;
}
import { contentSignature } from './signature';
import { validateDocument, type Frontmatter } from './validate';
import { ParseBudgetError } from './parse-budget';

export const MAX_ZIP_COMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB uncompressed total
export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per file
export const MAX_IMPORT_FILES = 2000;
export const MAX_ZIP_ENTRIES = 4000;
const MAX_META_BYTES = 256 * 1024; // 256 KiB per meta.json

export type ImportMode = 'merge' | 'replace' | 'skip-existing';

export interface ImportOptions {
  spaceSlug?: string;
  mode?: ImportMode;
  /** Must be explicitly `true` when `mode === 'replace'` to guard against accidental wipes. */
  confirmReplace?: boolean;
  /** Optional calling principal; when provided, enforces real-time space visibility (404) & admin scope (403). */
  principal?: Principal;
  actor?: ActorInfo;
  /** Optional DB handle (used internally by post-seed bootstrap to avoid re-entering ensureDbReady). */
  db?: AppDb;
  /**
   * Internal flag used by one-time starter bootstrap: locks the space row, skips if `seededAt`
   * is already set, and sets `spaces.seededAt` atomically inside the import transaction.
   */
  markSeeded?: boolean;
}

export interface ImportResult {
  spaceSlug: string;
  importedDocs: number;
  skippedDocs: number;
  importedMeta: number;
  errors: Array<{ path: string; message: string }>;
}

interface RawEntry {
  /** Normalized POSIX-style relative path from import root (e.g. `mcp/overview.mdx` or `meta.json`). */
  relPath: string;
  content: string;
}

interface ValidatedDocEntry {
  path: string;
  title: string;
  description: string;
  content: string;
  frontmatter: Frontmatter;
  contentHash: string;
}

interface ValidatedMetaEntry {
  folder: string;
  meta: Record<string, unknown>;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8LenientDecoder = new TextDecoder('utf-8', { fatal: false });
const latin1Decoder = new TextDecoder('latin1');

/** Recursively checks any string value or object key for embedded NUL (`\0`) bytes. */
export function containsNulByte(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some((item) => containsNulByte(item));
  if (value !== null && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key.includes('\0') || containsNulByte(val)) return true;
    }
  }
  return false;
}

export { FolderMetaSchema as folderMetaSchema, isValidMetaPageEntry };

/**
 * Validates `meta.json` using the single shared schema in `lib/docs/meta-schema.ts`
 * (aligned across `service.ts`, `source.ts`, `import-export.ts`, and `scripts/migrate-v01.ts`).
 */
export function validateFolderMeta(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DocsError('bad_request', 'meta.json must be a JSON object');
  }
  if (containsNulByte(raw)) {
    throw new DocsError('bad_request', 'meta.json contains NUL bytes');
  }
  return validateCanonicalFolderMeta(raw) as Record<string, unknown>;
}

function docStemLower(docPath: string): string {
  return docPath.replace(/\.(mdx|md)$/i, '').toLowerCase();
}

function getPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const folderLockKey = (spaceId: string, folder: string) => `${spaceId}\0${folder}`;

function ancestorEntriesForDoc(docPath: string): Array<{ folder: string; childName: string }> {
  const segments = docPath.replace(/\.mdx?$/i, '').split('/');
  const entries: Array<{ folder: string; childName: string }> = [];
  for (let depth = 0; depth < segments.length; depth += 1) {
    entries.push({
      folder: segments.slice(0, depth).join('/'),
      childName: segments[depth],
    });
  }
  return entries;
}

/**
 * Locks `(spaceId, folder)` rows in strict deterministic ascending lexicographical order
 * matching `lib/docs/service.ts` (`lockFolderMetaRowsTx`) so concurrent imports and
 * `move_doc` / `create_doc` / `reorder_tree` transactions cannot deadlock.
 */
async function lockFolderMetaRowsAscendingTx(
  tx: AppTx,
  spaceId: string,
  folders: Iterable<string>,
): Promise<Map<string, FolderMetaRow>> {
  const unique = Array.from(new Set(folders)).sort((a, b) =>
    folderLockKey(spaceId, a).localeCompare(folderLockKey(spaceId, b)),
  );
  const locked = new Map<string, FolderMetaRow>();
  for (const folder of unique) {
    const [row] = await tx
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, folder)))
      .for('update')
      .limit(1);
    if (row) locked.set(folder, row);
  }
  return locked;
}

function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function newDocId(): string {
  return `d_${randomBytes(8).toString('hex')}`;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isDocFileName(name: string): boolean {
  return /\.(md|mdx)$/i.test(name);
}

function isMetaFileName(name: string): boolean {
  return name.toLowerCase() === 'meta.json';
}

function formatOf(docPath: string): 'md' | 'mdx' {
  return docPath.endsWith('.md') ? 'md' : 'mdx';
}

function isIgnoredArchivePath(rawName: string): boolean {
  const parts = rawName.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts[0] === '__MACOSX') return true;
  if (parts.some((seg) => seg === '.git' || seg === 'node_modules')) return true;
  const base = parts[parts.length - 1];
  if (base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._')) return true;
  return false;
}

/**
 * Strictly validates a ZIP entry path against Zip-Slip path traversal,
 * Windows backslash separators, absolute paths, drive letters, NUL bytes,
 * control characters, and Unix symlink file modes.
 */
function assertSafeZipEntry(file: UnzipFileInfo): void {
  const name = file.name;
  const fail = (reason: string): never => {
    throw new DocsError('bad_request', `Unsafe ZIP entry "${name}": ${reason}`, {
      errors: [{ path: name, message: reason }],
    });
  };

  if (typeof name !== 'string' || name.length === 0) {
    fail('entry path is empty');
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    fail('contains NUL or control characters');
  }
  if (name.includes('\\')) {
    fail('backslashes are not allowed in ZIP paths');
  }
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    fail('absolute paths are not allowed');
  }

  // Reject Unix symlinks stored in ZIP external attributes (S_IFLNK = 0o120000).
  const unixMode = (file.attrs >>> 16) & 0o170000;
  if (unixMode === 0o120000) {
    fail('symbolic links are not allowed in ZIP archives');
  }

  const rawSegments = name.split('/');
  for (const seg of rawSegments) {
    if (seg === '..') {
      fail('path traversal ("..") is not allowed');
    }
  }

  const normalized = path.posix.normalize(name);
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    fail('path escapes archive root');
  }
}

/**
 * Strips a common wrapper prefix from ZIP entries when appropriate
 * (e.g. `content/docs/...`, `docs/...`, `nextstian-main-.../...`, or a single
 * outer repo directory containing nested folders and a root index/meta),
 * while preserving real single-folder exports for lossless roundtrips.
 */
function unwrapZipRootPrefix(entries: RawEntry[]): RawEntry[] {
  if (entries.length === 0) return entries;

  if (entries.every((entry) => entry.relPath.startsWith('content/docs/'))) {
    return entries.map((entry) => ({
      ...entry,
      relPath: entry.relPath.slice('content/docs/'.length),
    }));
  }

  const splitEntries = entries.map((entry) => ({
    entry,
    parts: entry.relPath.split('/'),
  }));

  if (!splitEntries.every((item) => item.parts.length >= 2)) {
    return entries;
  }

  const firstSegment = splitEntries[0].parts[0];
  if (!splitEntries.every((item) => item.parts[0] === firstSegment)) {
    return entries;
  }

  const lowerTop = firstSegment.toLowerCase();
  const isKnownWrapper =
    lowerTop === 'docs' || lowerTop.startsWith('nextstian-') || lowerTop.startsWith('nextstian_');
  const hasNestedSubdir = splitEntries.some((item) => item.parts.length >= 3);
  const hasWrapperRootMarker = splitEntries.some(
    (item) =>
      item.parts.length === 2 &&
      (item.parts[1].toLowerCase() === 'index.mdx' ||
        item.parts[1].toLowerCase() === 'index.md' ||
        item.parts[1].toLowerCase() === 'meta.json'),
  );

  if (isKnownWrapper || (hasNestedSubdir && hasWrapperRootMarker)) {
    const prefix = `${firstSegment}/`;
    return entries.map((entry) => ({
      ...entry,
      relPath: entry.relPath.slice(prefix.length),
    }));
  }

  return entries;
}

function validateImportMode(mode: ImportMode | undefined): ImportMode {
  const resolved = mode ?? 'merge';
  if (resolved !== 'merge' && resolved !== 'replace' && resolved !== 'skip-existing') {
    throw new DocsError(
      'bad_request',
      `Invalid import mode "${String(resolved)}": expected "merge", "replace", or "skip-existing"`,
    );
  }
  return resolved;
}

/**
 * Validates every candidate `.md`/`.mdx` and `meta.json` entry before touching the DB.
 * Any MDX security violation, invalid frontmatter, invalid JSON, or duplicate path is
 * recorded in `errors` and prevents unsafe content from being written.
 */
function validateEntries(rawEntries: RawEntry[]): {
  docs: ValidatedDocEntry[];
  metas: ValidatedMetaEntry[];
  errors: Array<{ path: string; message: string }>;
} {
  const docs: ValidatedDocEntry[] = [];
  const metas: ValidatedMetaEntry[] = [];
  const errors: Array<{ path: string; message: string }> = [];
  const seenDocPaths = new Map<string, string>();
  const seenDocStems = new Map<string, string>();
  const seenMetaFolders = new Set<string>();

  const sorted = [...rawEntries].sort((a, b) => a.relPath.localeCompare(b.relPath));

  for (const entry of sorted) {
    if (entry.relPath.includes('\0')) {
      errors.push({ path: entry.relPath.replace(/\0/g, '\\0'), message: 'Path contains NUL bytes' });
      continue;
    }

    const posixPath = entry.relPath.replace(/^\/+/, '');
    const parts = posixPath.split('/');
    const baseName = parts[parts.length - 1] ?? '';

    if (isMetaFileName(baseName)) {
      const folderRaw = parts.slice(0, -1).join('/');
      let folder: string;
      try {
        folder = normalizeFolderPath(folderRaw);
      } catch (error) {
        errors.push({ path: posixPath, message: (error as Error).message });
        continue;
      }

      if (Buffer.byteLength(entry.content, 'utf8') > MAX_META_BYTES) {
        errors.push({ path: posixPath, message: `meta.json exceeds ${MAX_META_BYTES / 1024} KiB limit` });
        continue;
      }
      if (entry.content.includes('\0')) {
        errors.push({ path: posixPath, message: 'meta.json contains NUL bytes' });
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(stripBom(entry.content));
      } catch (error) {
        errors.push({ path: posixPath, message: `Invalid JSON: ${(error as Error).message}` });
        continue;
      }

      let validatedMeta: Record<string, unknown>;
      try {
        validatedMeta = validateFolderMeta(parsed);
      } catch (error) {
        errors.push({ path: posixPath, message: (error as Error).message });
        continue;
      }

      if (seenMetaFolders.has(folder)) {
        errors.push({ path: posixPath, message: `Duplicate meta.json for folder "${folder || '/'}"` });
        continue;
      }
      seenMetaFolders.add(folder);
      metas.push({ folder, meta: validatedMeta });
      continue;
    }

    if (isDocFileName(baseName)) {
      let canonicalPath: string;
      try {
        canonicalPath = normalizeDocPath(posixPath);
      } catch (error) {
        errors.push({ path: posixPath, message: (error as Error).message });
        continue;
      }

      const lower = canonicalPath.toLowerCase();
      const duplicate = seenDocPaths.get(lower);
      if (duplicate) {
        errors.push({
          path: posixPath,
          message: `Duplicate document path (case-insensitive conflict with "${duplicate}")`,
        });
        continue;
      }

      const stem = docStemLower(canonicalPath);
      const stemDup = seenDocStems.get(stem);
      if (stemDup) {
        errors.push({
          path: posixPath,
          message: `Duplicate document stem "${stem}" (conflicts with "${stemDup}")`,
        });
        continue;
      }
      seenDocPaths.set(lower, canonicalPath);
      seenDocStems.set(stem, canonicalPath);

      const content = stripBom(entry.content);
      if (content.includes('\0')) {
        errors.push({ path: canonicalPath, message: 'Document contains NUL bytes' });
        continue;
      }

      try {
        const { data } = validateDocument(content, formatOf(canonicalPath));
        if (containsNulByte(data)) {
          errors.push({ path: canonicalPath, message: 'Document frontmatter contains NUL bytes' });
          continue;
        }
        docs.push({
          path: canonicalPath,
          title: data.title.trim(),
          description: typeof data.description === 'string' ? data.description : '',
          content,
          frontmatter: data,
          contentHash: hashContent(content),
        });
      } catch (error) {
        errors.push({ path: canonicalPath, message: (error as Error).message });
        /* One import gets one over-budget document; checking the rest could hold the server for hours. */
        if (error instanceof ParseBudgetError) break;
      }
    }
  }

  return { docs, metas, errors };
}

async function applyImport(
  rawEntries: RawEntry[],
  options: ImportOptions = {},
): Promise<ImportResult> {
  const spaceSlug = normalizeSpaceSlug(options.spaceSlug ?? DEFAULT_SPACE_SLUG);
  const mode = validateImportMode(options.mode);
  const actor = options.actor ?? options.principal?.actor ?? SYSTEM_ACTOR;

  if (mode === 'replace' && options.confirmReplace !== true) {
    throw new DocsError(
      'bad_request',
      'Replace mode requires explicit confirmation (confirmReplace: true)',
    );
  }

  const db = options.db ?? (await ensureDbReady());

  const spaceRows = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, spaceSlug))
    .limit(1);
  const space = spaceRows[0];
  if (!space) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  if (options.principal) {
    const memberRole = await getSpaceMemberRole(db, options.principal, space.id);
    if (!isSpaceVisible(options.principal, space, memberRole)) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    if (!canWriteSpaceWithRole(options.principal, space, 'admin', memberRole)) {
      throw new DocsError('forbidden', 'Space administrator permission required for import', {
        requiredScope: 'admin',
      });
    }
  }

  const { docs, metas, errors } = validateEntries(rawEntries);
  if (errors.length > 0) {
    return {
      spaceSlug,
      importedDocs: 0,
      skippedDocs: 0,
      importedMeta: 0,
      errors,
    };
  }

  if (mode === 'replace' && docs.length === 0) {
    throw new DocsError('bad_request', 'Cannot use replace mode with zero valid documents');
  }

  let importedDocs = 0;
  let skippedDocs = 0;
  let importedMeta = 0;

  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      let mutated = false;

      if (options.markSeeded) {
        const [lockedSpace] = await tx
          .select({ id: schema.spaces.id, seededAt: schema.spaces.seededAt })
          .from(schema.spaces)
          .where(eq(schema.spaces.id, space.id))
          .for('update')
          .limit(1);
        if (!lockedSpace || lockedSpace.seededAt !== null) {
          return;
        }
      } else {
        // Lock `spaces` row FOR NO KEY UPDATE before locking child tables (`documents`, `folder_meta`, `space_stats`)
        // to avoid lock-upgrade deadlocks when updating `spaces.version`, uphold global lock order,
        // and fail fast with 404 if the space was concurrently deleted.
        const [lockedSpace] = await tx
          .select({ id: schema.spaces.id })
          .from(schema.spaces)
          .where(eq(schema.spaces.id, space.id))
          .for('no key update')
          .limit(1);
        if (!lockedSpace) {
          throw new DocsError('not_found', NOT_FOUND_MESSAGE);
        }
      }

      // Lock all live documents in deterministic ascending path order to avoid revision
      // version races with concurrent online/MCP edits.
      const existingLiveDocs = await tx
        .select()
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
        .orderBy(asc(schema.documents.path))
        .for('update');

      if (options.markSeeded && existingLiveDocs.length > 0) {
        await tx
          .update(schema.spaces)
          .set({ seededAt: now, updatedAt: now })
          .where(and(eq(schema.spaces.id, space.id), isNull(schema.spaces.seededAt)));
        return;
      }

      const existingByLowerPath = new Map(
        existingLiveDocs.map((doc) => [doc.path.toLowerCase(), doc]),
      );
      const existingByLowerStem = new Map(
        existingLiveDocs.map((doc) => [docStemLower(doc.path), doc]),
      );

      // In merge / skip-existing modes, reject the entire batch if any incoming document
      // collides on stem (ignoring .md/.mdx extension) with a live document at another path.
      if (mode !== 'replace') {
        for (const doc of docs) {
          const stemConflict = existingByLowerStem.get(docStemLower(doc.path));
          if (stemConflict && stemConflict.path.toLowerCase() !== doc.path.toLowerCase()) {
            throw new DocsError(
              'already_exists',
              `Document stem conflict: "${doc.path}" conflicts with existing "${stemConflict.path}"`,
              {
                errors: [
                  {
                    path: doc.path,
                    message: `Conflicts with existing document "${stemConflict.path}" sharing the same stem`,
                  },
                ],
              },
            );
          }
        }
      }

      if (mode === 'replace') {
        const incomingLowerPaths = new Set(docs.map((doc) => doc.path.toLowerCase()));
        const removedIds = new Set(
          existingLiveDocs
            .filter((doc) => !incomingLowerPaths.has(doc.path.toLowerCase()))
            .map((doc) => doc.id),
        );
        const strandedChild = existingLiveDocs.find(
          (doc) => !removedIds.has(doc.id) && doc.parentId !== null && removedIds.has(doc.parentId),
        );
        if (strandedChild) {
          throw new DocsError(
            'has_children',
            `Replace import would remove the parent page of "${strandedChild.path}"; include the parent page or move the child first`,
          );
        }
        for (const existing of existingLiveDocs) {
          if (incomingLowerPaths.has(existing.path.toLowerCase())) continue;
          const nextVersion = existing.version + 1;
          await tx
            .update(schema.documents)
            .set({
              deletedAt: now,
              version: nextVersion,
              updatedByType: actor.type,
              updatedById: actor.id,
              updatedByName: actor.name,
              updatedAt: now,
            })
            .where(eq(schema.documents.id, existing.id));

          await tx.insert(schema.revisions).values({
            id: `${existing.id}@${nextVersion}`,
            spaceId: space.id,
            documentId: existing.id,
            path: existing.path,
            title: existing.title,
            description: existing.description,
            content: existing.content,
            frontmatter: existing.frontmatter,
            contentHash: existing.contentHash,
            version: nextVersion,
            action: 'delete',
            summary: 'Removed by replace import',
            actorType: actor.type,
            actorId: actor.id,
            actorName: actor.name,
            createdAt: now,
          });
          mutated = true;
        }
      }

      const newlyCreatedDocPaths: string[] = [];

      for (const doc of docs) {
        const existing = existingByLowerPath.get(doc.path.toLowerCase());
        if (existing) {
          if (mode === 'skip-existing') {
            skippedDocs += 1;
            continue;
          }
          const nextVersion = existing.version + 1;
          await tx
            .update(schema.documents)
            .set({
              path: doc.path,
              title: doc.title,
              description: doc.description,
              content: doc.content,
              frontmatter: doc.frontmatter,
              contentHash: doc.contentHash,
              version: nextVersion,
              updatedByType: actor.type,
              updatedById: actor.id,
              updatedByName: actor.name,
              updatedAt: now,
            })
            .where(eq(schema.documents.id, existing.id));

          await tx.insert(schema.revisions).values({
            id: `${existing.id}@${nextVersion}`,
            spaceId: space.id,
            documentId: existing.id,
            path: doc.path,
            title: doc.title,
            description: doc.description,
            content: doc.content,
            frontmatter: doc.frontmatter,
            contentHash: doc.contentHash,
            version: nextVersion,
            action: 'import',
            summary: 'Imported document',
            actorType: actor.type,
            actorId: actor.id,
            actorName: actor.name,
            createdAt: now,
          });

          importedDocs += 1;
          mutated = true;
        } else {
          const stem = docStemLower(doc.path);
          const mdPath = `${stem}.md`;
          const mdxPath = `${stem}.mdx`;

          const [docMaxRow] = await tx
            .select({ maxVer: sql<number>`coalesce(max(${schema.documents.version}), 0)::int` })
            .from(schema.documents)
            .where(
              and(
                eq(schema.documents.spaceId, space.id),
                sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
              ),
            );

          const [revMaxRow] = await tx
            .select({ maxVer: sql<number>`coalesce(max(${schema.revisions.version}), 0)::int` })
            .from(schema.revisions)
            .where(
              and(
                eq(schema.revisions.spaceId, space.id),
                sql`lower(${schema.revisions.path}) IN (${mdPath}, ${mdxPath})`,
              ),
            );

          const maxHistoricalVersion = Math.max(docMaxRow?.maxVer ?? 0, revMaxRow?.maxVer ?? 0);
          const startVersion = maxHistoricalVersion > 0 ? maxHistoricalVersion + 1 : 1;

          const docId = newDocId();
          await tx.insert(schema.documents).values({
            id: docId,
            spaceId: space.id,
            path: doc.path,
            title: doc.title,
            description: doc.description,
            content: doc.content,
            frontmatter: doc.frontmatter,
            contentHash: doc.contentHash,
            version: startVersion,
            updatedByType: actor.type,
            updatedById: actor.id,
            updatedByName: actor.name,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });

          await tx.insert(schema.revisions).values({
            id: `${docId}@${startVersion}`,
            spaceId: space.id,
            documentId: docId,
            path: doc.path,
            title: doc.title,
            description: doc.description,
            content: doc.content,
            frontmatter: doc.frontmatter,
            contentHash: doc.contentHash,
            version: startVersion,
            action: 'import',
            summary: 'Imported document',
            actorType: actor.type,
            actorId: actor.id,
            actorName: actor.name,
            createdAt: now,
          });

          newlyCreatedDocPaths.push(doc.path);
          importedDocs += 1;
          mutated = true;
        }
      }

      // Collect every folder_meta row we might read, delete, update, or append to, then lock
      // them in strict ascending folder order matching `service.ts` to prevent PG deadlocks.
      const folderTargets = new Set<string>();
      for (const metaEntry of metas) {
        folderTargets.add(metaEntry.folder);
      }
      for (const createdPath of newlyCreatedDocPaths) {
        for (const ancestor of ancestorEntriesForDoc(createdPath)) {
          folderTargets.add(ancestor.folder);
        }
      }
      if (mode === 'replace') {
        const currentFolders = await tx
          .select({ folder: schema.folderMeta.folder })
          .from(schema.folderMeta)
          .where(eq(schema.folderMeta.spaceId, space.id));
        for (const row of currentFolders) {
          folderTargets.add(row.folder);
        }
      }

      const lockedMetaByFolder = await lockFolderMetaRowsAscendingTx(tx, space.id, folderTargets);
      const sortedMetas = [...metas].sort((a, b) =>
        folderLockKey(space.id, a.folder).localeCompare(folderLockKey(space.id, b.folder)),
      );
      const incomingMetaFolders = new Set(sortedMetas.map((meta) => meta.folder));

      if (mode === 'replace') {
        const foldersToDelete = [...lockedMetaByFolder.keys()]
          .filter((folder) => !incomingMetaFolders.has(folder))
          .sort((a, b) => folderLockKey(space.id, a).localeCompare(folderLockKey(space.id, b)));
        for (const folder of foldersToDelete) {
          await tx
            .delete(schema.folderMeta)
            .where(and(eq(schema.folderMeta.spaceId, space.id), eq(schema.folderMeta.folder, folder)));
          lockedMetaByFolder.delete(folder);
          mutated = true;
        }
      }

      const writtenMetaFolders = new Set<string>();
      for (const metaEntry of sortedMetas) {
        const existing = lockedMetaByFolder.get(metaEntry.folder);
        if (existing) {
          if (mode === 'skip-existing') continue;
          const nextVersion = existing.version + 1;
          const [updated] = await tx
            .update(schema.folderMeta)
            .set({
              meta: metaEntry.meta,
              version: nextVersion,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.folderMeta.spaceId, space.id),
                eq(schema.folderMeta.folder, metaEntry.folder),
              ),
            )
            .returning();
          if (updated) lockedMetaByFolder.set(metaEntry.folder, updated);
          writtenMetaFolders.add(metaEntry.folder);
          importedMeta += 1;
          mutated = true;
        } else {
          const [inserted] = await tx
            .insert(schema.folderMeta)
            .values({
              spaceId: space.id,
              folder: metaEntry.folder,
              meta: metaEntry.meta,
              version: 1,
              updatedAt: now,
            })
            .returning();
          if (inserted) lockedMetaByFolder.set(metaEntry.folder, inserted);
          writtenMetaFolders.add(metaEntry.folder);
          importedMeta += 1;
          mutated = true;
        }
      }

      // If the import did not overwrite a folder's meta.json, but the DB already holds an
      // explicit `pages` list (without "..." / "z...a"), append newly imported child slugs so
      // they appear immediately in the sidebar and /llms.txt.
      if (newlyCreatedDocPaths.length > 0) {
        const additionsByFolder = new Map<string, string[]>();
        for (const createdPath of newlyCreatedDocPaths) {
          for (const { folder, childName } of ancestorEntriesForDoc(createdPath)) {
            if (writtenMetaFolders.has(folder)) continue;
            const row = lockedMetaByFolder.get(folder);
            if (!row) continue;
            const pages = row.meta?.pages;
            if (
              !Array.isArray(pages) ||
              pages.some((page) => page === '...' || page === 'z...a' || page === childName)
            ) {
              continue;
            }
            const pending = additionsByFolder.get(folder) ?? [];
            if (!pending.includes(childName)) {
              pending.push(childName);
              additionsByFolder.set(folder, pending);
            }
          }
        }

        const foldersToAppend = [...additionsByFolder.keys()].sort((a, b) =>
          folderLockKey(space.id, a).localeCompare(folderLockKey(space.id, b)),
        );
        for (const folder of foldersToAppend) {
          const row = lockedMetaByFolder.get(folder);
          const additions = additionsByFolder.get(folder);
          if (!row || !additions || additions.length === 0) continue;
          const currentPages = Array.isArray(row.meta?.pages) ? row.meta.pages : [];
          const nextMeta = { ...row.meta, pages: [...currentPages, ...additions] };
          const [updated] = await tx
            .update(schema.folderMeta)
            .set({
              meta: nextMeta,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(and(eq(schema.folderMeta.spaceId, space.id), eq(schema.folderMeta.folder, folder)))
            .returning();
          if (updated) lockedMetaByFolder.set(folder, updated);
          mutated = true;
        }
      }

      if (mutated || options.markSeeded) {
        const spaceUpdate: {
          version: ReturnType<typeof sql>;
          updatedAt: Date;
          seededAt?: Date;
        } = {
          version: mutated ? sql`${schema.spaces.version} + 1` : sql`${schema.spaces.version}`,
          updatedAt: now,
        };
        if (options.markSeeded) {
          spaceUpdate.seededAt = now;
        }

        const updatedSpaceRows = await tx
          .update(schema.spaces)
          .set(spaceUpdate)
          .where(eq(schema.spaces.id, space.id))
          .returning({ version: schema.spaces.version });

        if (mutated) {
          const newSpaceVersion = updatedSpaceRows[0]?.version ?? space.version + 1;

          const liveDocs = await tx
            .select({
              path: schema.documents.path,
              version: schema.documents.version,
              title: schema.documents.title,
            })
            .from(schema.documents)
            .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));

          const revCountRows = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(schema.revisions)
            .where(eq(schema.revisions.spaceId, space.id));

          const revisionCount = revCountRows[0]?.count ?? 0;
          const sig = contentSignature(liveDocs);

          await tx
            .insert(schema.spaceStats)
            .values({
              spaceId: space.id,
              version: newSpaceVersion,
              docCount: liveDocs.length,
              revisionCount,
              mcpCallCount: 0,
              contentSignature: sig,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: schema.spaceStats.spaceId,
              set: {
                version: newSpaceVersion,
                docCount: liveDocs.length,
                revisionCount,
                contentSignature: sig,
                updatedAt: now,
              },
            });
        }
      }
    });
  } catch (error) {
    if (error instanceof DocsError) throw error;
    const pgCode = getPgErrorCode(error);
    if (pgCode === '23505') {
      throw new DocsError(
        'already_exists',
        'Import conflicted with an existing document path, stem, or concurrent revision write',
      );
    }
    if (pgCode === '40P01') {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    if (pgCode === '40001') {
      throw new DocsError(
        'version_conflict',
        'Import conflicted with a concurrent database transaction; please retry',
      );
    }
    throw error;
  }

  return {
    spaceSlug,
    importedDocs,
    skippedDocs,
    importedMeta,
    errors: [],
  };
}

/**
 * Recursively imports `*.mdx`, `*.md`, and `meta.json` from a local directory into a space.
 * Skips hidden directories (such as `.git`) and rejects symlink escapes outside the root.
 */
export async function importFromDirectory(
  dirPath: string,
  options?: ImportOptions,
): Promise<ImportResult> {
  const resolvedRoot = path.resolve(dirPath);
  const rootStat = await lstat(resolvedRoot).catch(() => null);
  if (!rootStat) {
    throw new DocsError('not_found', `Directory not found: ${dirPath}`);
  }
  if (!rootStat.isDirectory()) {
    throw new DocsError('bad_request', `Import path is not a directory: ${dirPath}`);
  }

  const realRoot = await realpath(resolvedRoot);
  const rawEntries: RawEntry[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      // Skip hidden files/directories (.git, .DS_Store, .nextstian, etc.) and macOS/deps junk.
      if (entry.name.startsWith('.') || entry.name === '__MACOSX' || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const info = await lstat(fullPath);

      // Refuse symlinks outright to prevent directory traversal escapes.
      if (info.isSymbolicLink()) {
        continue;
      }

      const realTarget = await realpath(fullPath);
      const fromRoot = path.relative(realRoot, realTarget);
      if (fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) {
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (info.isDirectory()) {
        await walk(fullPath, relPath);
        continue;
      }

      if (!info.isFile()) continue;
      if (!isDocFileName(entry.name) && !isMetaFileName(entry.name)) continue;

      if (rawEntries.length >= MAX_IMPORT_FILES) {
        throw new DocsError('bad_request', `Import exceeds maximum file count (${MAX_IMPORT_FILES})`);
      }
      if (info.size > MAX_IMPORT_FILE_BYTES) {
        throw new DocsError(
          'bad_request',
          `File "${relPath}" exceeds maximum size (${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB)`,
        );
      }

      totalBytes += info.size;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        throw new DocsError(
          'bad_request',
          `Total import size exceeds maximum limit (${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB)`,
        );
      }

      const bytes = await readFile(fullPath);
      let content: string;
      try {
        content = utf8Decoder.decode(bytes);
      } catch {
        throw new DocsError('bad_request', `File "${relPath}" is not valid UTF-8 text`, {
          errors: [{ path: relPath, message: 'File is not valid UTF-8 text' }],
        });
      }

      rawEntries.push({ relPath, content });
    }
  }

  await walk(realRoot, '');
  return applyImport(rawEntries, options);
}

function readUint64Safe(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  const combined = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(combined)) {
    throw new DocsError('bad_request', 'ZIP64 value exceeds safe integer range');
  }
  return combined;
}

/**
 * Pure TypeScript pre-scan of a ZIP archive's EOCD, Central Directory (`0x02014b50`),
 * and Local File Headers (`0x04034b50`) executed BEFORE any decompression or memory
 * allocation. Rejects:
 * - Stored entries (`compressionMethod === 0`) whose `compressedSize !== uncompressedSize`
 *   (e.g. forged `originalSize = 0` bombs)
 * - Duplicate or overlapping `localHeaderOffset` / byte ranges (e.g. 150 CD entries
 *   pointing to the same 5 MiB stored block)
 * - Entry counts exceeding `MAX_ZIP_ENTRIES`
 * - Effective sizes (`Math.max(compressedSize, uncompressedSize)`) exceeding per-file or
 *   cumulative limits
 */
export function prescanZipArchive(zipBytes: Uint8Array): void {
  const len = zipBytes.byteLength;
  if (len < 22) {
    throw new DocsError('bad_request', 'Invalid ZIP archive: archive is too small');
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, len);

  // Locate End of Central Directory (EOCD) signature 0x06054b50.
  const minEocdOffset = Math.max(0, len - 22 - 65535);
  let eocdOffset = -1;
  for (let i = len - 22; i >= minEocdOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === len) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new DocsError('bad_request', 'Invalid ZIP archive: End of Central Directory not found');
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new DocsError('bad_request', 'Multi-disk ZIP archives are not supported');
  }

  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  // Support ZIP64 EOCD if sentinel values are present.
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0 || view.getUint32(locatorOffset, true) !== 0x07064b50) {
      throw new DocsError('bad_request', 'Invalid ZIP64 archive: missing EOCD locator');
    }
    const zip64EocdOffset = readUint64Safe(view, locatorOffset + 8);
    if (
      zip64EocdOffset + 56 > locatorOffset ||
      view.getUint32(zip64EocdOffset, true) !== 0x06064b50
    ) {
      throw new DocsError('bad_request', 'Invalid ZIP64 archive: corrupted EOCD record');
    }
    totalEntries = readUint64Safe(view, zip64EocdOffset + 32);
    cdSize = readUint64Safe(view, zip64EocdOffset + 40);
    cdOffset = readUint64Safe(view, zip64EocdOffset + 48);
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new DocsError(
      'bad_request',
      `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`,
    );
  }
  if (cdOffset > eocdOffset || cdSize > eocdOffset - cdOffset) {
    throw new DocsError('bad_request', 'Invalid ZIP archive: central directory out of bounds');
  }

  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;
  let entryCount = 0;
  let totalEffectiveBytes = 0;
  const seenLocalOffsets = new Set<number>();
  const ranges: Array<{ start: number; end: number; name: string }> = [];

  while (pos < cdEnd) {
    entryCount += 1;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new DocsError(
        'bad_request',
        `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`,
      );
    }
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new DocsError('bad_request', 'Invalid ZIP archive: corrupted central directory header');
    }

    const flags = view.getUint16(pos + 8, true);
    const compressionMethod = view.getUint16(pos + 10, true);
    let compressedSize = view.getUint32(pos + 20, true);
    let uncompressedSize = view.getUint32(pos + 24, true);
    const fileNameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localHeaderOffset = view.getUint32(pos + 42, true);

    const nextPos = pos + 46 + fileNameLen + extraLen + commentLen;
    if (nextPos > cdEnd) {
      throw new DocsError('bad_request', 'Invalid ZIP archive: truncated central directory entry');
    }

    const nameBytes = zipBytes.subarray(pos + 46, pos + 46 + fileNameLen);
    const name = (flags & 0x0800) !== 0
      ? utf8LenientDecoder.decode(nameBytes)
      : latin1Decoder.decode(nameBytes);

    // Parse ZIP64 extra field (header ID 0x0001) when 32-bit fields use 0xffffffff sentinel.
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let extraPos = pos + 46 + fileNameLen;
      const extraEnd = extraPos + extraLen;
      let foundZip64 = false;
      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true);
        const dataSize = view.getUint16(extraPos + 2, true);
        const fieldStart = extraPos + 4;
        if (fieldStart + dataSize > extraEnd) break;
        if (headerId === 0x0001) {
          let cursor = fieldStart;
          if (uncompressedSize === 0xffffffff) {
            if (cursor + 8 > fieldStart + dataSize) {
              throw new DocsError('bad_request', `Invalid ZIP64 uncompressed size for "${name}"`);
            }
            uncompressedSize = readUint64Safe(view, cursor);
            cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (cursor + 8 > fieldStart + dataSize) {
              throw new DocsError('bad_request', `Invalid ZIP64 compressed size for "${name}"`);
            }
            compressedSize = readUint64Safe(view, cursor);
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (cursor + 8 > fieldStart + dataSize) {
              throw new DocsError('bad_request', `Invalid ZIP64 offset for "${name}"`);
            }
            localHeaderOffset = readUint64Safe(view, cursor);
          }
          foundZip64 = true;
          break;
        }
        extraPos = fieldStart + dataSize;
      }
      if (!foundZip64) {
        throw new DocsError('bad_request', `Invalid ZIP64 metadata for "${name}"`);
      }
    }

    if (compressionMethod === 0 && compressedSize !== uncompressedSize) {
      throw new DocsError(
        'bad_request',
        `ZIP entry "${name}" has mismatched stored sizes (compressed=${compressedSize}, uncompressed=${uncompressedSize})`,
        {
          errors: [
            {
              path: name,
              message: 'Stored ZIP entry has mismatched compressed and uncompressed sizes',
            },
          ],
        },
      );
    }

    if (seenLocalOffsets.has(localHeaderOffset)) {
      throw new DocsError(
        'bad_request',
        `ZIP archive contains overlapping entry offsets at "${name}"`,
        { errors: [{ path: name, message: 'Overlapping ZIP entry offset detected' }] },
      );
    }
    seenLocalOffsets.add(localHeaderOffset);

    if (localHeaderOffset + 30 > cdOffset || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new DocsError(
        'bad_request',
        `Invalid ZIP archive: corrupted local file header for "${name}"`,
      );
    }

    const lfhFlags = view.getUint16(localHeaderOffset + 6, true);
    const lfhMethod = view.getUint16(localHeaderOffset + 8, true);
    const lfhCompSize = view.getUint32(localHeaderOffset + 18, true);
    const lfhUncompSize = view.getUint32(localHeaderOffset + 22, true);
    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);

    if (lfhMethod !== compressionMethod) {
      throw new DocsError(
        'bad_request',
        `ZIP entry "${name}" has mismatched compression method between headers`,
      );
    }

    const hasDataDescriptor = (lfhFlags & 0x0008) !== 0;
    if (!hasDataDescriptor) {
      if (compressionMethod === 0 && lfhCompSize !== lfhUncompSize) {
        throw new DocsError(
          'bad_request',
          `ZIP entry "${name}" has mismatched stored sizes in local header`,
        );
      }
      if (lfhCompSize !== 0xffffffff && lfhCompSize !== compressedSize) {
        throw new DocsError(
          'bad_request',
          `ZIP entry "${name}" has mismatched compressed size between local and central headers`,
        );
      }
      if (lfhUncompSize !== 0xffffffff && lfhUncompSize !== uncompressedSize) {
        throw new DocsError(
          'bad_request',
          `ZIP entry "${name}" has mismatched uncompressed size between local and central headers`,
        );
      }
    }

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new DocsError(
        'bad_request',
        `ZIP entry "${name}" data range extends beyond central directory`,
      );
    }
    ranges.push({ start: localHeaderOffset, end: dataEnd, name });

    const effectiveSize = Math.max(compressedSize, uncompressedSize);
    totalEffectiveBytes += effectiveSize;
    if (totalEffectiveBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new DocsError(
        'bad_request',
        `ZIP archive exceeds maximum uncompressed size (${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB)`,
        {
          errors: [
            {
              path: name,
              message: `Total size exceeds ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB limit`,
            },
          ],
        },
      );
    }

    const baseName = name.split('/').pop() ?? '';
    if (
      !name.endsWith('/') &&
      !isIgnoredArchivePath(name) &&
      (isDocFileName(baseName) || isMetaFileName(baseName)) &&
      effectiveSize > MAX_IMPORT_FILE_BYTES
    ) {
      throw new DocsError(
        'bad_request',
        `ZIP entry "${name}" exceeds maximum file size (${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB)`,
        {
          errors: [
            {
              path: name,
              message: `File exceeds ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB limit`,
            },
          ],
        },
      );
    }

    pos = nextPos;
  }

  // Reject any overlapping local header + payload byte ranges across entries.
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i].start < ranges[i - 1].end) {
      throw new DocsError(
        'bad_request',
        `ZIP archive contains overlapping entry data ranges ("${ranges[i - 1].name}" and "${ranges[i].name}")`,
        {
          errors: [
            {
              path: ranges[i].name,
              message: 'Overlapping ZIP entry data range detected',
            },
          ],
        },
      );
    }
  }
}

/**
 * Safely unpacks a ZIP archive in memory (with strict Zip-Slip and Zip Bomb defenses)
 * and imports all `*.mdx`, `*.md`, and `meta.json` entries into the target space.
 */
export async function importFromZip(
  zipBytes: Uint8Array,
  options?: ImportOptions,
): Promise<ImportResult> {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.byteLength === 0) {
    throw new DocsError('bad_request', 'ZIP archive is empty');
  }
  if (zipBytes.byteLength > MAX_ZIP_COMPRESSED_BYTES) {
    throw new DocsError(
      'bad_request',
      `ZIP archive exceeds maximum compressed size (${MAX_ZIP_COMPRESSED_BYTES / (1024 * 1024)} MiB)`,
    );
  }

  // Pre-scan EOCD, Central Directory, and Local File Headers before allocating or inflating anything.
  prescanZipArchive(zipBytes);

  let totalZipEntries = 0;
  let totalFilterBytes = 0;
  let fileCount = 0;
  let declaredTotalBytes = 0;
  let unzipped: Record<string, Uint8Array>;

  try {
    unzipped = unzipSync(zipBytes, {
      filter(file) {
        totalZipEntries += 1;
        if (totalZipEntries > MAX_ZIP_ENTRIES) {
          throw new DocsError(
            'bad_request',
            `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`,
            { errors: [{ path: file.name, message: `Archive exceeds ${MAX_ZIP_ENTRIES} entries limit` }] },
          );
        }

        // Security check MUST run on every archive entry before ignoring or decompressing.
        assertSafeZipEntry(file);

        // Stored (uncompressed) entries must have identical compressed and uncompressed sizes.
        if (file.compression === 0 && file.size !== file.originalSize) {
          throw new DocsError(
            'bad_request',
            `ZIP entry "${file.name}" has mismatched stored sizes (size=${file.size}, originalSize=${file.originalSize})`,
            {
              errors: [
                {
                  path: file.name,
                  message: 'Stored ZIP entry has mismatched compressed and uncompressed sizes',
                },
              ],
            },
          );
        }

        const effectiveSize = Math.max(file.size, file.originalSize);
        totalFilterBytes += effectiveSize;
        if (totalFilterBytes > MAX_IMPORT_TOTAL_BYTES) {
          throw new DocsError(
            'bad_request',
            `ZIP archive exceeds maximum uncompressed size (${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB)`,
            {
              errors: [
                {
                  path: file.name,
                  message: `Total uncompressed size exceeds ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB limit`,
                },
              ],
            },
          );
        }

        // Skip directory entries.
        if (file.name.endsWith('/')) return false;

        // Skip macOS archive metadata and VCS folders after verifying they are not traversal paths.
        if (isIgnoredArchivePath(file.name)) return false;

        const baseName = file.name.split('/').pop() ?? '';
        if (!isDocFileName(baseName) && !isMetaFileName(baseName)) return false;

        fileCount += 1;
        if (fileCount > MAX_IMPORT_FILES) {
          throw new DocsError(
            'bad_request',
            `ZIP archive exceeds maximum file count (${MAX_IMPORT_FILES})`,
            { errors: [{ path: file.name, message: `Archive exceeds ${MAX_IMPORT_FILES} files limit` }] },
          );
        }

        if (effectiveSize > MAX_IMPORT_FILE_BYTES) {
          throw new DocsError(
            'bad_request',
            `ZIP entry "${file.name}" exceeds maximum file size (${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB)`,
            {
              errors: [
                {
                  path: file.name,
                  message: `File exceeds ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB limit`,
                },
              ],
            },
          );
        }

        declaredTotalBytes += effectiveSize;
        if (declaredTotalBytes > MAX_IMPORT_TOTAL_BYTES) {
          throw new DocsError(
            'bad_request',
            `ZIP archive exceeds maximum uncompressed size (${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB)`,
            {
              errors: [
                {
                  path: file.name,
                  message: `Total uncompressed size exceeds ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB limit`,
                },
              ],
            },
          );
        }

        return true;
      },
    });
  } catch (error) {
    if (error instanceof DocsError) throw error;
    throw new DocsError('bad_request', `Invalid ZIP archive: ${(error as Error).message}`);
  }

  let actualTotalBytes = 0;
  const rawEntries: RawEntry[] = [];

  for (const [entryName, bytes] of Object.entries(unzipped)) {
    // Re-check actual inflated sizes in case the ZIP header lied about originalSize.
    if (bytes.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new DocsError(
        'bad_request',
        `ZIP entry "${entryName}" exceeds maximum decompressed file size (${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB)`,
        {
          errors: [
            {
              path: entryName,
              message: `Decompressed file exceeds ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MiB limit`,
            },
          ],
        },
      );
    }

    actualTotalBytes += bytes.byteLength;
    if (actualTotalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new DocsError(
        'bad_request',
        `ZIP archive exceeds maximum decompressed total size (${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB)`,
        {
          errors: [
            {
              path: entryName,
              message: `Decompressed total size exceeds ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MiB limit`,
            },
          ],
        },
      );
    }

    let content: string;
    try {
      content = utf8Decoder.decode(bytes);
    } catch {
      throw new DocsError('bad_request', `ZIP entry "${entryName}" is not valid UTF-8 text`, {
        errors: [{ path: entryName, message: 'Entry is not valid UTF-8 text' }],
      });
    }

    const cleanedPath = entryName.replace(/^(?:\.\/)+/, '');
    rawEntries.push({ relPath: cleanedPath, content });
  }

  const normalizedEntries = unwrapZipRootPrefix(rawEntries);
  return applyImport(normalizedEntries, options);
}

async function collectSpaceExportFiles(
  principal: Principal,
  spaceSlugInput?: string,
): Promise<{
  spaceSlug: string;
  files: Array<{ relPath: string; content: string; kind: 'doc' | 'meta' }>;
  exportedDocs: number;
  exportedMeta: number;
}> {
  const spaceSlug = normalizeSpaceSlug(spaceSlugInput ?? DEFAULT_SPACE_SLUG);
  const db = await ensureDbReady();

  const spaceRows = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, spaceSlug))
    .limit(1);
  const space = spaceRows[0];
  if (!space) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const memberRole = await getSpaceMemberRole(db, principal, space.id);
  if (!isSpaceVisible(principal, space, memberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  if (!canReadSpaceWithRole(principal, space, memberRole)) {
    throw new DocsError('forbidden', 'Missing read permission for export', { requiredScope: 'read' });
  }

  const liveDocs = await db
    .select({
      id: schema.documents.id,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      content: schema.documents.content,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .orderBy(asc(schema.documents.path));

  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  const documentsById = new Map(
    liveDocs.map((doc) => [
      doc.id,
      {
        id: doc.id,
        spaceId: space.id,
        parentId: doc.parentId,
        accessMode: doc.accessMode,
        path: doc.path,
      },
    ] as const),
  );
  const visibleDocs = liveDocs.filter((doc) => {
    const safePath = normalizeDocPath(doc.path);
    return (
      isPathAllowedInSpace(principal, space.id, safePath) &&
      canReadPageChain(
        principal,
        space,
        memberRole,
        documentsById.get(doc.id)!,
        permissionMap,
        documentsById,
        safePath,
      )
    );
  });
  const visibleFolders = new Set<string>(['']);
  for (const doc of visibleDocs) {
    const parts = normalizeDocPath(doc.path).split('/');
    for (let i = 1; i < parts.length; i += 1) {
      visibleFolders.add(parts.slice(0, i).join('/'));
    }
  }

  const metaRows = await db
    .select({
      folder: schema.folderMeta.folder,
      meta: schema.folderMeta.meta,
    })
    .from(schema.folderMeta)
    .where(eq(schema.folderMeta.spaceId, space.id))
    .orderBy(asc(schema.folderMeta.folder));

  const allPaths = liveDocs.map((doc) => normalizeDocPath(doc.path));
  const visiblePaths = visibleDocs.map((doc) => normalizeDocPath(doc.path));

  const files: Array<{ relPath: string; content: string; kind: 'doc' | 'meta' }> = [];
  let exportedDocs = 0;
  let exportedMeta = 0;

  for (const doc of visibleDocs) {
    const safePath = normalizeDocPath(doc.path);
    files.push({ relPath: safePath, content: doc.content, kind: 'doc' });
    exportedDocs += 1;
  }

  for (const row of metaRows) {
    const safeFolder = normalizeFolderPath(row.folder);
    if (!visibleFolders.has(safeFolder)) continue;
    const probePath = safeFolder ? `${safeFolder}/index.mdx` : 'index.mdx';
    if (!isPathAllowedInSpace(principal, space.id, probePath)) {
      continue;
    }
    const metaRelPath = safeFolder ? `${safeFolder}/meta.json` : 'meta.json';
    files.push({
      relPath: metaRelPath,
      content: `${JSON.stringify(metaForReader(row.meta, safeFolder, allPaths, visiblePaths), null, 2)}\n`,
      kind: 'meta',
    });
    exportedMeta += 1;
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { spaceSlug: space.slug, files, exportedDocs, exportedMeta };
}

/** The page or directory a `pages` entry names, relative to its folder. `null` for markers, separators and links. */
function pageEntryTarget(entry: string): string | null {
  if (entry === '...' || entry === 'z...a' || entry === 'a...z') return null;
  if (entry.startsWith('---') || entry.startsWith('[') || entry.startsWith('external:')) return null;
  if (entry.startsWith('...')) return entry.slice(3);
  if (entry.startsWith('!')) return entry.slice(1);
  return entry;
}

function namesExistingPage(target: string, folder: string, paths: readonly string[]): boolean {
  const base = (folder ? `${folder}/${target}` : target).toLowerCase();
  return paths.some((docPath) => {
    const lower = docPath.toLowerCase();
    return lower === `${base}.mdx` || lower === `${base}.md` || lower.startsWith(`${base}/`);
  });
}

/**
 * Folder metadata as the reader may see it: `pages` entries that name only pages outside the
 * reader's view are left out. Everything else, including the order of what stays, is unchanged.
 */
function metaForReader(
  meta: unknown,
  folder: string,
  allPaths: readonly string[],
  visiblePaths: readonly string[],
): unknown {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return meta;
  const pages = (meta as { pages?: unknown }).pages;
  if (!Array.isArray(pages)) return meta;
  const kept = pages.filter((entry) => {
    if (typeof entry !== 'string') return true;
    const target = pageEntryTarget(entry);
    if (target === null || namesExistingPage(target, folder, visiblePaths)) return true;
    return !namesExistingPage(target, folder, allPaths);
  });
  return kept.length === pages.length ? meta : { ...meta, pages: kept };
}

/**
 * One-way exports all live documents and `folder_meta` rows of a space to a clean directory tree.
 */
export async function exportToDirectory(
  principal: Principal,
  dirPath: string,
  spaceSlug?: string,
): Promise<{ exportedDocs: number; exportedMeta: number }> {
  const { files, exportedDocs, exportedMeta } = await collectSpaceExportFiles(principal, spaceSlug);

  const outRoot = path.resolve(dirPath);
  await mkdir(outRoot, { recursive: true });
  const realOutRoot = await realpath(outRoot);

  for (const file of files) {
    const targetPath = path.resolve(realOutRoot, file.relPath);
    const relative = path.relative(realOutRoot, targetPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new DocsError('bad_request', `Refusing to write outside export directory: ${file.relPath}`);
    }

    const parentDir = path.dirname(targetPath);
    await mkdir(parentDir, { recursive: true });
    const realParent = await realpath(parentDir);
    const parentRelative = path.relative(realOutRoot, realParent);
    if (parentRelative.startsWith('..') || path.isAbsolute(parentRelative)) {
      throw new DocsError('bad_request', `Refusing to write through linked directory: ${file.relPath}`);
    }

    await writeFile(targetPath, file.content, 'utf8');
  }

  return { exportedDocs, exportedMeta };
}

/**
 * One-way exports all live documents and `folder_meta` rows of a space as a deterministic ZIP archive.
 */
export async function exportToZip(principal: Principal, spaceSlug?: string): Promise<Uint8Array> {
  const { files } = await collectSpaceExportFiles(principal, spaceSlug);

  const zippable: Zippable = {};
  for (const file of files) {
    zippable[file.relPath] = strToU8(file.content);
  }

  return zipSync(zippable, { level: 6 });
}

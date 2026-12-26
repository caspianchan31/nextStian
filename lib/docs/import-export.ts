import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { strToU8, unzipSync, zipSync, type UnzipFileInfo, type Zippable } from 'fflate';
import {
  canReadSpace,
  hasScope,
  isAdminPrincipal,
  SYSTEM_ACTOR,
  type ActorInfo,
  type Principal,
} from '../auth/types';
import { ensureDbReady, schema, type AppDb } from '../db';
import { DocsError } from '../errors';
import {
  DEFAULT_SPACE_SLUG,
  isWithinSpacePrefixes,
  normalizeDocPath,
  normalizeFolderPath,
  normalizeSpaceSlug,
} from './paths';
import { contentSignature } from './signature';
import { validateDocument, type Frontmatter } from './validate';

export const MAX_ZIP_COMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB uncompressed total
export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per file
export const MAX_IMPORT_FILES = 2000;
const MAX_META_BYTES = 256 * 1024; // 256 KiB per meta.json

export type ImportMode = 'merge' | 'replace' | 'skip-existing';

export interface ImportOptions {
  spaceSlug?: string;
  mode?: ImportMode;
  actor?: ActorInfo;
  /** Optional DB handle (used internally by post-seed bootstrap to avoid re-entering ensureDbReady). */
  db?: AppDb;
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
  const seenMetaFolders = new Set<string>();

  const sorted = [...rawEntries].sort((a, b) => a.relPath.localeCompare(b.relPath));

  for (const entry of sorted) {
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

      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ path: posixPath, message: 'meta.json must be a JSON object' });
        continue;
      }

      if (seenMetaFolders.has(folder)) {
        errors.push({ path: posixPath, message: `Duplicate meta.json for folder "${folder || '/'}"` });
        continue;
      }
      seenMetaFolders.add(folder);
      metas.push({ folder, meta: parsed as Record<string, unknown> });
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
      seenDocPaths.set(lower, canonicalPath);

      const content = stripBom(entry.content);
      try {
        const { data } = validateDocument(content, formatOf(canonicalPath));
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
  const actor = options.actor ?? SYSTEM_ACTOR;
  const db = options.db ?? (await ensureDbReady());

  const spaceRows = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, spaceSlug))
    .limit(1);
  const space = spaceRows[0];
  if (!space) {
    throw new DocsError('not_found', `Space not found: ${spaceSlug}`);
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

  let importedDocs = 0;
  let skippedDocs = 0;
  let importedMeta = 0;

  await db.transaction(async (tx) => {
    const now = new Date();
    let mutated = false;

    const existingLiveDocs = await tx
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));

    const existingByLowerPath = new Map(
      existingLiveDocs.map((doc) => [doc.path.toLowerCase(), doc]),
    );

    if (mode === 'replace') {
      const incomingLowerPaths = new Set(docs.map((doc) => doc.path.toLowerCase()));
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

      const incomingFolders = new Set(metas.map((meta) => meta.folder));
      const existingMetas = await tx
        .select()
        .from(schema.folderMeta)
        .where(eq(schema.folderMeta.spaceId, space.id));
      for (const existingMeta of existingMetas) {
        if (!incomingFolders.has(existingMeta.folder)) {
          await tx
            .delete(schema.folderMeta)
            .where(
              and(
                eq(schema.folderMeta.spaceId, space.id),
                eq(schema.folderMeta.folder, existingMeta.folder),
              ),
            );
          mutated = true;
        }
      }
    }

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
          version: 1,
          updatedByType: actor.type,
          updatedById: actor.id,
          updatedByName: actor.name,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        });

        await tx.insert(schema.revisions).values({
          id: `${docId}@1`,
          spaceId: space.id,
          documentId: docId,
          path: doc.path,
          title: doc.title,
          description: doc.description,
          content: doc.content,
          frontmatter: doc.frontmatter,
          contentHash: doc.contentHash,
          version: 1,
          action: 'import',
          summary: 'Imported document',
          actorType: actor.type,
          actorId: actor.id,
          actorName: actor.name,
          createdAt: now,
        });

        importedDocs += 1;
        mutated = true;
      }
    }

    const existingMetaRows = await tx
      .select()
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.spaceId, space.id));
    const existingMetaByFolder = new Map(existingMetaRows.map((row) => [row.folder, row]));

    for (const metaEntry of metas) {
      const existing = existingMetaByFolder.get(metaEntry.folder);
      if (existing) {
        if (mode === 'skip-existing') continue;
        await tx
          .update(schema.folderMeta)
          .set({
            meta: metaEntry.meta,
            version: existing.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.folderMeta.spaceId, space.id),
              eq(schema.folderMeta.folder, metaEntry.folder),
            ),
          );
        importedMeta += 1;
        mutated = true;
      } else {
        await tx.insert(schema.folderMeta).values({
          spaceId: space.id,
          folder: metaEntry.folder,
          meta: metaEntry.meta,
          version: 1,
          updatedAt: now,
        });
        importedMeta += 1;
        mutated = true;
      }
    }

    if (mutated) {
      const updatedSpaceRows = await tx
        .update(schema.spaces)
        .set({
          version: sql`${schema.spaces.version} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.spaces.id, space.id))
        .returning({ version: schema.spaces.version });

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
  });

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

  let fileCount = 0;
  let declaredTotalBytes = 0;
  let unzipped: Record<string, Uint8Array>;

  try {
    unzipped = unzipSync(zipBytes, {
      filter(file) {
        // Security check MUST run on every archive entry before ignoring or decompressing.
        assertSafeZipEntry(file);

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

        if (file.originalSize > MAX_IMPORT_FILE_BYTES) {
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

        declaredTotalBytes += file.originalSize;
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
    throw new DocsError('not_found', `Space not found: ${spaceSlug}`);
  }

  if (!canReadSpace(principal, space.visibility)) {
    throw new DocsError('not_found', `Space not found: ${spaceSlug}`);
  }
  if (!isAdminPrincipal(principal) && !hasScope(principal, 'read')) {
    throw new DocsError('forbidden', 'Missing read permission for export');
  }

  const liveDocs = await db
    .select({
      path: schema.documents.path,
      content: schema.documents.content,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .orderBy(asc(schema.documents.path));

  const metaRows = await db
    .select({
      folder: schema.folderMeta.folder,
      meta: schema.folderMeta.meta,
    })
    .from(schema.folderMeta)
    .where(eq(schema.folderMeta.spaceId, space.id))
    .orderBy(asc(schema.folderMeta.folder));

  const knownSpaces = [space.slug];
  const files: Array<{ relPath: string; content: string; kind: 'doc' | 'meta' }> = [];
  let exportedDocs = 0;
  let exportedMeta = 0;

  for (const doc of liveDocs) {
    const safePath = normalizeDocPath(doc.path);
    if (!isWithinSpacePrefixes(space.slug, safePath, principal.pathPrefixes, knownSpaces)) {
      continue;
    }
    files.push({ relPath: safePath, content: doc.content, kind: 'doc' });
    exportedDocs += 1;
  }

  for (const row of metaRows) {
    const safeFolder = normalizeFolderPath(row.folder);
    const probePath = safeFolder ? `${safeFolder}/index.mdx` : 'index.mdx';
    if (!isWithinSpacePrefixes(space.slug, probePath, principal.pathPrefixes, knownSpaces)) {
      continue;
    }
    const metaRelPath = safeFolder ? `${safeFolder}/meta.json` : 'meta.json';
    files.push({
      relPath: metaRelPath,
      content: `${JSON.stringify(row.meta, null, 2)}\n`,
      kind: 'meta',
    });
    exportedMeta += 1;
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { spaceSlug: space.slug, files, exportedDocs, exportedMeta };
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

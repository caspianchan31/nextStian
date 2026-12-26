import path from 'node:path';
import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { parseDocument, stringify } from 'yaml';
import {
  canReadSpace,
  canWriteSpace,
  isAdminRole,
  type ActorInfo,
  type Principal,
  type Scope,
  type SpaceVisibility,
} from '../auth/types';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema, type AppDbOrTx, type AppTx } from '../db';
import type { DocumentRow, FolderMetaRow, SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { registerStarterDocsBootstrap } from './bootstrap';
import {
  isWithinSpacePrefixes,
  normalizeFolderPath,
  normalizeSpaceSlug,
  parseSpaceDocPath,
  parseSpaceFolderPath,
  spaceDocUrl,
} from './paths';

registerStarterDocsBootstrap();
import {
  hashContent,
  insertRevisionTx,
  newDocId,
  rowToActor,
  rowToRevision,
  rowToRevisionMeta,
  type Revision,
  type RevisionMeta,
} from './revisions';
import { findSection, listSections, patchSectionBody, type PatchMode } from './sections';
import { contentSignature } from './signature';
import { splitFrontmatter, validateDocument } from './validate';

const formatOf = (docPath: string): 'md' | 'mdx' => (docPath.endsWith('.md') ? 'md' : 'mdx');

const firstHeadingOf = (source: string): string | undefined => {
  const { body } = splitFrontmatter(source);
  return /^#{2,6}[ \t]+(.+?)[ \t]*$/m.exec(body)?.[1];
};

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; cause?: unknown };
  if (err.code === '23505') return true;
  if (err.cause && typeof err.cause === 'object') {
    return (err.cause as { code?: unknown }).code === '23505';
  }
  return false;
}

/**
 * Checks whether a principal has visibility access to a space (independent of read/write scopes).
 * Returning false MUST yield 404 (`not_found`) so private spaces are never leaked.
 */
export function canSeeSpace(
  principal: Principal,
  visibility: SpaceVisibility,
  isSpaceMember = false,
): boolean {
  if (visibility === 'public') return true;
  if (principal.kind === 'anonymous') return false;
  if (visibility === 'internal') return true;
  if (principal.kind === 'user') return isAdminRole(principal.role) || isSpaceMember;
  return isAdminRole(principal.userRole) || isSpaceMember;
}

export async function listKnownSpaceSlugs(db?: AppDbOrTx): Promise<string[]> {
  const activeDb = db ?? (await ensureDbReady());
  const rows = await activeDb
    .select({ slug: schema.spaces.slug })
    .from(schema.spaces)
    .orderBy(asc(schema.spaces.slug));
  const slugs = rows.map((row) => row.slug);
  if (!slugs.includes(DEFAULT_SPACE_SLUG)) slugs.unshift(DEFAULT_SPACE_SLUG);
  return slugs;
}

export async function listVisibleSpaces(principal: Principal, db?: AppDbOrTx): Promise<SpaceRow[]> {
  const activeDb = db ?? (await ensureDbReady());
  const rows = await activeDb
    .select()
    .from(schema.spaces)
    .orderBy(asc(schema.spaces.slug));
  const visible = rows.filter((space) => canReadSpace(principal, space.visibility));
  visible.sort((a, b) => {
    if (a.slug === DEFAULT_SPACE_SLUG) return -1;
    if (b.slug === DEFAULT_SPACE_SLUG) return 1;
    return a.slug.localeCompare(b.slug);
  });
  return visible;
}

export async function resolveAuthorizedSpace(
  db: AppDbOrTx,
  principal: Principal,
  spaceSlug: string,
  scope: Scope,
): Promise<SpaceRow> {
  const slug = normalizeSpaceSlug(spaceSlug);
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, slug))
    .limit(1);
  if (!space || !canSeeSpace(principal, space.visibility)) {
    throw new DocsError('not_found', `Space not found: ${slug}`);
  }
  if (scope === 'read') {
    if (!canReadSpace(principal, space.visibility)) {
      throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
    }
  } else if (!canWriteSpace(principal, space.visibility, scope)) {
    throw new DocsError('forbidden', `This principal lacks the "${scope}" scope`, { requiredScope: scope });
  }
  return space;
}

async function authorizeDoc(db: AppDbOrTx, principal: Principal, scope: Scope, input: string) {
  const knownSpaces = await listKnownSpaceSlugs(db);
  const { spaceSlug, path: docPath } = parseSpaceDocPath(input, knownSpaces);
  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, scope);
  if (!isWithinSpacePrefixes(space.slug, docPath, principal.pathPrefixes, knownSpaces)) {
    throw new DocsError(
      'forbidden',
      `Path is outside the allowed prefixes of this key: ${space.slug}/${docPath}`,
    );
  }
  return { space, docPath, knownSpaces };
}

async function authorizeFolder(
  db: AppDbOrTx,
  principal: Principal,
  scope: Scope,
  input: string,
  explicitSpaceSlug?: string,
) {
  const knownSpaces = await listKnownSpaceSlugs(db);
  const parsed = explicitSpaceSlug
    ? { spaceSlug: normalizeSpaceSlug(explicitSpaceSlug), folder: normalizeFolderPath(input) }
    : parseSpaceFolderPath(input, knownSpaces);
  const space = await resolveAuthorizedSpace(db, principal, parsed.spaceSlug, scope);
  if (scope !== 'read' && !isWithinSpacePrefixes(space.slug, parsed.folder, principal.pathPrefixes, knownSpaces)) {
    throw new DocsError(
      'forbidden',
      `Path is outside the allowed prefixes of this key: ${space.slug}/${parsed.folder || ''}`,
    );
  }
  return { space, folder: parsed.folder, knownSpaces };
}

function buildOutline(source: string, docPath: string): { id: string; title: string; depth: number }[] {
  const { body } = splitFrontmatter(source);
  try {
    return listSections(body, formatOf(docPath)).map(({ id, title, depth }) => ({ id, title, depth }));
  } catch {
    return [];
  }
}

function checkVersion(
  expected: number | undefined,
  actual: number,
  docPath: string,
  source?: string,
) {
  if (expected === undefined || expected === actual) return;
  const outline = source !== undefined ? buildOutline(source, docPath) : undefined;
  throw new DocsError(
    'version_conflict',
    `Version conflict on ${docPath}: expected v${expected}, current is v${actual}. Read the document again before writing.`,
    {
      expectedVersion: expected,
      currentVersion: actual,
      ...(outline !== undefined ? { outline } : {}),
    },
  );
}

async function assertStemFreeTx(
  tx: AppTx,
  spaceId: string,
  docPath: string,
  excludeDocId?: string,
) {
  const stem = docPath.replace(/\.mdx?$/i, '').toLowerCase();
  const mdPath = `${stem}.md`;
  const mdxPath = `${stem}.mdx`;
  const conditions = [
    eq(schema.documents.spaceId, spaceId),
    isNull(schema.documents.deletedAt),
    sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
  ];
  if (excludeDocId) {
    conditions.push(ne(schema.documents.id, excludeDocId));
  }
  const existing = await tx
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(and(...conditions))
    .limit(1);
  if (existing.length > 0) {
    throw new DocsError('already_exists', `A document already exists at ${docPath}`);
  }
}

async function bumpSpaceStatsTx(tx: AppTx, spaceId: string, now: Date): Promise<number> {
  const [updatedSpace] = await tx
    .update(schema.spaces)
    .set({
      version: sql`${schema.spaces.version} + 1`,
      updatedAt: now,
    })
    .where(eq(schema.spaces.id, spaceId))
    .returning({ version: schema.spaces.version });

  const spaceVersion = updatedSpace?.version ?? 1;

  const liveDocs = await tx
    .select({
      path: schema.documents.path,
      version: schema.documents.version,
      title: schema.documents.title,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));

  const [revCountRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.revisions)
    .where(eq(schema.revisions.spaceId, spaceId));

  const sig = contentSignature(liveDocs);
  const revisionCount = revCountRow?.count ?? 0;

  await tx
    .insert(schema.spaceStats)
    .values({
      spaceId,
      version: spaceVersion,
      docCount: liveDocs.length,
      revisionCount,
      mcpCallCount: 0,
      contentSignature: sig,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.spaceStats.spaceId,
      set: {
        version: spaceVersion,
        docCount: liveDocs.length,
        revisionCount,
        contentSignature: sig,
        updatedAt: now,
      },
    });

  return spaceVersion;
}

const folderLockKey = (spaceId: string, folder: string) => `${spaceId}\0${folder}`;

function ancestorEntriesForDoc(docPath: string): Array<{ folder: string; childName: string }> {
  const segments = docPath.replace(/\.mdx?$/i, '').split('/');
  const entries: Array<{ folder: string; childName: string }> = [];
  for (let depth = 0; depth < segments.length; depth++) {
    entries.push({
      folder: segments.slice(0, depth).join('/'),
      childName: segments[depth],
    });
  }
  return entries;
}

/**
 * Locks a set of `(spaceId, folder)` rows in strict deterministic lexicographical order
 * so concurrent `moveDoc` / `createDoc` / `reorderTree` transactions cannot deadlock.
 */
async function lockFolderMetaRowsTx(
  tx: AppTx,
  targets: Array<{ spaceId: string; folder: string }>,
): Promise<Map<string, FolderMetaRow>> {
  const unique = new Map<string, { spaceId: string; folder: string }>();
  for (const target of targets) {
    unique.set(folderLockKey(target.spaceId, target.folder), target);
  }
  const sorted = [...unique.values()].sort((a, b) =>
    folderLockKey(a.spaceId, a.folder).localeCompare(folderLockKey(b.spaceId, b.folder)),
  );
  const locked = new Map<string, FolderMetaRow>();
  for (const target of sorted) {
    const [row] = await tx
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, target.spaceId), eq(schema.folderMeta.folder, target.folder)))
      .for('update')
      .limit(1);
    if (row) locked.set(folderLockKey(target.spaceId, target.folder), row);
  }
  return locked;
}

/**
 * Fumadocs leaves a page out of the tree when its folder's `meta.json` lists `pages`
 * without it and without `"..."` / `"z...a"`. Appends new/moved names inside the same transaction.
 */
async function ensureListedTx(
  tx: AppTx,
  spaceId: string,
  docPath: string,
  now: Date,
  prelocked?: Map<string, FolderMetaRow>,
) {
  const entries = ancestorEntriesForDoc(docPath).sort((a, b) => a.folder.localeCompare(b.folder));
  const locked =
    prelocked ??
    (await lockFolderMetaRowsTx(
      tx,
      entries.map((entry) => ({ spaceId, folder: entry.folder })),
    ));

  for (const { folder, childName } of entries) {
    const key = folderLockKey(spaceId, folder);
    const row = locked.get(key);
    if (!row) continue;
    const pages = row.meta?.pages;
    if (!Array.isArray(pages) || pages.some((page) => page === childName || page === '...' || page === 'z...a')) {
      continue;
    }
    const nextMeta = { ...row.meta, pages: [...pages, childName] };
    const nextVersion = row.version + 1;
    const [updated] = await tx
      .update(schema.folderMeta)
      .set({ meta: nextMeta, version: nextVersion, updatedAt: now })
      .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, folder)))
      .returning();
    if (updated) locked.set(key, updated);
  }
}

async function folderStillHasChildTx(
  tx: AppTx,
  spaceId: string,
  folder: string,
  childName: string,
): Promise<boolean> {
  const prefix = folder ? `${folder}/` : '';
  const rows = await tx
    .select({ path: schema.documents.path })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));
  for (const row of rows) {
    if (prefix && !row.path.startsWith(prefix)) continue;
    const rest = prefix ? row.path.slice(prefix.length) : row.path;
    const slash = rest.indexOf('/');
    const directName = slash === -1 ? rest.replace(/\.mdx?$/i, '') : rest.slice(0, slash);
    if (directName === childName) return true;
  }
  return false;
}

async function removeFromFolderMetaTx(
  tx: AppTx,
  spaceId: string,
  docPath: string,
  now: Date,
  prelocked?: Map<string, FolderMetaRow>,
) {
  const rawDir = path.posix.dirname(docPath);
  const folder = rawDir === '.' ? '' : rawDir;
  const childName = path.posix.basename(docPath).replace(/\.mdx?$/i, '');
  const key = folderLockKey(spaceId, folder);
  const locked = prelocked ?? (await lockFolderMetaRowsTx(tx, [{ spaceId, folder }]));
  const row = locked.get(key);
  if (!row || !Array.isArray(row.meta?.pages)) return;
  if (!row.meta.pages.includes(childName)) return;
  if (await folderStillHasChildTx(tx, spaceId, folder, childName)) return;

  const nextPages = row.meta.pages.filter((entry) => entry !== childName);
  const nextMeta = { ...row.meta, pages: nextPages };
  const nextVersion = row.version + 1;
  const [updated] = await tx
    .update(schema.folderMeta)
    .set({ meta: nextMeta, version: nextVersion, updatedAt: now })
    .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, folder)))
    .returning();
  if (updated) locked.set(key, updated);
}

export interface WriteResult {
  path: string;
  url: string;
  version: number;
  docId: string;
}

export interface DocSummary {
  path: string;
  url: string;
  title: string;
  description?: string;
  /** first heading of the body (populated when content is loaded) */
  heading?: string;
  version: number;
  docId: string;
  updatedAt: string;
  lastActor: ActorInfo;
  lastAction: string;
  spaceSlug: string;
}

export interface DocContent extends DocSummary {
  content: string;
}

export interface SpaceStatsSnapshot {
  spaceId: string;
  spaceSlug: string;
  spaceVersion: number;
  signature: string;
  docCount: number;
  revisions: number;
  calls: number;
  docs: DocSummary[];
}

interface SummaryRow {
  id: string;
  path: string;
  title: string;
  description: string;
  version: number;
  updatedByType: DocumentRow['updatedByType'];
  updatedById: string | null;
  updatedByName: string;
  updatedAt: Date;
  lastAction: string | null;
}

function toDocSummary(row: SummaryRow, spaceSlug: string, heading?: string): DocSummary {
  return {
    path: row.path,
    url: spaceDocUrl(row.path, spaceSlug),
    title: row.title || path.posix.basename(row.path).replace(/\.mdx?$/i, ''),
    ...(row.description ? { description: row.description } : {}),
    ...(heading ? { heading } : {}),
    version: row.version,
    docId: row.id,
    updatedAt: row.updatedAt.toISOString(),
    lastActor: rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
    lastAction: row.lastAction ?? 'create',
    spaceSlug,
  };
}

/**
 * Lists metadata summaries for live documents in a space (NEVER selects `documents.content`).
 */
export async function summaries(
  principal: Principal,
  folder = '',
  spaceSlug?: string,
): Promise<DocSummary[]> {
  const db = await ensureDbReady();
  const { space, folder: wanted, knownSpaces } = await authorizeFolder(
    db,
    principal,
    'read',
    folder,
    spaceSlug,
  );

  const rows = await db
    .select({
      id: schema.documents.id,
      path: schema.documents.path,
      title: schema.documents.title,
      description: schema.documents.description,
      version: schema.documents.version,
      updatedByType: schema.documents.updatedByType,
      updatedById: schema.documents.updatedById,
      updatedByName: schema.documents.updatedByName,
      updatedAt: schema.documents.updatedAt,
      lastAction: schema.revisions.action,
    })
    .from(schema.documents)
    .leftJoin(
      schema.revisions,
      and(
        eq(schema.revisions.spaceId, schema.documents.spaceId),
        eq(schema.revisions.documentId, schema.documents.id),
        eq(schema.revisions.version, schema.documents.version),
      ),
    )
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .orderBy(asc(schema.documents.path));

  return rows
    .filter(
      (row) =>
        isWithinSpacePrefixes(space.slug, row.path, principal.pathPrefixes, knownSpaces) &&
        (!wanted || row.path.startsWith(`${wanted}/`)),
    )
    .map((row) => toDocSummary(row, space.slug));
}

/**
 * Fast metadata-only space stats for `/api/stats` (never scans `documents.content`).
 */
export async function getSpaceStats(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
): Promise<SpaceStatsSnapshot> {
  const db = await ensureDbReady();
  const knownSpaces = await listKnownSpaceSlugs(db);
  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'read');

  const [statsRow] = await db
    .select()
    .from(schema.spaceStats)
    .where(eq(schema.spaceStats.spaceId, space.id))
    .limit(1);

  const docs = await summaries(principal, '', space.slug);
  const hasFullSpaceAccess = isWithinSpacePrefixes(space.slug, '', principal.pathPrefixes, knownSpaces);
  const signature = hasFullSpaceAccess
    ? statsRow?.contentSignature || contentSignature(docs)
    : contentSignature(docs);

  return {
    spaceId: space.id,
    spaceSlug: space.slug,
    spaceVersion: statsRow?.version ?? space.version,
    signature,
    docCount: docs.length,
    revisions: statsRow?.revisionCount ?? 0,
    calls: statsRow?.mcpCallCount ?? 0,
    docs,
  };
}

export async function readDoc(principal: Principal, input: string): Promise<DocContent> {
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'read', input);

  const [row] = await db
    .select({
      id: schema.documents.id,
      path: schema.documents.path,
      title: schema.documents.title,
      description: schema.documents.description,
      content: schema.documents.content,
      version: schema.documents.version,
      updatedByType: schema.documents.updatedByType,
      updatedById: schema.documents.updatedById,
      updatedByName: schema.documents.updatedByName,
      updatedAt: schema.documents.updatedAt,
      lastAction: schema.revisions.action,
    })
    .from(schema.documents)
    .leftJoin(
      schema.revisions,
      and(
        eq(schema.revisions.spaceId, schema.documents.spaceId),
        eq(schema.revisions.documentId, schema.documents.id),
        eq(schema.revisions.version, schema.documents.version),
      ),
    )
    .where(
      and(
        eq(schema.documents.spaceId, space.id),
        sql`lower(${schema.documents.path}) = lower(${docPath})`,
        isNull(schema.documents.deletedAt),
      ),
    )
    .limit(1);

  if (!row) {
    throw new DocsError('not_found', `Document not found: ${docPath}`);
  }

  return {
    ...toDocSummary(row, space.slug, firstHeadingOf(row.content)),
    content: row.content,
  };
}

export async function getOutline(principal: Principal, input: string) {
  const doc = await readDoc(principal, input);
  const { body } = splitFrontmatter(doc.content);
  const sections = listSections(body, formatOf(doc.path));
  return {
    path: doc.path,
    title: doc.title,
    version: doc.version,
    outline: sections.map(({ id, title, depth }) => ({ id, title, depth })),
  };
}

export async function readSection(principal: Principal, input: string, heading: string) {
  const doc = await readDoc(principal, input);
  const { body } = splitFrontmatter(doc.content);
  const section = findSection(listSections(body, formatOf(doc.path)), heading);
  return {
    path: doc.path,
    version: doc.version,
    heading: section.title,
    id: section.id,
    depth: section.depth,
    content: body.slice(section.contentStart, section.end).trim(),
  };
}

export interface CreateInput {
  path: string;
  title?: string;
  description?: string;
  /** Markdown body, or a full file starting with frontmatter */
  content: string;
}

export async function createDoc(principal: Principal, input: CreateInput): Promise<WriteResult> {
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path);
  const source = input.content.startsWith('---')
    ? input.content
    : `---\n${stringify({ title: input.title, ...(input.description ? { description: input.description } : {}) })}---\n\n${input.content.trim()}\n`;
  const { data: fm } = validateDocument(source, formatOf(docPath));
  const description = typeof fm.description === 'string' ? fm.description : '';
  const contentHash = hashContent(source);

  return db.transaction(async (tx) => {
    const now = new Date();
    await assertStemFreeTx(tx, space.id, docPath);

    const docId = newDocId();
    try {
      await tx.insert(schema.documents).values({
        id: docId,
        spaceId: space.id,
        path: docPath,
        title: fm.title,
        description,
        content: source,
        frontmatter: fm,
        contentHash,
        version: 1,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${docPath}`);
      }
      throw error;
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: docId,
      path: docPath,
      title: fm.title,
      description,
      content: source,
      frontmatter: fm,
      contentHash,
      version: 1,
      action: 'create',
      summary: '新建文档',
      actor: principal.actor,
      createdAt: now,
    });

    await ensureListedTx(tx, space.id, docPath, now);
    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: docPath,
      url: spaceDocUrl(docPath, space.slug),
      version: 1,
      docId,
    };
  });
}

export interface PatchInput {
  path: string;
  heading: string;
  content: string;
  mode?: PatchMode;
  expectedVersion: number;
}

export async function patchSection(principal: Principal, input: PatchInput): Promise<WriteResult> {
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'patch_section requires an integer expectedVersion');
  }
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', `Document not found: ${docPath}`);
    }

    checkVersion(input.expectedVersion, row.version, row.path, row.content);

    const { body } = splitFrontmatter(row.content);
    const format = formatOf(row.path);
    const sections = listSections(body, format);
    const section = findSection(sections, input.heading);
    const nextBody = patchSectionBody(body, section, input.content, input.mode ?? 'replace');
    const next = row.content.slice(0, row.content.length - body.length) + nextBody;
    const { data: fm } = validateDocument(next, format);

    const following = sections.filter((other) => other.start >= section.end).map((other) => other.title);
    const remaining = listSections(nextBody, format).map((other) => other.title);
    const tail = remaining.slice(remaining.length - following.length);
    if (following.length > 0 && following.some((title, index) => tail[index] !== title)) {
      throw new DocsError(
        'invalid_content',
        'The new content would swallow the following sections, check for an unclosed code fence or comment',
      );
    }

    const now = new Date();
    const nextVersion = row.version + 1;
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(next);

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning({ id: schema.documents.id });

    if (updated.length === 0) {
      checkVersion(input.expectedVersion, row.version + 1, row.path, row.content);
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      description,
      content: next,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'patch_section',
      summary: `章节「${section.title}」· ${input.mode ?? 'replace'}`,
      actor: principal.actor,
      createdAt: now,
    });

    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: row.path,
      url: spaceDocUrl(row.path, space.slug),
      version: nextVersion,
      docId: row.id,
    };
  });
}

export async function replaceDoc(
  principal: Principal,
  input: { path: string; content: string; expectedVersion: number; summary?: string },
): Promise<WriteResult> {
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'replace_doc requires an integer expectedVersion');
  }
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path);
  const { data: fm } = validateDocument(input.content, formatOf(docPath));
  const description = typeof fm.description === 'string' ? fm.description : '';
  const contentHash = hashContent(input.content);

  return db.transaction(async (tx) => {
    const now = new Date();
    const nextVersion = input.expectedVersion + 1;

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: input.content,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          eq(schema.documents.version, input.expectedVersion),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning();

    if (updated.length === 0) {
      const [current] = await tx
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.spaceId, space.id),
            sql`lower(${schema.documents.path}) = lower(${docPath})`,
            isNull(schema.documents.deletedAt),
          ),
        )
        .limit(1);
      if (!current) {
        throw new DocsError('not_found', `Document not found: ${docPath}`);
      }
      checkVersion(input.expectedVersion, current.version, current.path, current.content);
    }

    const saved = updated[0];
    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: saved.id,
      path: saved.path,
      title: fm.title,
      description,
      content: input.content,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'replace',
      summary: input.summary?.slice(0, 120) || '整篇替换',
      actor: principal.actor,
      createdAt: now,
    });

    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: saved.path,
      url: spaceDocUrl(saved.path, space.slug),
      version: nextVersion,
      docId: saved.id,
    };
  });
}

export async function updateFrontmatter(
  principal: Principal,
  input: { path: string; set: Record<string, unknown>; expectedVersion?: number },
): Promise<WriteResult> {
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', `Document not found: ${docPath}`);
    }
    checkVersion(input.expectedVersion, row.version, row.path, row.content);

    const { yaml, body } = splitFrontmatter(row.content);
    const document = parseDocument(yaml);
    for (const [key, value] of Object.entries(input.set)) {
      if (value === null) document.delete(key);
      else document.set(key, value);
    }
    const next = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
    const { data: fm } = validateDocument(next, formatOf(row.path));
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(next);
    const now = new Date();
    const nextVersion = row.version + 1;

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning({ id: schema.documents.id });

    if (updated.length === 0) {
      checkVersion(input.expectedVersion ?? row.version, row.version + 1, row.path, row.content);
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      description,
      content: next,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'update_frontmatter',
      summary: `更新 frontmatter: ${Object.keys(input.set).join(', ')}`,
      actor: principal.actor,
      createdAt: now,
    });

    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: row.path,
      url: spaceDocUrl(row.path, space.slug),
      version: nextVersion,
      docId: row.id,
    };
  });
}

export async function moveDoc(
  principal: Principal,
  input: { from: string; to: string; expectedVersion?: number },
): Promise<WriteResult> {
  const db = await ensureDbReady();
  const sourceAuth = await authorizeDoc(db, principal, 'tree', input.from);
  const targetAuth = await authorizeDoc(db, principal, 'tree', input.to);

  if (formatOf(sourceAuth.docPath) !== formatOf(targetAuth.docPath)) {
    throw new DocsError('bad_request', 'move_doc cannot change the file extension');
  }

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, sourceAuth.space.id),
          sql`lower(${schema.documents.path}) = lower(${sourceAuth.docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', `Document not found: ${sourceAuth.docPath}`);
    }

    checkVersion(input.expectedVersion, row.version, row.path, row.content);

    if (
      sourceAuth.space.id === targetAuth.space.id &&
      row.path.toLowerCase() === targetAuth.docPath.toLowerCase()
    ) {
      throw new DocsError('already_exists', `A document already exists at ${targetAuth.docPath}`);
    }

    await assertStemFreeTx(tx, targetAuth.space.id, targetAuth.docPath, row.id);

    const fromRawDir = path.posix.dirname(row.path);
    const fromFolder = fromRawDir === '.' ? '' : fromRawDir;
    const toRawDir = path.posix.dirname(targetAuth.docPath);
    const toFolder = toRawDir === '.' ? '' : toRawDir;

    const foldersToLock: Array<{ spaceId: string; folder: string }> = [
      { spaceId: sourceAuth.space.id, folder: fromFolder },
      ...ancestorEntriesForDoc(targetAuth.docPath).map((entry) => ({
        spaceId: targetAuth.space.id,
        folder: entry.folder,
      })),
    ];
    const lockedMeta = await lockFolderMetaRowsTx(tx, foldersToLock);

    const now = new Date();
    const nextVersion = row.version + 1;

    try {
      await tx
        .update(schema.documents)
        .set({
          spaceId: targetAuth.space.id,
          path: targetAuth.docPath,
          version: nextVersion,
          updatedByType: principal.actor.type,
          updatedById: principal.actor.id,
          updatedByName: principal.actor.name,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.documents.id, row.id),
            eq(schema.documents.version, row.version),
            isNull(schema.documents.deletedAt),
          ),
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${targetAuth.docPath}`);
      }
      throw error;
    }

    await insertRevisionTx(tx, {
      spaceId: targetAuth.space.id,
      documentId: row.id,
      path: targetAuth.docPath,
      title: row.title,
      description: row.description,
      content: row.content,
      frontmatter: row.frontmatter,
      contentHash: row.contentHash,
      version: nextVersion,
      action: 'move',
      summary: `移动 ${row.path} → ${targetAuth.docPath}`,
      actor: principal.actor,
      createdAt: now,
    });

    if (sourceAuth.space.id === targetAuth.space.id && fromFolder === toFolder) {
      const key = folderLockKey(sourceAuth.space.id, fromFolder);
      const metaRow = lockedMeta.get(key);
      if (metaRow && Array.isArray(metaRow.meta?.pages)) {
        const oldName = path.posix.basename(row.path).replace(/\.mdx?$/i, '');
        const newName = path.posix.basename(targetAuth.docPath).replace(/\.mdx?$/i, '');
        const pages = metaRow.meta.pages as unknown[];
        let changed = false;
        let nextPages = [...pages];
        if (nextPages.includes(oldName)) {
          if (nextPages.includes(newName)) {
            nextPages = nextPages.filter((entry) => entry !== oldName);
          } else {
            nextPages = nextPages.map((entry) => (entry === oldName ? newName : entry));
          }
          changed = true;
        } else if (!nextPages.some((entry) => entry === newName || entry === '...' || entry === 'z...a')) {
          nextPages.push(newName);
          changed = true;
        }
        if (changed) {
          await tx
            .update(schema.folderMeta)
            .set({
              meta: { ...metaRow.meta, pages: nextPages },
              version: metaRow.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.folderMeta.spaceId, sourceAuth.space.id),
                eq(schema.folderMeta.folder, fromFolder),
              ),
            );
        }
      }
    } else {
      await removeFromFolderMetaTx(tx, sourceAuth.space.id, row.path, now, lockedMeta);
      await ensureListedTx(tx, targetAuth.space.id, targetAuth.docPath, now, lockedMeta);
    }

    const spaceIds = [...new Set([sourceAuth.space.id, targetAuth.space.id])].sort();
    for (const spaceId of spaceIds) {
      await bumpSpaceStatsTx(tx, spaceId, now);
    }

    return {
      path: targetAuth.docPath,
      url: spaceDocUrl(targetAuth.docPath, targetAuth.space.slug),
      version: nextVersion,
      docId: row.id,
    };
  });
}

/** Sets the `pages` order of a folder's `folder_meta` row with optional optimistic locking. */
export async function reorderTree(
  principal: Principal,
  input: { folder: string; pages: string[]; expectedVersion?: number },
): Promise<{ folder: string; pages: string[]; version: number }> {
  const db = await ensureDbReady();
  const { space, folder } = await authorizeFolder(db, principal, 'tree', input.folder);

  if (
    input.expectedVersion !== undefined &&
    (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
  ) {
    throw new DocsError('bad_request', 'expectedVersion must be a non-negative integer');
  }

  const item = /^(\.\.\.|z\.\.\.a|---[^\n]{0,60}---|[\p{L}\p{N}_][\p{L}\p{N}_.-]*)$/u;
  if (
    input.pages.length > 200 ||
    input.pages.some(
      (page) => !item.test(page) || (page.includes('..') && page !== '...' && page !== 'z...a'),
    )
  ) {
    throw new DocsError(
      'bad_request',
      'pages may hold child names, "...", "z...a" or "---Separator---" entries',
    );
  }

  return db.transaction(async (tx) => {
    const docPaths = await tx
      .select({ path: schema.documents.path })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));

    const prefix = folder ? `${folder}/` : '';
    const children = new Set<string>();
    for (const { path: docPath } of docPaths) {
      if (prefix && !docPath.startsWith(prefix)) continue;
      const rest = prefix ? docPath.slice(prefix.length) : docPath;
      const slash = rest.indexOf('/');
      const directName = slash === -1 ? rest.replace(/\.mdx?$/i, '') : rest.slice(0, slash);
      if (directName) children.add(directName);
    }

    const [existingMeta] = await tx
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, space.id), eq(schema.folderMeta.folder, folder)))
      .for('update')
      .limit(1);

    if (folder !== '' && children.size === 0 && !existingMeta) {
      throw new DocsError('not_found', `Folder not found: ${folder}`);
    }

    const missing = input.pages.filter(
      (page) => !page.startsWith('---') && page !== '...' && page !== 'z...a' && !children.has(page),
    );
    if (missing.length > 0) {
      throw new DocsError('not_found', `Not in this folder: ${missing.join(', ')}`);
    }

    const currentVersion = existingMeta?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new DocsError(
        'version_conflict',
        `Version conflict on folder "${folder || '.'}": expected v${input.expectedVersion}, current is v${currentVersion}.`,
        {
          expectedVersion: input.expectedVersion,
          currentVersion,
        },
      );
    }

    const pages = input.pages.some((page) => page === '...' || page === 'z...a')
      ? [...input.pages]
      : [...input.pages, '...'];
    const now = new Date();
    const nextVersion = currentVersion + 1;

    if (existingMeta) {
      const updated = await tx
        .update(schema.folderMeta)
        .set({
          meta: { ...existingMeta.meta, pages },
          version: nextVersion,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.folderMeta.spaceId, space.id),
            eq(schema.folderMeta.folder, folder),
            eq(schema.folderMeta.version, existingMeta.version),
          ),
        )
        .returning({ version: schema.folderMeta.version });

      if (updated.length === 0) {
        throw new DocsError(
          'version_conflict',
          `Version conflict on folder "${folder || '.'}". Retry with the latest version.`,
          { currentVersion: currentVersion + 1 },
        );
      }
    } else {
      try {
        await tx.insert(schema.folderMeta).values({
          spaceId: space.id,
          folder,
          meta: { pages },
          version: nextVersion,
          updatedAt: now,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DocsError(
            'version_conflict',
            `Version conflict on folder "${folder || '.'}". Retry with the latest version.`,
            { currentVersion: 1 },
          );
        }
        throw error;
      }
    }

    await bumpSpaceStatsTx(tx, space.id, now);
    return { folder: folder || '.', pages, version: nextVersion };
  });
}

/** Soft delete: sets `deleted_at = now()`, records a revision, and updates folder_meta + space_stats. */
export async function deleteDoc(
  principal: Principal,
  input: { path: string; expectedVersion?: number },
): Promise<WriteResult & { deleted: true }> {
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'delete', input.path);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', `Document not found: ${docPath}`);
    }

    checkVersion(input.expectedVersion, row.version, row.path, row.content);

    const now = new Date();
    const nextVersion = row.version + 1;

    await tx
      .update(schema.documents)
      .set({
        deletedAt: now,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      );

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: row.id,
      path: row.path,
      title: row.title,
      description: row.description,
      content: row.content,
      frontmatter: row.frontmatter,
      contentHash: row.contentHash,
      version: nextVersion,
      action: 'delete',
      summary: '软删除',
      actor: principal.actor,
      createdAt: now,
    });

    await removeFromFolderMetaTx(tx, space.id, row.path, now);
    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: row.path,
      url: spaceDocUrl(row.path, space.slug),
      version: nextVersion,
      docId: row.id,
      deleted: true,
    };
  });
}

/** Finds the live document at `(spaceId, docPath)`, or the most recently updated soft-deleted one. */
async function locateDoc(
  db: AppDbOrTx,
  spaceId: string,
  docPath: string,
  forUpdate = false,
): Promise<DocumentRow | null> {
  const baseQuery = db
    .select()
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.spaceId, spaceId),
        sql`lower(${schema.documents.path}) = lower(${docPath})`,
      ),
    )
    .orderBy(sql`(${schema.documents.deletedAt} IS NOT NULL) ASC`, desc(schema.documents.updatedAt))
    .limit(1);

  const rows = forUpdate ? await baseQuery.for('update') : await baseQuery;
  return rows[0] ?? null;
}

export async function listRevisions(
  principal: Principal,
  input: string,
): Promise<{
  path: string;
  currentVersion: number;
  deleted: boolean;
  revisions: RevisionMeta[];
}> {
  const db = await ensureDbReady();
  const { space, docPath, knownSpaces } = await authorizeDoc(db, principal, 'read', input);
  const doc = await locateDoc(db, space.id, docPath);
  if (!doc) {
    throw new DocsError('not_found', `No history for ${docPath}`);
  }

  const rows = await db
    .select({
      id: schema.revisions.id,
      spaceId: schema.revisions.spaceId,
      documentId: schema.revisions.documentId,
      path: schema.revisions.path,
      title: schema.revisions.title,
      description: schema.revisions.description,
      version: schema.revisions.version,
      action: schema.revisions.action,
      summary: schema.revisions.summary,
      actorType: schema.revisions.actorType,
      actorId: schema.revisions.actorId,
      actorName: schema.revisions.actorName,
      restoredFrom: schema.revisions.restoredFrom,
      createdAt: schema.revisions.createdAt,
    })
    .from(schema.revisions)
    .where(and(eq(schema.revisions.spaceId, space.id), eq(schema.revisions.documentId, doc.id)))
    .orderBy(desc(schema.revisions.version));

  const revisions = rows
    .filter((row) => isWithinSpacePrefixes(space.slug, row.path, principal.pathPrefixes, knownSpaces))
    .map(rowToRevisionMeta);

  return {
    path: doc.path,
    currentVersion: doc.version,
    deleted: doc.deletedAt !== null,
    revisions,
  };
}

export async function getRevision(
  principal: Principal,
  input: string,
  version: number,
): Promise<Revision> {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DocsError('bad_request', 'Invalid revision version');
  }
  const db = await ensureDbReady();
  const { space, docPath, knownSpaces } = await authorizeDoc(db, principal, 'read', input);
  const doc = await locateDoc(db, space.id, docPath);
  if (!doc) {
    throw new DocsError('not_found', `No history for ${docPath}`);
  }

  const [rev] = await db
    .select()
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.spaceId, space.id),
        eq(schema.revisions.documentId, doc.id),
        eq(schema.revisions.version, version),
      ),
    )
    .limit(1);

  if (!rev) {
    throw new DocsError('not_found', `Revision v${version} does not exist`);
  }
  if (!isWithinSpacePrefixes(space.slug, rev.path, principal.pathPrefixes, knownSpaces)) {
    throw new DocsError(
      'forbidden',
      `Path is outside the allowed prefixes of this key: ${space.slug}/${rev.path}`,
    );
  }
  return rowToRevision(rev);
}

/** Restores content of an older revision as a new version; stays in the current space/path. */
export async function restoreRevision(
  principal: Principal,
  input: { path: string; version: number; expectedVersion?: number },
): Promise<WriteResult> {
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new DocsError('bad_request', 'restore_revision requires a positive integer version');
  }
  const db = await ensureDbReady();
  const { space, docPath, knownSpaces } = await authorizeDoc(db, principal, 'admin', input.path);

  return db.transaction(async (tx) => {
    const doc = await locateDoc(tx, space.id, docPath, true);
    if (!doc) {
      throw new DocsError('not_found', `No history for ${docPath}`);
    }

    checkVersion(
      input.expectedVersion,
      doc.version,
      doc.path,
      doc.deletedAt === null ? doc.content : undefined,
    );

    const [targetRev] = await tx
      .select()
      .from(schema.revisions)
      .where(
        and(
          eq(schema.revisions.spaceId, space.id),
          eq(schema.revisions.documentId, doc.id),
          eq(schema.revisions.version, input.version),
        ),
      )
      .limit(1);

    if (!targetRev) {
      throw new DocsError('not_found', `Revision v${input.version} does not exist`);
    }
    if (!isWithinSpacePrefixes(space.slug, targetRev.path, principal.pathPrefixes, knownSpaces)) {
      throw new DocsError(
        'forbidden',
        `Path is outside the allowed prefixes of this key: ${space.slug}/${targetRev.path}`,
      );
    }

    const wasDeleted = doc.deletedAt !== null;
    if (wasDeleted) {
      await assertStemFreeTx(tx, space.id, doc.path, doc.id);
    }

    const { data: fm } = validateDocument(targetRev.content, formatOf(doc.path));
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(targetRev.content);
    const now = new Date();
    const nextVersion = doc.version + 1;

    try {
      await tx
        .update(schema.documents)
        .set({
          title: fm.title,
          description,
          content: targetRev.content,
          frontmatter: fm,
          contentHash,
          version: nextVersion,
          deletedAt: null,
          updatedByType: principal.actor.type,
          updatedById: principal.actor.id,
          updatedByName: principal.actor.name,
          updatedAt: now,
        })
        .where(and(eq(schema.documents.id, doc.id), eq(schema.documents.version, doc.version)));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${doc.path}`);
      }
      throw error;
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: doc.id,
      path: doc.path,
      title: fm.title,
      description,
      content: targetRev.content,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'restore',
      summary: `恢复自 v${input.version}`,
      actor: principal.actor,
      restoredFrom: input.version,
      createdAt: now,
    });

    if (wasDeleted) {
      await ensureListedTx(tx, space.id, doc.path, now);
    }
    await bumpSpaceStatsTx(tx, space.id, now);

    return {
      path: doc.path,
      url: spaceDocUrl(doc.path, space.slug),
      version: nextVersion,
      docId: doc.id,
    };
  });
}

export async function listDeleted(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
): Promise<Array<{ path: string; version: number; updatedAt: string; lastActor: ActorInfo }>> {
  const db = await ensureDbReady();
  const knownSpaces = await listKnownSpaceSlugs(db);
  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'read');

  const liveRows = await db
    .select({ path: schema.documents.path })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  const liveLower = new Set(liveRows.map((row) => row.path.toLowerCase()));

  const deletedRows = await db
    .select({
      path: schema.documents.path,
      version: schema.documents.version,
      updatedAt: schema.documents.updatedAt,
      updatedByType: schema.documents.updatedByType,
      updatedById: schema.documents.updatedById,
      updatedByName: schema.documents.updatedByName,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNotNull(schema.documents.deletedAt)))
    .orderBy(desc(schema.documents.updatedAt));

  const seen = new Set<string>();
  const out: Array<{ path: string; version: number; updatedAt: string; lastActor: ActorInfo }> = [];
  for (const row of deletedRows) {
    const key = row.path.toLowerCase();
    if (liveLower.has(key) || seen.has(key)) continue;
    if (!isWithinSpacePrefixes(space.slug, row.path, principal.pathPrefixes, knownSpaces)) continue;
    seen.add(key);
    out.push({
      path: row.path,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      lastActor: rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
    });
  }
  return out;
}

export interface TreeNode {
  type: 'folder' | 'page';
  name: string;
  path: string;
  title: string;
  version?: number;
  url?: string;
  children?: TreeNode[];
}

/**
 * Returns the space tree ordered by `folder_meta` and pruned to `principal.pathPrefixes`.
 * Queries ONLY metadata columns (`documents.id, path, title, version`) — NEVER `documents.content`.
 */
export async function getTree(
  principal: Principal,
  folder = '',
  spaceSlug?: string,
): Promise<TreeNode[]> {
  const db = await ensureDbReady();
  const { space, folder: start, knownSpaces } = await authorizeFolder(
    db,
    principal,
    'read',
    folder,
    spaceSlug,
  );

  const [docRows, metaRows] = await Promise.all([
    db
      .select({
        path: schema.documents.path,
        title: schema.documents.title,
        version: schema.documents.version,
      })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
      .orderBy(asc(schema.documents.path)),
    db
      .select({
        folder: schema.folderMeta.folder,
        meta: schema.folderMeta.meta,
      })
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.spaceId, space.id)),
  ]);

  const visiblePages = docRows.filter(
    (row) =>
      isWithinSpacePrefixes(space.slug, row.path, principal.pathPrefixes, knownSpaces) &&
      (!start || row.path.startsWith(`${start}/`)),
  );

  const folderSet = new Set<string>();
  for (const page of visiblePages) {
    const parts = page.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      folderSet.add(parts.slice(0, i).join('/'));
    }
  }
  const allFolders = [...folderSet].sort();

  const metaByFolder = new Map<string, { title?: string; pages?: string[] }>();
  for (const row of metaRows) {
    const meta = row.meta ?? {};
    metaByFolder.set(row.folder, {
      title: typeof meta.title === 'string' ? meta.title : undefined,
      pages: Array.isArray(meta.pages)
        ? meta.pages.filter((entry): entry is string => typeof entry === 'string')
        : undefined,
    });
  }

  function build(parent: string): TreeNode[] {
    const nodes: TreeNode[] = visiblePages
      .filter((page) => path.posix.dirname(page.path) === (parent || '.'))
      .map((page) => ({
        type: 'page',
        name: path.posix.basename(page.path).replace(/\.mdx?$/i, ''),
        path: page.path,
        title: page.title || path.posix.basename(page.path).replace(/\.mdx?$/i, ''),
        version: page.version,
        url: spaceDocUrl(page.path, space.slug),
      }));

    for (const child of allFolders.filter((entry) => path.posix.dirname(entry) === (parent || '.'))) {
      const children = build(child);
      if (children.length === 0) continue;
      const meta = metaByFolder.get(child);
      const name = path.posix.basename(child);
      nodes.push({
        type: 'folder',
        name,
        path: child,
        title: meta?.title ?? name,
        children,
      });
    }

    const order = metaByFolder.get(parent)?.pages ?? [];
    const rank = (node: TreeNode) => {
      const index = order.indexOf(node.name);
      if (index >= 0) return index;
      const rest = order.indexOf('...');
      return rest >= 0 ? rest : order.length;
    };

    return nodes.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  return build(start);
}

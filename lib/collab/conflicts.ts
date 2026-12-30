import { and, desc, eq, gt } from 'drizzle-orm';
import { isPathAllowedInSpace, type Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import { DocsError } from '../errors';
import { findParticipantSpace, loadSpacePages, notFound, pageAllows, requireSignedIn } from './access';
import type { ConflictReport } from './types';

const REVISION_LIMIT = 20;

/** What happened to a page since `baseVersion`, so a refused write can be explained. */
export async function describeConflict(
  principal: Principal,
  input: { documentId: string; baseVersion: number },
): Promise<ConflictReport> {
  requireSignedIn(principal);
  const { documentId, baseVersion } = input;
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1) {
    throw new DocsError('bad_request', '"baseVersion" must be a positive integer');
  }
  const db = await ensureDbReady();
  const [document] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId)).limit(1);
  const found = document ? await findParticipantSpace(db, principal, { id: document.spaceId }) : null;
  if (!found) throw notFound();
  const pages = await loadSpacePages(db, found.space);
  if (!pageAllows(pages, principal, found.memberRole, documentId)) throw notFound();

  const sameDocument = and(
    eq(schema.revisions.spaceId, found.space.id),
    eq(schema.revisions.documentId, documentId),
  );
  const [[base], newer] = await Promise.all([
    db
      .select({ path: schema.revisions.path })
      .from(schema.revisions)
      .where(and(sameDocument, eq(schema.revisions.version, baseVersion)))
      .limit(1),
    db
      .select({
        path: schema.revisions.path,
        version: schema.revisions.version,
        actorName: schema.revisions.actorName,
        actorType: schema.revisions.actorType,
        action: schema.revisions.action,
        summary: schema.revisions.summary,
        createdAt: schema.revisions.createdAt,
      })
      .from(schema.revisions)
      .where(and(sameDocument, gt(schema.revisions.version, baseVersion)))
      .orderBy(desc(schema.revisions.version))
      .limit(REVISION_LIMIT),
  ]);

  const state = document.deletedAt ? 'deleted' : document.version !== baseVersion ? 'changed' : 'unchanged';
  return {
    state,
    documentId,
    title: document.title,
    path: document.path,
    baseVersion,
    currentVersion: document.version,
    moved: base !== undefined && base.path !== document.path,
    revisions: newer
      .filter((row) => isPathAllowedInSpace(principal, found.space.id, row.path))
      .map((row) => ({
        version: row.version,
        actorName: row.actorName,
        actorType: row.actorType,
        action: row.action,
        summary: row.summary,
        createdAt: row.createdAt.toISOString(),
      })),
    currentContent: state === 'deleted' ? '' : document.content,
  };
}

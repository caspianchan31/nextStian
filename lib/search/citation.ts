import { and, eq, isNull } from 'drizzle-orm';
import { isPathAllowedInSpace, type Principal } from '../auth/types';
import { assertNoNul } from '../auth/guard';
import { ensureDbReady, schema } from '../db';
import { getRevision, NOT_FOUND_MESSAGE, resolveAuthorizedSpaceWithRole } from '../docs/service';
import type { Revision } from '../docs/revisions';
import { DocsError } from '../errors';
import { describePages, readablePages } from './pages';

export type Citation =
  | { status: 'current'; url: string; currentVersion: number }
  | { status: 'stale'; url: string; currentVersion: number; revision?: Revision };

const notFound = () => new DocsError('not_found', NOT_FOUND_MESSAGE);

/**
 * Resolves `(page ID, version)` to the page's present URL, which survives renames and moves.
 * Unknown, deleted and unreadable pages all give the same `not_found`. The text of an older
 * revision goes only to callers who could read it in the page history; anonymous readers are
 * told that the page has changed.
 */
export async function resolveCitation(principal: Principal, pageId: string, version: number): Promise<Citation> {
  assertNoNul(pageId, 'Page ID');
  if (!Number.isSafeInteger(version) || version < 1) throw notFound();
  const db = await ensureDbReady();
  const [target] = await db
    .select({ slug: schema.spaces.slug })
    .from(schema.documents)
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .where(and(eq(schema.documents.id, pageId), isNull(schema.documents.deletedAt)))
    .limit(1);
  if (!target) throw notFound();

  let scope;
  try {
    const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, target.slug, 'read');
    scope = { space, memberRole };
  } catch (error) {
    if (error instanceof DocsError && error.code === 'forbidden') throw notFound();
    throw error;
  }
  const page = (await readablePages(db, principal, [scope], [pageId])).get(pageId);
  if (!page || !isPathAllowedInSpace(principal, scope.space.id, page.path) || version > page.version) throw notFound();

  const url = (await describePages(db, principal, scope, [page])).get(page.id)!.url;
  if (version === page.version) return { status: 'current', url, currentVersion: page.version };
  const stale = { status: 'stale' as const, url, currentVersion: page.version };
  if (principal.kind === 'anonymous') return stale;
  try {
    return { ...stale, revision: await getRevision(principal, page.path, version, target.slug) };
  } catch (error) {
    if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) return stale;
    throw error;
  }
}

import { and, eq, isNull, sql } from 'drizzle-orm';
import { isPathAllowedInSpace, type Principal } from '../auth/types';
import { schema } from '../db';
import { resolveAuthorizedSpaceWithRole } from '../docs/service';
import { DocsError } from '../errors';
import { describePages, readablePages } from '../search/pages';
import { authorizeAssetDelete } from './service';

export interface AssetReference {
  title: string;
  url: string;
  spaceSlug: string;
}

export interface AssetReferences {
  pages: AssetReference[];
  /** Referencing pages the caller may not read. Only their number is reported. */
  hiddenCount: number;
}

/** Live pages in any space whose source mentions the asset. */
export async function listAssetReferences(
  principal: Principal,
  spaceSlug: string,
  assetId: string,
): Promise<AssetReferences> {
  const { db } = await authorizeAssetDelete(principal, spaceSlug, assetId);

  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      path: schema.documents.path,
      slug: schema.spaces.slug,
    })
    .from(schema.documents)
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .where(and(isNull(schema.documents.deletedAt), sql`strpos(${schema.documents.content}, ${assetId}) > 0`))
    .orderBy(schema.spaces.slug, schema.documents.path);

  const pages: AssetReference[] = [];
  for (const slug of new Set(rows.map((row) => row.slug))) {
    let scope;
    try {
      const resolved = await resolveAuthorizedSpaceWithRole(db, principal, slug, 'read');
      scope = { space: resolved.space, memberRole: resolved.memberRole };
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) continue;
      throw error;
    }
    const inSpace = rows.filter((row) => row.slug === slug);
    const readable = await readablePages(db, principal, [scope], inSpace.map((row) => row.id));
    const visible = inSpace.flatMap((row) => {
      const page = readable.get(row.id);
      return page && isPathAllowedInSpace(principal, row.spaceId, row.path) ? [page] : [];
    });
    if (visible.length === 0) continue;
    const links = await describePages(db, principal, scope, visible);
    for (const page of visible) pages.push({ title: page.title, url: links.get(page.id)!.url, spaceSlug: slug });
  }

  return { pages, hiddenCount: rows.length - pages.length };
}

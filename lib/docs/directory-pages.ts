import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import type { Principal, SpaceRole, SpaceVisibility } from '../auth/types';
import { schema, type AppDbOrTx } from '../db';
import { assertRowPropertiesTx } from './database-rows';
import { canReadPageChain, listPagePermissionsForSpace } from './page-permissions';

const pageStem = (docPath: string) => docPath.replace(/\.mdx?$/i, '');

/**
 * Attaches pages created by one write to their directory pages, with the rule `createDoc` uses:
 * `guides/x.mdx` goes under `guides.mdx` when the writer may edit both. It runs once every page
 * of the write exists, so a parent and its children created together link up in any order.
 * Shallow pages go first, so each edit check sees the finished chain above it. Without `access`
 * the caller is a trusted system import and page checks are skipped.
 * Imports pass `checkRows: false` because they already store database row properties as given.
 */
export async function attachToDirectoryPagesTx(
  db: AppDbOrTx,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  documentIds: readonly string[],
  access: { principal: Principal; memberRole: SpaceRole | null } | null,
  { checkRows = true }: { checkRows?: boolean } = {},
): Promise<void> {
  if (documentIds.length === 0) return;
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
      frontmatter: schema.documents.frontmatter,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  type Row = (typeof rows)[number];
  const documentsById = new Map(rows.map((row) => [row.id, row]));
  const pageIdsByStem = new Map(rows.map((row) => [pageStem(row.path).toLowerCase(), row.id]));
  const pending = [...new Set(documentIds)]
    .map((id) => documentsById.get(id))
    .filter((row): row is Row => Boolean(row && !row.parentId))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  if (pending.length === 0) return;
  const grants = access ? await listPagePermissionsForSpace(db, space.id) : new Map();

  for (const row of pending) {
    const stem = pageStem(row.path);
    if (path.posix.basename(stem).toLowerCase() === 'index') continue;
    const directory = path.posix.dirname(stem).replace(/^\.\/?$/, '').toLowerCase();
    const parentId = directory ? pageIdsByStem.get(directory) : undefined;
    const parent = parentId ? documentsById.get(parentId) : undefined;
    if (!parent || parent.id === row.id) continue;
    if (
      access &&
      !(
        canReadPageChain(access.principal, space, access.memberRole, parent, grants, documentsById, parent.path, 'edit') &&
        canReadPageChain(access.principal, space, access.memberRole, row, grants, documentsById, row.path, 'edit')
      )
    ) {
      continue;
    }
    if (checkRows) await assertRowPropertiesTx(db, space.id, parent.id, null, row.frontmatter);
    await db
      .update(schema.documents)
      .set({ parentId: parent.id })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.spaceId, space.id),
          isNull(schema.documents.parentId),
        ),
      );
    documentsById.set(row.id, { ...row, parentId: parent.id });
  }
}

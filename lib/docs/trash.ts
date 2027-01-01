import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { settlePurgedPageAssetsTx } from '../assets/purged-page';
import {
  canManageSpace,
  canWriteSpaceWithRole,
  type ActorInfo,
  type Principal,
  type SpaceRole,
} from '../auth/types';
import { recordAuditEvent, principalAuditActor } from '../audit/service';
import { ensureDbReady, schema, type AppDbOrTx } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { canReadPageChain, listPagePermissionsForSpace } from './page-permissions';
import { rowToActor } from './revisions';
import {
  bumpSpaceStatsTx,
  lockSpaceForWriteTx,
  NOT_FOUND_MESSAGE,
  resolveAuthorizedSpaceWithRole,
  restoreRevision,
  type WriteResult,
} from './service';
import { assertNoNul } from './validate';

/**
 * Why a deleted page can or cannot come back at its old path.
 * - `path_taken`: a live page now uses the same path.
 * - `parent_deleted`: the parent page is in the recycle bin too; restore it first.
 * - `superseded`: the same path was deleted again later; that newer copy is the one a restore uses.
 */
export type TrashStatus = 'restorable' | 'path_taken' | 'parent_deleted' | 'superseded';

export interface TrashItem {
  docId: string;
  path: string;
  title: string;
  version: number;
  deletedAt: string;
  deletedBy: ActorInfo;
  status: TrashStatus;
  parent: { docId: string; path: string; title: string; deleted: boolean } | null;
}

export interface TrashListing {
  canPurge: boolean;
  items: TrashItem[];
}

const stemOf = (docPath: string) => docPath.replace(/\.mdx?$/i, '').toLowerCase();

/** Same rule as `restoreRevision`: signed-in people need `delete`, API keys need `admin`. */
function canRestoreInSpace(principal: Principal, space: SpaceRow, memberRole: SpaceRole | null): boolean {
  if (principal.kind === 'api_key' && principal.writeMode === 'propose') return false;
  return canWriteSpaceWithRole(principal, space, principal.kind === 'user' ? 'delete' : 'admin', memberRole);
}

async function openTrash(db: AppDbOrTx, principal: Principal, spaceSlug: string) {
  assertNoNul(spaceSlug, 'Space');
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');
  if (!canRestoreInSpace(principal, space, memberRole)) {
    throw new DocsError('forbidden', 'Restoring deleted pages needs the "delete" permission in this space');
  }
  return { space, memberRole };
}

/**
 * Deleted pages the principal may restore, newest deletion first. The page and every ancestor,
 * deleted ones included, must pass the page ACL, so a restricted page never shows up here.
 */
async function loadTrash(
  db: AppDbOrTx,
  principal: Principal,
  space: SpaceRow,
  memberRole: SpaceRole | null,
): Promise<TrashItem[]> {
  const [rows, grantsByDocument] = await Promise.all([
    db
      .select({
        id: schema.documents.id,
        spaceId: schema.documents.spaceId,
        parentId: schema.documents.parentId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
        title: schema.documents.title,
        version: schema.documents.version,
        deletedAt: schema.documents.deletedAt,
        updatedAt: schema.documents.updatedAt,
        updatedByType: schema.documents.updatedByType,
        updatedById: schema.documents.updatedById,
        updatedByName: schema.documents.updatedByName,
      })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, space.id))
      .orderBy(desc(schema.documents.updatedAt)),
    listPagePermissionsForSpace(db, space.id),
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const liveStems = new Set(rows.filter((row) => !row.deletedAt).map((row) => stemOf(row.path)));

  // `restoreRevision` finds a deleted path by its most recently updated row, so only that one is restorable.
  const newestByPath = new Set<string>();
  const visible: Array<{ row: (typeof rows)[number]; superseded: boolean }> = [];
  for (const row of rows) {
    if (!row.deletedAt) continue;
    const key = row.path.toLowerCase();
    const superseded = newestByPath.has(key);
    newestByPath.add(key);
    if (!canReadPageChain(principal, space, memberRole, row, grantsByDocument, byId, row.path, 'manage')) continue;
    visible.push({ row, superseded });
  }
  if (visible.length === 0) return [];

  const deletions = await db
    .select({
      documentId: schema.revisions.documentId,
      version: schema.revisions.version,
      actorType: schema.revisions.actorType,
      actorId: schema.revisions.actorId,
      actorName: schema.revisions.actorName,
    })
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.spaceId, space.id),
        eq(schema.revisions.action, 'delete'),
        inArray(schema.revisions.documentId, visible.map(({ row }) => row.id)),
      ),
    );
  const deleterByKey = new Map(
    deletions.map((rev) => [`${rev.documentId}:${rev.version}`, rowToActor(rev.actorType, rev.actorId, rev.actorName)]),
  );

  return visible
    .map(({ row, superseded }): TrashItem => {
      const parentRow = row.parentId ? byId.get(row.parentId) : undefined;
      const parent = parentRow
        ? { docId: parentRow.id, path: parentRow.path, title: parentRow.title, deleted: parentRow.deletedAt !== null }
        : null;
      const status: TrashStatus = superseded
        ? 'superseded'
        : liveStems.has(stemOf(row.path))
          ? 'path_taken'
          : parent?.deleted
            ? 'parent_deleted'
            : 'restorable';
      return {
        docId: row.id,
        path: row.path,
        title: row.title,
        version: row.version,
        deletedAt: row.deletedAt!.toISOString(),
        deletedBy:
          deleterByKey.get(`${row.id}:${row.version}`) ??
          rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
        status,
        parent,
      };
    })
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

async function findTrashItem(
  db: AppDbOrTx,
  principal: Principal,
  space: SpaceRow,
  memberRole: SpaceRole | null,
  docId: string,
): Promise<TrashItem> {
  assertNoNul(docId, 'Document ID');
  const item = (await loadTrash(db, principal, space, memberRole)).find((entry) => entry.docId === docId);
  if (!item) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  return item;
}

export async function listTrash(principal: Principal, spaceSlug: string): Promise<TrashListing> {
  const db = await ensureDbReady();
  const { space, memberRole } = await openTrash(db, principal, spaceSlug);
  return {
    canPurge: canManageSpace(principal, memberRole),
    items: await loadTrash(db, principal, space, memberRole),
  };
}

/** One deleted page with the content it had when it was deleted. */
export async function getTrashItem(
  principal: Principal,
  spaceSlug: string,
  docId: string,
): Promise<{ item: TrashItem; content: string }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await openTrash(db, principal, spaceSlug);
  const item = await findTrashItem(db, principal, space, memberRole, docId);
  const [row] = await db
    .select({ content: schema.documents.content })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), eq(schema.documents.id, item.docId)))
    .limit(1);
  if (!row) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  return { item, content: row.content };
}

/** Brings a deleted page back at its old path through `restoreRevision`, after saying why it cannot. */
export async function restoreTrashItem(principal: Principal, spaceSlug: string, docId: string): Promise<WriteResult> {
  const db = await ensureDbReady();
  const { space, memberRole } = await openTrash(db, principal, spaceSlug);
  const item = await findTrashItem(db, principal, space, memberRole, docId);
  if (item.status === 'path_taken') {
    throw new DocsError('already_exists', `A document already exists at ${item.path}; move or rename it first`, {
      reason: 'path_taken',
    });
  }
  if (item.status === 'parent_deleted') {
    throw new DocsError('bad_request', `The parent page ${item.parent?.path ?? ''} is deleted; restore it first`, {
      reason: 'parent_deleted',
      parentId: item.parent?.docId,
    });
  }
  if (item.status === 'superseded') {
    throw new DocsError('bad_request', `${item.path} was deleted again later; restore that copy instead`, {
      reason: 'superseded',
    });
  }
  return restoreRevision(principal, {
    path: item.path,
    space: space.slug,
    version: item.version,
    expectedVersion: item.version,
  });
}

/**
 * Permanently removes one deleted page with its revisions, comments and search rows. Its assets
 * stay visible to space owners and admins only; those nothing else uses go to the asset trash
 * (see `settlePurgedPageAssetsTx`). Only space managers may do it, and `confirmPath` must repeat
 * the page path. There is no automatic purge.
 * A page that still has child pages, deleted ones included, cannot be purged: the children would
 * lose the parent's page restrictions.
 */
export async function purgeTrashItem(
  principal: Principal,
  spaceSlug: string,
  docId: string,
  confirmPath: string | undefined,
): Promise<{ purged: true; docId: string; path: string }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await openTrash(db, principal, spaceSlug);
  if (!canManageSpace(principal, memberRole)) {
    throw new DocsError('forbidden', 'Space management permission required');
  }
  const item = await findTrashItem(db, principal, space, memberRole, docId);
  if (confirmPath !== item.path) {
    throw new DocsError('confirmation_required', `Repeat the page path in "confirmPath" to delete ${item.path} permanently`);
  }

  await db.transaction(async (tx) => {
    await lockSpaceForWriteTx(tx, space.id);
    const [child] = await tx
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), eq(schema.documents.parentId, item.docId)))
      .limit(1);
    if (child) {
      throw new DocsError('has_children', `${item.path} still has child pages in the recycle bin; delete them permanently first`);
    }
    const now = new Date();
    const assets = await settlePurgedPageAssetsTx(tx, {
      spaceId: space.id,
      documentId: item.docId,
      actorName: principal.actor.name,
      now,
    });
    const removed = await tx
      .delete(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          eq(schema.documents.id, item.docId),
          eq(schema.documents.version, item.version),
          isNotNull(schema.documents.deletedAt),
        ),
      )
      .returning({ id: schema.documents.id });
    if (removed.length === 0) {
      throw new DocsError('version_conflict', 'The page changed while it was being deleted; reload and retry');
    }
    await bumpSpaceStatsTx(tx, space.id, now);
    await recordAuditEvent(tx, {
      spaceId: space.id,
      ...principalAuditActor(principal),
      eventType: 'page.purged',
      targetType: 'document',
      targetId: item.docId,
      metadata: {
        path: item.path,
        title: item.title,
        version: item.version,
        assetsTrashed: assets.trashed,
        assetsKept: assets.kept,
      },
    });
  });

  return { purged: true, docId: item.docId, path: item.path };
}

import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { AppDbOrTx } from '@/lib/db/types';
import { schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import {
  canReadSpaceWithRole,
  canWriteSpaceWithRole,
  effectiveSpaceRole,
  intersectSpaceKeyScopes,
  isAdminRole,
  isPathAllowedInSpace,
  type PageAccessMode,
  type PagePermissionSubjectType,
  type PageRole,
  type Principal,
  type SpaceRole,
  type SpaceVisibility,
} from '@/lib/auth/types';
import { assertNoNul } from '@/lib/auth/guard';
import { principalAuditActor, recordAuditEventSafe } from '@/lib/audit/service';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';
import { isExpired, parseExpiresAt } from '@/lib/governance/expiry';

export interface PagePermissionDocument {
  id: string;
  spaceId: string;
  accessMode: PageAccessMode;
  parentId?: string | null;
  path?: string;
}

export interface PagePermissionGrant {
  subjectType: PagePermissionSubjectType;
  subjectId: string;
  role: PageRole;
  /** ISO date. On write, omitting it keeps the stored expiry and `null` makes the grant permanent. */
  expiresAt?: string | null;
}

export type PagePermissionAction = 'read' | 'edit' | 'manage';

function spaceAdmin(principal: Principal, memberRole: SpaceRole | null): boolean {
  if (principal.kind === 'user') {
    return isAdminRole(principal.role) || effectiveSpaceRole(principal.role, memberRole) === 'owner' || effectiveSpaceRole(principal.role, memberRole) === 'admin';
  }
  if (principal.kind !== 'api_key' || principal.pagePermissionSubject.type !== 'user') return false;
  return isAdminRole(principal.userRole) || effectiveSpaceRole(principal.userRole, memberRole) === 'owner' || effectiveSpaceRole(principal.userRole, memberRole) === 'admin';
}

function grantSubject(principal: Principal): { subjectType: PagePermissionSubjectType; subjectId: string } | null {
  const subjectType: PagePermissionSubjectType = principal.kind === 'api_key' ? principal.pagePermissionSubject.type : 'user';
  const subjectId = principal.kind === 'api_key' ? principal.pagePermissionSubject.id : principal.kind === 'user' ? principal.userId : null;
  return subjectId ? { subjectType, subjectId } : null;
}

function matchingGrant(principal: Principal, grants: readonly PagePermissionGrant[]): PageRole | null {
  const subject = grantSubject(principal);
  if (!subject) return null;
  return grants.find((grant) => grant.subjectType === subject.subjectType && grant.subjectId === subject.subjectId)?.role ?? null;
}

/** The grant subject that stands for `principal`, and whether a restricted page shuts it out without one. */
export function pageGrantSelf(principal: Principal, memberRole: SpaceRole | null) {
  const subject = grantSubject(principal);
  return subject && { ...subject, needsGrant: !spaceAdmin(principal, memberRole) };
}

function allowsRole(role: PageRole | null, action: PagePermissionAction): boolean {
  if (!role) return false;
  if (action === 'read') return true;
  if (action === 'edit') return role === 'editor' || role === 'manager';
  return role === 'manager';
}

function hasSpaceCapability(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  action: PagePermissionAction,
): boolean {
  if (action === 'read') return canReadSpaceWithRole(principal, space, memberRole);
  if (principal.kind === 'api_key' && principal.writeMode === 'propose') {
    // Propose-mode keys may prepare edits for human approval when their original
    // key scope includes write. They still need a matching page grant below and
    // can never manage page ACL or structural actions.
    return (
      action === 'edit' &&
      intersectSpaceKeyScopes(
        principal,
        { ...space, allowMcpWrite: space.allowMcpWrite ?? true },
        memberRole,
      ).includes('write')
    );
  }
  if (action === 'manage' && principal.kind === 'api_key') {
    // Structural MCP operations use `tree`, destructive operations use `delete`,
    // and revision restoration uses `admin`. All three still require a page-level
    // manager grant when the page is restricted.
    return intersectSpaceKeyScopes(
      principal,
      { ...space, allowMcpWrite: space.allowMcpWrite ?? true },
      memberRole,
    ).some((scope) => scope === 'tree' || scope === 'delete' || scope === 'admin');
  }
  return canWriteSpaceWithRole(principal, { ...space, allowMcpWrite: space.allowMcpWrite ?? true }, action === 'manage' ? 'delete' : 'write', memberRole);
}

/** Pure page ACL evaluation. The caller supplies the document grants already loaded from the DB. */
export function canAccessPage(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  grants: readonly PagePermissionGrant[],
  action: PagePermissionAction,
  path?: string,
): boolean {
  if (!hasSpaceCapability(principal, space, memberRole, action)) return false;
  if (path && !isPathAllowedInSpace(principal, space.id, path)) return false;
  if (document.accessMode === 'inherit') return true;
  if (spaceAdmin(principal, memberRole)) return true;
  return allowsRole(matchingGrant(principal, grants), action);
}

export const canReadPage = (
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  grants: readonly PagePermissionGrant[],
  path?: string,
) => canAccessPage(principal, space, memberRole, document, grants, 'read', path);

/** Evaluates the requested page and all ancestors. Ancestors only gate visibility. */
export function canReadPageChain(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  grantsByDocument: ReadonlyMap<string, readonly PagePermissionGrant[]>,
  documentsById: ReadonlyMap<string, PagePermissionDocument>,
  path?: string,
  action: PagePermissionAction = 'read',
): boolean {
  let current: PagePermissionDocument | undefined = document;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    const currentPath = current.id === document.id ? path ?? current.path : current.path;
    const currentAction = current.id === document.id ? action : 'read';
    if (!canAccessPage(principal, space, memberRole, current, grantsByDocument.get(current.id) ?? [], currentAction, currentPath)) return false;
    if (!current.parentId) return true;
    current = documentsById.get(current.parentId);
  }
  return false;
}

export const canEditPage = (
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  grants: readonly PagePermissionGrant[],
  path?: string,
) => canAccessPage(principal, space, memberRole, document, grants, 'edit', path);

export const canManagePage = (
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  grants: readonly PagePermissionGrant[],
  path?: string,
) => canAccessPage(principal, space, memberRole, document, grants, 'manage', path);

export async function listPagePermissions(
  db: AppDbOrTx,
  spaceId: string,
  documentId: string,
): Promise<PagePermissionGrant[]> {
  const rows = await db
    .select({
      subjectType: schema.documentPermissions.subjectType,
      subjectId: schema.documentPermissions.subjectId,
      role: schema.documentPermissions.role,
      expiresAt: schema.documentPermissions.expiresAt,
    })
    .from(schema.documentPermissions)
    .where(
      and(
        eq(schema.documentPermissions.spaceId, spaceId),
        eq(schema.documentPermissions.documentId, documentId),
      ),
    );
  return rows.map((row) => ({ ...row, expiresAt: row.expiresAt?.toISOString() ?? null }));
}

export async function listPagePermissionsForSpace(
  db: AppDbOrTx,
  spaceId: string,
): Promise<Map<string, PagePermissionGrant[]>> {
  const rows = await db
    .select({
      documentId: schema.documentPermissions.documentId,
      subjectType: schema.documentPermissions.subjectType,
      subjectId: schema.documentPermissions.subjectId,
      role: schema.documentPermissions.role,
    })
    .from(schema.documentPermissions)
    .where(eq(schema.documentPermissions.spaceId, spaceId));
  const grants = new Map<string, PagePermissionGrant[]>();
  for (const row of rows) {
    const current = grants.get(row.documentId) ?? [];
    current.push({ subjectType: row.subjectType, subjectId: row.subjectId, role: row.role });
    grants.set(row.documentId, current);
  }
  return grants;
}

/**
 * Centralized DB-backed page authorization. Restricted pages deliberately use a uniform 404
 * for read and write actions so a direct URL cannot reveal that a hidden page exists.
 */
export async function assertPageAccess(
  db: AppDbOrTx,
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  action: PagePermissionAction,
  path?: string,
): Promise<void> {
  const rows = await db.select({
    id: schema.documents.id,
    spaceId: schema.documents.spaceId,
    parentId: schema.documents.parentId,
    path: schema.documents.path,
    accessMode: schema.documents.accessMode,
  }).from(schema.documents)
    .where(and(eq(schema.documents.spaceId, document.spaceId), isNull(schema.documents.deletedAt)));
  const documentsById = new Map<string, PagePermissionDocument>(
    rows.map((row) => [row.id, row] as const),
  );
  const current = documentsById.get(document.id) ?? document;
  const grantsByDocument = await listPagePermissionsForSpace(db, document.spaceId);
  if (!canReadPageChain(principal, space, memberRole, current, grantsByDocument, documentsById, path, action)) throw new DocsError('not_found', 'Document or space not found');
}

export interface SetPageAccessInput {
  accessMode: PageAccessMode;
  grants: PagePermissionGrant[];
}

/** Updates a page's access mode and grants after the current manager check. */
export async function updatePageAccess(
  db: AppDbOrTx,
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite?: boolean },
  memberRole: SpaceRole | null,
  document: PagePermissionDocument,
  input: SetPageAccessInput,
): Promise<{ accessMode: PageAccessMode; grants: PagePermissionGrant[] }> {
  assertNoNul(document.id, 'Document ID');
  if (input.accessMode !== 'inherit' && input.accessMode !== 'restricted') {
    throw new DocsError('bad_request', 'Invalid page access mode');
  }
  // Grants have no effect in inherit mode, so none are stored there.
  const grants = (input.accessMode === 'restricted' ? input.grants : []).map((grant) => {
    if (!['user', 'api_key'].includes(grant.subjectType)) {
      throw new DocsError('bad_request', 'Invalid page permission subject type');
    }
    if (!grant.subjectId.trim()) throw new DocsError('bad_request', 'Page permission subject is required');
    if (!['viewer', 'editor', 'manager'].includes(grant.role)) {
      throw new DocsError('bad_request', 'Invalid page permission role');
    }
    return { ...grant, subjectId: grant.subjectId.trim(), expiresAt: parseExpiresAt(grant.expiresAt) };
  });
  await assertPageAccess(db, principal, space, memberRole, document, 'manage', document.path);

  const now = new Date();
  const key = (grant: { subjectType: string; subjectId: string }) => `${grant.subjectType}:${grant.subjectId}`;
  const outcome = await db.transaction(async (tx) => {
    // Same lock as document writes, so a move or create cannot validate against a stale ACL.
    await tx
      .select({ id: schema.spaces.id })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, document.spaceId))
      .for('no key update');
    const pageGrants = and(
      eq(schema.documentPermissionGrants.spaceId, document.spaceId),
      eq(schema.documentPermissionGrants.documentId, document.id),
    );
    const [page] = await tx
      .select({ accessMode: schema.documents.accessMode })
      .from(schema.documents)
      .where(and(eq(schema.documents.id, document.id), eq(schema.documents.spaceId, document.spaceId)));
    const previous = await tx.select().from(schema.documentPermissionGrants).where(pageGrants);
    const live = new Map(previous.filter((row) => !isExpired(row.expiresAt)).map((row) => [key(row), row]));
    // A lapsed grant saved again without a date must stay lapsed, so inherit from every stored row.
    const stored = new Map(previous.map((row) => [key(row), row]));
    const next = grants.map((grant) => ({
      ...grant,
      expiresAt: grant.expiresAt === undefined ? (stored.get(key(grant))?.expiresAt ?? null) : grant.expiresAt,
    }));
    const effective = next
      .filter((grant) => !isExpired(grant.expiresAt))
      .map(({ subjectType, subjectId, role }) => ({ subjectType, subjectId, role }));
    if (!canReadPage(principal, space, memberRole, { ...document, accessMode: input.accessMode }, effective, document.path)) {
      throw new DocsError(
        'bad_request',
        'Saving would remove your own access to this page. Add yourself to the grants and save again',
        { reasons: ['self_lockout'] },
      );
    }
    await tx
      .update(schema.documents)
      .set({ accessMode: input.accessMode, updatedAt: now })
      .where(and(eq(schema.documents.id, document.id), eq(schema.documents.spaceId, document.spaceId)));
    // Lapsed rows stay, so a save from a dialog opened before the expiry still inherits it.
    // Granting the same subject again replaces them through the insert trigger.
    const { expiresAt } = schema.documentPermissionGrants;
    await tx.delete(schema.documentPermissionGrants).where(and(pageGrants, or(isNull(expiresAt), gt(expiresAt, sql`now()`))));
    if (next.length > 0) {
      await tx.insert(schema.documentPermissionGrants).values(
        next.map((grant) => ({
          spaceId: document.spaceId,
          documentId: document.id,
          subjectType: grant.subjectType,
          subjectId: grant.subjectId,
          role: grant.role,
          expiresAt: grant.expiresAt,
          createdBy: principal.kind === 'user' ? principal.userId : null,
          createdAt: now,
          updatedAt: now,
        })),
      );
    }
    const view = (grant: { subjectType: string; subjectId: string; role: string; expiresAt: Date | null }) => ({
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      role: grant.role,
      expiresAt: grant.expiresAt?.toISOString() ?? null,
    });
    const nextByKey = new Map(next.map((grant) => [key(grant), view(grant)]));
    return {
      grants: [...nextByKey.values()],
      audit: {
        accessMode: { from: page?.accessMode ?? null, to: input.accessMode },
        added: [...nextByKey].filter(([id, grant]) => !live.has(id) && !(grant.expiresAt && isExpired(new Date(grant.expiresAt)))).map(([, grant]) => grant),
        removed: [...live].filter(([id]) => !nextByKey.has(id)).map(([, grant]) => view(grant)),
        changed: [...nextByKey].flatMap(([id, grant]) => {
          const before = live.get(id);
          if (!before) return [];
          const from = view(before);
          return from.role === grant.role && from.expiresAt === grant.expiresAt ? [] : [{ from, to: grant }];
        }),
      },
    };
  });
  const { audit } = outcome;
  if (audit.accessMode.from !== audit.accessMode.to || audit.added.length || audit.removed.length || audit.changed.length) {
    await recordAuditEventSafe(db, {
      spaceId: document.spaceId,
      ...principalAuditActor(principal),
      eventType: 'page.access_changed',
      targetType: 'document',
      targetId: document.id,
      metadata: audit,
    });
  }
  await realtimeAccessChanged(document.spaceId);
  return { accessMode: input.accessMode, grants: outcome.grants as PagePermissionGrant[] };
}

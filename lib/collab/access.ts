import { and, eq, isNull } from 'drizzle-orm';
import {
  createUserPrincipal,
  effectiveSpaceRole,
  hasScope,
  isValidSpaceRole,
  isValidUserRole,
  type Principal,
  type SpaceRole,
  type UserPrincipal,
} from '../auth/types';
import { schema } from '../db';
import type { SpaceRow } from '../db/schema';
import type { AppDbOrTx } from '../db/types';
import {
  canReadPageChain,
  listPagePermissionsForSpace,
  type PagePermissionAction,
  type PagePermissionDocument,
  type PagePermissionGrant,
} from '../docs/page-permissions';
import { DocsError } from '../errors';

export interface CollabPage extends PagePermissionDocument {
  path: string;
  title: string;
  version: number;
  deletedAt: Date | null;
}

export interface SpacePages {
  space: SpaceRow;
  /** Every page of the space, deleted ones included. */
  all: Map<string, CollabPage>;
  live: Map<string, CollabPage>;
  grants: Map<string, PagePermissionGrant[]>;
}

export interface SpacePerson {
  principal: UserPrincipal;
  memberRole: SpaceRole | null;
}

// This module must not import docs/service: docs, proposals and webhooks all reach it.
export const notFound = () => new DocsError('not_found', 'Document or space not found');

export async function memberRoleOf(db: AppDbOrTx, spaceId: string, userId: string): Promise<SpaceRole | null> {
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
    .limit(1);
  return isValidSpaceRole(row?.role) ? row.role : null;
}

export async function loadSpacePages(db: AppDbOrTx, space: SpaceRow): Promise<SpacePages> {
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
      title: schema.documents.title,
      version: schema.documents.version,
      deletedAt: schema.documents.deletedAt,
    })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, space.id));
  return {
    space,
    all: new Map(rows.map((row) => [row.id, row])),
    live: new Map(rows.filter((row) => !row.deletedAt).map((row) => [row.id, row])),
    grants: await listPagePermissionsForSpace(db, space.id),
  };
}

/**
 * Comments, reviews and notifications are for the people working in a space: signed-in members
 * (site owners included) and keys with the read scope whose creator is one. Public readers never
 * see them.
 */
export function isParticipant(principal: Principal, spaceId: string, memberRole: SpaceRole | null): boolean {
  if (principal.kind === 'anonymous') return false;
  if (principal.kind === 'user') return effectiveSpaceRole(principal.role, memberRole) !== null;
  // Checked here because a new-page proposal has no page ACL that would ask for it.
  if (!hasScope(principal, 'read') || !principal.spaceIds.includes(spaceId)) return false;
  return effectiveSpaceRole(principal.userRole, memberRole) !== null;
}

/**
 * The page ancestor ACL, unchanged. A deleted page is judged against the deleted rows as well,
 * so history stays as private as the page was.
 */
export function pageAllows(
  pages: SpacePages,
  principal: Principal,
  memberRole: SpaceRole | null,
  documentId: string,
  action: PagePermissionAction = 'read',
): boolean {
  if (!isParticipant(principal, pages.space.id, memberRole)) return false;
  const page = pages.all.get(documentId);
  if (!page) return false;
  return canReadPageChain(
    principal,
    pages.space,
    memberRole,
    page,
    pages.grants,
    page.deletedAt ? pages.all : pages.live,
    page.path,
    action,
  );
}

export async function findParticipantSpace(
  db: AppDbOrTx,
  principal: Principal,
  where: { id: string } | { slug: string },
): Promise<{ space: SpaceRow; memberRole: SpaceRole | null } | null> {
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where('id' in where ? eq(schema.spaces.id, where.id) : eq(schema.spaces.slug, where.slug.trim().toLowerCase()))
    .limit(1);
  if (!space) return null;
  const memberRole = principal.kind === 'anonymous' ? null : await memberRoleOf(db, space.id, principal.userId);
  return isParticipant(principal, space.id, memberRole) ? { space, memberRole } : null;
}

export function requireSignedIn(principal: Principal): asserts principal is Exclude<Principal, { kind: 'anonymous' }> {
  if (principal.kind === 'anonymous') throw new DocsError('unauthorized', 'Authentication required');
}

export function requireHuman(principal: Principal): asserts principal is UserPrincipal {
  requireSignedIn(principal);
  if (principal.kind !== 'user') throw new DocsError('forbidden', 'Only signed-in users can do this');
}

/** Resolves a live page the principal may read. Anything else is the same 404. */
export async function openPage(db: AppDbOrTx, principal: Principal, documentId: string) {
  requireSignedIn(principal);
  const [row] = await db
    .select({ spaceId: schema.documents.spaceId })
    .from(schema.documents)
    .where(and(eq(schema.documents.id, documentId), isNull(schema.documents.deletedAt)))
    .limit(1);
  const found = row ? await findParticipantSpace(db, principal, { id: row.spaceId }) : null;
  if (!found) throw notFound();
  const pages = await loadSpacePages(db, found.space);
  if (!pageAllows(pages, principal, found.memberRole, documentId)) throw notFound();
  return { ...found, pages, page: pages.live.get(documentId)! };
}

/** Active members of the space plus site owners. */
export async function loadSpacePeople(db: AppDbOrTx, spaceId: string): Promise<SpacePerson[]> {
  const person = {
    id: schema.user.id,
    name: schema.user.name,
    email: schema.user.email,
    role: schema.user.role,
  };
  const [members, owners] = await Promise.all([
    db
      .select({ ...person, memberRole: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
      .where(and(eq(schema.spaceMembers.spaceId, spaceId), isNull(schema.user.disabledAt))),
    db.select(person).from(schema.user).where(and(eq(schema.user.role, 'owner'), isNull(schema.user.disabledAt))),
  ]);
  const people = new Map<string, SpacePerson>();
  for (const row of [...owners.map((owner) => ({ ...owner, memberRole: null })), ...members]) {
    people.set(row.id, {
      principal: createUserPrincipal({ ...row, role: isValidUserRole(row.role) ? row.role : 'member' }),
      memberRole: isValidSpaceRole(row.memberRole) ? row.memberRole : null,
    });
  }
  return [...people.values()].sort((left, right) => left.principal.name.localeCompare(right.principal.name));
}

export function peopleWhoCanRead(pages: SpacePages, people: readonly SpacePerson[], documentIds: readonly string[]) {
  return people.filter((person) =>
    documentIds.every((documentId) => pageAllows(pages, person.principal, person.memberRole, documentId)),
  );
}

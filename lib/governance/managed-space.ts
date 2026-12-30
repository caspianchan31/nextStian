import { and, eq } from 'drizzle-orm';
import { canManageSpace, canReadSpaceWithRole, type Principal, type SpaceRole, type UserPrincipal } from '../auth/types';
import { schema } from '../db';
import type { SpaceRow } from '../db/schema';
import type { AppDbOrTx } from '../db/types';
import { DocsError } from '../errors';

export async function loadMemberRole(db: AppDbOrTx, spaceId: string, userId: string): Promise<SpaceRole | null> {
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

/** A signed-in manager of the space. Unreadable spaces stay indistinguishable from missing ones. */
export async function openManagedSpace(
  db: AppDbOrTx,
  principal: Principal,
  slug: string,
): Promise<{ space: SpaceRow; memberRole: SpaceRole | null; user: UserPrincipal }> {
  if (principal.kind !== 'user') throw new DocsError('unauthorized', 'Sign in with your account first');
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.slug, slug.trim().toLowerCase())).limit(1);
  const memberRole = space ? await loadMemberRole(db, space.id, principal.userId) : null;
  if (!space || !canReadSpaceWithRole(principal, space, memberRole)) {
    throw new DocsError('not_found', 'Document or space not found');
  }
  if (!canManageSpace(principal, memberRole)) throw new DocsError('forbidden', 'Space management permission required');
  return { space, memberRole, user: principal };
}

import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/lib/db';
import { schema } from '@/lib/db';
import type { OidcConfig } from './oidc';

export function extractOidcGroups(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(values.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()))].slice(0, 200);
}

/** Synchronizes only memberships previously created by this OIDC group mapping. */
export async function syncOidcGroupMemberships(db: AppDb, userId: string, groups: string[], config: OidcConfig): Promise<void> {
  await db.transaction(async (tx) => {
    const desired: Array<{ spaceId: string; groupName: string; role: 'admin' | 'editor' | 'viewer' }> = [];
    for (const mapping of config.groupSpaceRoles) {
      if (!groups.includes(mapping.groupName)) continue;
      const [space] = await tx.select({ id: schema.spaces.id }).from(schema.spaces).where(eq(schema.spaces.slug, mapping.spaceSlug)).limit(1);
      if (space) desired.push({ spaceId: space.id, groupName: mapping.groupName, role: mapping.role });
    }

    const previous = await tx.select().from(schema.oidcGroupMemberships).where(eq(schema.oidcGroupMemberships.userId, userId));
    const desiredKeys = new Set(desired.map((item) => `${item.spaceId}\u0000${item.groupName}`));
    for (const old of previous) {
      if (desiredKeys.has(`${old.spaceId}\u0000${old.groupName}`)) continue;
      await tx.delete(schema.oidcGroupMemberships).where(and(eq(schema.oidcGroupMemberships.userId, userId), eq(schema.oidcGroupMemberships.spaceId, old.spaceId), eq(schema.oidcGroupMemberships.groupName, old.groupName)));
      const [member] = await tx.select({ role: schema.spaceMembers.role }).from(schema.spaceMembers).where(and(eq(schema.spaceMembers.spaceId, old.spaceId), eq(schema.spaceMembers.userId, userId))).limit(1);
      const anotherMappedGrantRemains = desired.some((item) => item.spaceId === old.spaceId);
      if (!anotherMappedGrantRemains && old.createdMember && member?.role === old.role) {
        await tx.delete(schema.spaceMembers).where(and(eq(schema.spaceMembers.spaceId, old.spaceId), eq(schema.spaceMembers.userId, userId)));
      }
    }

    for (const item of desired) {
      const [member] = await tx.select({ role: schema.spaceMembers.role }).from(schema.spaceMembers).where(and(eq(schema.spaceMembers.spaceId, item.spaceId), eq(schema.spaceMembers.userId, userId))).limit(1);
      const createdMember = !member;
      if (createdMember) await tx.insert(schema.spaceMembers).values({ spaceId: item.spaceId, userId, role: item.role });
      await tx.insert(schema.oidcGroupMemberships).values({ userId, spaceId: item.spaceId, groupName: item.groupName, role: item.role, createdMember }).onConflictDoUpdate({
        target: [schema.oidcGroupMemberships.userId, schema.oidcGroupMemberships.spaceId, schema.oidcGroupMemberships.groupName],
        set: { role: item.role, createdMember, updatedAt: new Date() },
      });
    }
    await tx.update(schema.user).set({ oidcGroups: groups, updatedAt: new Date() }).where(eq(schema.user.id, userId));
  });
}

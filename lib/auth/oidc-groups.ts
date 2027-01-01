import { and, eq, inArray } from 'drizzle-orm';
import { recordAuditEventSafe } from '@/lib/audit/service';
import type { AppDb } from '@/lib/db';
import { schema } from '@/lib/db';
import type { AppDbOrTx } from '@/lib/db/types';
import { isExpired } from '@/lib/governance/expiry';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';
import type { OidcConfig } from './oidc';
import type { SpaceRole } from './types';

export function extractOidcGroups(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(values.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()))].slice(0, 200);
}

type GroupRole = OidcConfig['groupSpaceRoles'][number]['role'];
const RANK: Record<GroupRole, number> = { viewer: 0, editor: 1, admin: 2 };

export interface OidcSyncChange {
  spaceId: string;
  spaceSlug: string;
  /** `keep_manual` means the groups disagree with a manually granted membership, which wins. */
  change: 'grant' | 'update' | 'revoke' | 'keep_manual';
  fromRole: SpaceRole | null;
  toRole: SpaceRole | null;
  /** The mapped groups behind the change; for a revocation, the ones that used to grant it. */
  groups: string[];
}

interface Plan {
  changes: OidcSyncChange[];
  ledger: Array<{ spaceId: string; groupName: string; role: GroupRole }>;
}

/** Compares what the groups grant with what is stored. Reads only, so a dry run is this alone. */
export async function planOidcSync(
  db: AppDbOrTx,
  userId: string,
  groups: readonly string[],
  mappings: OidcConfig['groupSpaceRoles'],
): Promise<Plan> {
  const spaces = await db.select({ id: schema.spaces.id, slug: schema.spaces.slug }).from(schema.spaces);
  const spaceBySlug = new Map(spaces.map((space) => [space.slug, space.id]));
  const slugById = new Map(spaces.map((space) => [space.id, space.slug]));

  const ledger: Plan['ledger'] = [];
  const desired = new Map<string, { role: GroupRole; groups: string[] }>();
  for (const mapping of mappings) {
    const spaceId = spaceBySlug.get(mapping.spaceSlug);
    if (!spaceId || !groups.includes(mapping.groupName)) continue;
    if (ledger.some((row) => row.spaceId === spaceId && row.groupName === mapping.groupName)) continue;
    ledger.push({ spaceId, groupName: mapping.groupName, role: mapping.role });
    const current = desired.get(spaceId) ?? { role: mapping.role, groups: [] };
    if (RANK[mapping.role] > RANK[current.role]) current.role = mapping.role;
    current.groups.push(mapping.groupName);
    desired.set(spaceId, current);
  }

  const previous = await db.select().from(schema.oidcGroupMemberships).where(eq(schema.oidcGroupMemberships.userId, userId));
  const members = await db.select().from(schema.spaceMemberGrants).where(eq(schema.spaceMemberGrants.userId, userId));
  const memberBySpace = new Map(members.map((member) => [member.spaceId, member]));

  const changes: OidcSyncChange[] = [];
  const affected = new Set([
    ...desired.keys(),
    ...previous.map((row) => row.spaceId),
    ...members.filter((member) => member.source === 'oidc').map((member) => member.spaceId),
  ]);
  for (const spaceId of affected) {
    const spaceSlug = slugById.get(spaceId);
    if (!spaceSlug) continue;
    const wanted = desired.get(spaceId);
    const before = previous.filter((row) => row.spaceId === spaceId).map((row) => row.groupName);
    const stored = memberBySpace.get(spaceId);
    // An expired manual grant no longer competes with what the groups grant.
    const member = stored && !(isExpired(stored.expiresAt) && wanted) ? stored : undefined;
    const base = { spaceId, spaceSlug };
    if (!member) {
      if (wanted) changes.push({ ...base, change: 'grant', fromRole: null, toRole: wanted.role, groups: wanted.groups });
    } else if (member.source === 'oidc') {
      if (!wanted) changes.push({ ...base, change: 'revoke', fromRole: member.role, toRole: null, groups: before });
      else if (wanted.role !== member.role) changes.push({ ...base, change: 'update', fromRole: member.role, toRole: wanted.role, groups: wanted.groups });
    } else if (wanted ? wanted.role !== member.role : before.length > 0) {
      changes.push({ ...base, change: 'keep_manual', fromRole: member.role, toRole: member.role, groups: wanted?.groups ?? before });
    }
  }
  return { changes, ledger };
}

/** Applies the plan for one user. Only memberships the synchronizer owns are changed or removed. */
export async function syncOidcGroupMemberships(db: AppDb, userId: string, groups: string[], config: OidcConfig): Promise<OidcSyncChange[]> {
  const changes = await db.transaction(async (tx) => {
    const plan = await planOidcSync(tx, userId, groups, config.groupSpaceRoles);
    const now = new Date();
    for (const item of plan.changes) {
      const where = and(eq(schema.spaceMemberGrants.spaceId, item.spaceId), eq(schema.spaceMemberGrants.userId, userId));
      if (item.change === 'grant') {
        await tx.delete(schema.spaceMemberGrants).where(where);
        await tx.insert(schema.spaceMemberGrants).values({ spaceId: item.spaceId, userId, role: item.toRole!, source: 'oidc' });
      } else if (item.change === 'update') {
        await tx.update(schema.spaceMemberGrants).set({ role: item.toRole!, updatedAt: now }).where(where);
      } else if (item.change === 'revoke') {
        await tx.delete(schema.spaceMemberGrants).where(where);
      }
    }

    await tx.delete(schema.oidcGroupMemberships).where(eq(schema.oidcGroupMemberships.userId, userId));
    if (plan.ledger.length > 0) {
      const owned = await tx
        .select({ spaceId: schema.spaceMemberGrants.spaceId })
        .from(schema.spaceMemberGrants)
        .where(and(eq(schema.spaceMemberGrants.userId, userId), eq(schema.spaceMemberGrants.source, 'oidc')));
      const ownedSpaces = new Set(owned.map((row) => row.spaceId));
      await tx.insert(schema.oidcGroupMemberships).values(
        plan.ledger.map((row) => ({ ...row, userId, createdMember: ownedSpaces.has(row.spaceId), updatedAt: now })),
      );
    }
    await tx.update(schema.user).set({ oidcGroups: groups, updatedAt: now }).where(eq(schema.user.id, userId));

    const changed = plan.changes.filter((item) => item.change !== 'keep_manual').map((item) => item.spaceId);
    if (changed.length > 0) {
      await tx.update(schema.spaces).set({ updatedAt: now }).where(inArray(schema.spaces.id, changed));
    }
    return plan.changes;
  });

  for (const item of changes) {
    if (item.change === 'keep_manual') continue;
    await recordAuditEventSafe(db, {
      spaceId: item.spaceId,
      actorType: 'system',
      actorName: 'oidc-sync',
      eventType: item.change === 'grant' ? 'member.added' : item.change === 'update' ? 'member.role_changed' : 'member.revoked',
      targetType: 'user',
      targetId: userId,
      metadata:
        item.change === 'revoke'
          ? { role: item.fromRole, groups: item.groups, source: 'oidc' }
          : { from: item.fromRole, to: item.toRole, role: item.toRole, groups: item.groups, source: 'oidc' },
    });
  }
  for (const spaceId of new Set(changes.filter((item) => item.change === 'update' || item.change === 'revoke').map((item) => item.spaceId))) {
    await realtimeAccessChanged(spaceId);
  }
  return changes;
}

import { randomBytes } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { principalAuditActor, recordAuditEventSafe } from '@/lib/audit/service';
import { asAdmin, readBody, str } from '@/lib/auth/guard';
import { revokeUserOAuthGrants } from '@/lib/auth/oauth';
import { revokePendingInvitationsByCreatorTx } from '@/lib/auth/invitations';
import { validatePassword } from '@/lib/auth/setup';
import { isOwnerRole, type SpaceRole, type UserPrincipal, type UserRole } from '@/lib/auth/types';
import { DEFAULT_SPACE_ID, ensureDbReady, schema, type AppTx } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { isExpired } from '@/lib/governance/expiry';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';

export interface PublicUserSummary {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  activeKeyCount: number;
  disabledAt: string | null;
  createdAt: string;
}

function serializeUserRow(u: {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  disabledAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    disabledAt: u.disabledAt ? u.disabledAt.toISOString() : null,
    createdAt: u.createdAt.toISOString(),
  };
}

async function countActiveOwnersTx(tx: AppTx): Promise<number> {
  const result = await tx.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM "user" WHERE role = 'owner' AND disabled_at IS NULL`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

function isDeadlockError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const err = current as { code?: unknown; cause?: unknown };
    if (err.code === '40P01') return true;
    current = err.cause;
  }
  return false;
}

function mapUserTxError(error: unknown): never {
  if (isDeadlockError(error)) {
    throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
  }
  throw error;
}

/**
 * Synchronizes `(space_main, targetUserId)` membership in the same DB transaction
 * whenever a user's site role changes, leaving all other custom spaces untouched.
 */
async function syncMainSpaceRoleForSiteRoleTx(
  tx: AppTx,
  targetUserId: string,
  previousSiteRole: UserRole,
  nextSiteRole: UserRole,
  now: Date,
): Promise<{ from: SpaceRole | null; to: SpaceRole } | null> {
  if (previousSiteRole === nextSiteRole) return null;

  // Follow global lock order: lock `spaces` row before mutating `space_members` / `space_stats`.
  const [mainSpace] = await tx
    .select({ id: schema.spaces.id })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, DEFAULT_SPACE_ID))
    .limit(1)
    .for('no key update');

  if (!mainSpace) return null;

  const [stored] = await tx
    .select({ role: schema.spaceMemberGrants.role, expiresAt: schema.spaceMemberGrants.expiresAt })
    .from(schema.spaceMemberGrants)
    .where(
      and(
        eq(schema.spaceMemberGrants.spaceId, DEFAULT_SPACE_ID),
        eq(schema.spaceMemberGrants.userId, targetUserId),
      ),
    )
    .limit(1);
  // An expired grant confers nothing, so a demotion must not bring it back.
  const existing = stored && !isExpired(stored.expiresAt) ? stored : undefined;

  let targetMainRole: SpaceRole;
  if (nextSiteRole === 'owner') {
    targetMainRole = 'owner';
  } else if (nextSiteRole === 'admin') {
    targetMainRole = existing?.role === 'owner' ? 'owner' : 'admin';
  } else {
    // Only when demoting a site admin/owner -> member, downgrade their main space
    // admin/owner role to `editor`. Never promote an existing `viewer` or untouched `member`.
    const wasSiteAdmin = previousSiteRole === 'admin' || previousSiteRole === 'owner';
    if (!wasSiteAdmin || (existing?.role !== 'admin' && existing?.role !== 'owner')) {
      return null;
    }
    targetMainRole = 'editor';
  }

  if (!stored) {
    await tx.insert(schema.spaceMemberGrants).values({
      spaceId: DEFAULT_SPACE_ID,
      userId: targetUserId,
      role: targetMainRole,
      createdAt: now,
      updatedAt: now,
    });
  } else if (!existing || existing.role !== targetMainRole) {
    await tx
      .update(schema.spaceMemberGrants)
      .set({ role: targetMainRole, source: 'manual', expiresAt: null, updatedAt: now })
      .where(
        and(
          eq(schema.spaceMemberGrants.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMemberGrants.userId, targetUserId),
        ),
      );
  }

  await tx
    .update(schema.spaces)
    .set({
      version: sql`${schema.spaces.version} + 1`,
      updatedAt: now,
    })
    .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));

  await tx
    .update(schema.spaceStats)
    .set({
      version: sql`${schema.spaceStats.version} + 1`,
      updatedAt: now,
    })
    .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
  return { from: existing?.role ?? null, to: targetMainRole };
}

/** Account changes are not tied to one space, so they go to the site-level audit log. */
async function recordUserEvent(
  actor: UserPrincipal,
  userId: string,
  eventType: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await recordAuditEventSafe(await ensureDbReady(), {
    spaceId: null,
    ...principalAuditActor(actor),
    eventType,
    targetType: 'user',
    targetId: userId,
    metadata,
  });
}

/**
 * Prevents disabling or removing a user who is the sole remaining active `owner`
 * in `space_members` for any space.
 */
async function assertNotLastActiveSpaceOwnerTx(
  tx: AppTx,
  targetUserId: string,
  verb: 'disable' | 'remove',
): Promise<void> {
  const ownedSpaces = await tx
    .select({
      spaceId: schema.spaces.id,
      slug: schema.spaces.slug,
    })
    .from(schema.spaceMembers)
    .innerJoin(schema.spaces, eq(schema.spaceMembers.spaceId, schema.spaces.id))
    .where(
      and(
        eq(schema.spaceMembers.userId, targetUserId),
        eq(schema.spaceMembers.role, 'owner'),
      ),
    )
    .orderBy(asc(schema.spaces.id));

  if (ownedSpaces.length === 0) return;

  // Lock involved spaces in deterministic ID order before verifying remaining active owners.
  await tx
    .select({ id: schema.spaces.id })
    .from(schema.spaces)
    .where(inArray(schema.spaces.id, ownedSpaces.map((s) => s.spaceId)))
    .orderBy(asc(schema.spaces.id))
    .for('no key update');

  const soleOwnedSlugs: string[] = [];
  for (const space of ownedSpaces) {
    const [otherActiveOwners] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.spaceMembers)
      .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
      .where(
        and(
          eq(schema.spaceMembers.spaceId, space.spaceId),
          eq(schema.spaceMembers.role, 'owner'),
          ne(schema.spaceMembers.userId, targetUserId),
          isNull(schema.user.disabledAt),
        ),
      );

    if (Number(otherActiveOwners?.count ?? 0) === 0) {
      soleOwnedSlugs.push(space.slug);
    }
  }

  if (soleOwnedSlugs.length > 0) {
    soleOwnedSlugs.sort();
    throw new DocsError(
      'bad_request',
      `Cannot ${verb} user: transfer ownership first for space(s) where this user is the last active owner (${soleOwnedSlugs.join(', ')})`,
    );
  }
}

function assertCanManageNonOwnerAction(
  actor: UserPrincipal,
  target: { id: string; role: UserRole },
  verb: string,
): void {
  if (!isOwnerRole(actor.role) && target.role !== 'member') {
    throw new DocsError('forbidden', `Administrators can only ${verb} member accounts`);
  }
}

/**
 * Locks a user's `api_keys` rows in deterministic `id` order (`FOR UPDATE`) before revoking
 * so lock acquisition order matches `deleteSpace` and eliminates PostgreSQL `40P01` deadlocks.
 */
async function revokeUserApiKeysTx(tx: AppTx, targetUserId: string, now: Date): Promise<number> {
  await tx
    .select({ id: schema.apiKeys.id })
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.userId, targetUserId))
    .orderBy(asc(schema.apiKeys.id))
    .for('update');
  const revoked = await tx
    .update(schema.apiKeys)
    .set({ revokedAt: now })
    .where(and(eq(schema.apiKeys.userId, targetUserId), isNull(schema.apiKeys.revokedAt)))
    .returning({ id: schema.apiKeys.id });
  return revoked.length;
}

async function removeUserById(actor: UserPrincipal, id: string) {
  const db = await ensureDbReady();
  const now = new Date();

  try {
    await db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          id: schema.user.id,
          role: schema.user.role,
          disabledAt: schema.user.disabledAt,
        })
        .from(schema.user)
        .where(eq(schema.user.id, id))
        .limit(1);

      if (!target) {
        throw new DocsError('not_found', 'User not found');
      }

      if (target.role === 'owner') {
        const activeOwners = await countActiveOwnersTx(tx);
        if (target.disabledAt === null && activeOwners <= 1) {
          throw new DocsError('forbidden', 'Cannot remove the last active owner');
        }
        throw new DocsError('forbidden', 'Cannot remove an owner account');
      }

      if (id === actor.userId) {
        throw new DocsError('forbidden', 'Cannot remove your own account');
      }

      assertCanManageNonOwnerAction(actor, target, 'remove');

      if (target.disabledAt === null) {
        await assertNotLastActiveSpaceOwnerTx(tx, id, 'remove');
      }

      await tx.delete(schema.session).where(eq(schema.session.userId, id));
      await revokeUserApiKeysTx(tx, id, now);
      await revokePendingInvitationsByCreatorTx(tx, id, now);
      await tx.delete(schema.user).where(eq(schema.user.id, id));
    });
  } catch (error) {
    mapUserTxError(error);
  }

  await recordUserEvent(actor, id, 'user.removed');
  await realtimeAccessChanged();
  return { ok: true, removedUserId: id };
}

export async function GET(request: Request) {
  return asAdmin(request, async () => {
    const db = await ensureDbReady();
    const users = await db
      .select({
        id: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        role: schema.user.role,
        disabledAt: schema.user.disabledAt,
        createdAt: schema.user.createdAt,
      })
      .from(schema.user)
      .orderBy(asc(schema.user.createdAt));

    const activeKeyCounts = await db
      .select({
        userId: schema.apiKeys.userId,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.apiKeys)
      .where(isNull(schema.apiKeys.revokedAt))
      .groupBy(schema.apiKeys.userId);

    const countByUser = new Map<string, number>(
      activeKeyCounts.map((row) => [row.userId, Number(row.count)]),
    );

    const list: PublicUserSummary[] = users.map((u) => ({
      ...serializeUserRow(u),
      activeKeyCount: countByUser.get(u.id) ?? 0,
    }));

    return { users: list };
  });
}

export async function PATCH(request: Request) {
  return asAdmin(request, async (actor) => {
    const body = await readBody(request);
    const id = str(body, 'id').trim();
    if (!id) {
      throw new DocsError('bad_request', '"id" must not be empty');
    }

    let action: string;
    if (body.action !== undefined) {
      action = str(body, 'action');
    } else if (typeof body.disabled === 'boolean') {
      action = body.disabled ? 'disable' : 'enable';
    } else if (body.role !== undefined) {
      action = 'role';
    } else {
      throw new DocsError(
        'bad_request',
        'Specify "action" ("role" | "disable" | "enable" | "reset-password" | "remove"), "role", or "disabled"',
      );
    }

    if (action === 'remove') {
      return removeUserById(actor, id);
    }

    const db = await ensureDbReady();
    const now = new Date();

    if (action === 'role') {
      if (!isOwnerRole(actor.role)) {
        throw new DocsError('forbidden', 'Only the site owner can change member roles');
      }

      const role = str(body, 'role');
      if (role !== 'admin' && role !== 'member') {
        throw new DocsError('bad_request', 'Role must be "admin" or "member"');
      }

      let updated;
      let change: { from: UserRole; main: { from: SpaceRole | null; to: SpaceRole } | null } | undefined;
      try {
        updated = await db.transaction(async (tx) => {
          const [target] = await tx
            .select({
              id: schema.user.id,
              role: schema.user.role,
              disabledAt: schema.user.disabledAt,
            })
            .from(schema.user)
            .where(eq(schema.user.id, id))
            .limit(1);

          if (!target) {
            throw new DocsError('not_found', 'User not found');
          }
          if (target.role === 'owner') {
            const activeOwners = await countActiveOwnersTx(tx);
            if (target.disabledAt === null && activeOwners <= 1) {
              throw new DocsError('forbidden', 'Cannot demote the last active owner');
            }
            throw new DocsError('forbidden', 'Cannot modify an owner account role');
          }
          if (id === actor.userId) {
            throw new DocsError('bad_request', 'Cannot change your own owner role');
          }

          const [row] = await tx
            .update(schema.user)
            .set({ role, updatedAt: now })
            .where(eq(schema.user.id, id))
            .returning({
              id: schema.user.id,
              name: schema.user.name,
              email: schema.user.email,
              role: schema.user.role,
              disabledAt: schema.user.disabledAt,
              createdAt: schema.user.createdAt,
            });

          // Synchronize space_main membership and bump main versions in the same transaction.
          change = { from: target.role, main: await syncMainSpaceRoleForSiteRoleTx(tx, id, target.role, role, now) };

          // Atomically revoke all unused invitations issued by a demoted user.
          if (target.role !== 'member' && role === 'member') {
            await revokePendingInvitationsByCreatorTx(tx, id, now);
          }

          return row;
        });
      } catch (error) {
        mapUserTxError(error);
      }

      if (change && change.from !== role) {
        await recordUserEvent(actor, id, 'user.site_role_changed', { from: change.from, to: role });
      }
      if (change?.main && change.main.from !== change.main.to) {
        await recordAuditEventSafe(db, {
          spaceId: DEFAULT_SPACE_ID,
          ...principalAuditActor(actor),
          eventType: 'member.role_changed',
          targetType: 'user',
          targetId: id,
          metadata: { ...change.main, reason: 'site_role_changed' },
        });
      }
      if (change && change.from !== role) await realtimeAccessChanged();
      return { user: serializeUserRow(updated) };
    }

    if (action === 'revoke-access') {
      const revokeKeys = body.revokeKeys === true;
      const counts = await db.transaction(async (tx) => {
        const [target] = await tx
          .select({ id: schema.user.id, role: schema.user.role })
          .from(schema.user)
          .where(eq(schema.user.id, id))
          .limit(1);
        if (!target) throw new DocsError('not_found', 'User not found');
        if (id !== actor.userId) assertCanManageNonOwnerAction(actor, target, 'revoke access for');

        const sessions = await tx
          .delete(schema.session)
          .where(eq(schema.session.userId, id))
          .returning({ id: schema.session.id });
        const tokens = await revokeUserOAuthGrants(tx, id, now);
        const keys = revokeKeys ? await revokeUserApiKeysTx(tx, id, now) : 0;
        return { sessions: sessions.length, tokens, keys };
      });
      await recordUserEvent(actor, id, 'user.access_revoked', counts);
      await realtimeAccessChanged();
      return { ok: true, ...counts };
    }

    if (action === 'disable') {
      let updated;
      try {
        updated = await db.transaction(async (tx) => {
          const [target] = await tx
            .select({
              id: schema.user.id,
              role: schema.user.role,
              disabledAt: schema.user.disabledAt,
            })
            .from(schema.user)
            .where(eq(schema.user.id, id))
            .limit(1);

          if (!target) {
            throw new DocsError('not_found', 'User not found');
          }
          if (target.role === 'owner') {
            const activeOwners = await countActiveOwnersTx(tx);
            if (target.disabledAt === null && activeOwners <= 1) {
              throw new DocsError('forbidden', 'Cannot disable the last active owner');
            }
            throw new DocsError('forbidden', 'Cannot disable an owner account');
          }
          if (id === actor.userId) {
            throw new DocsError('forbidden', 'Cannot disable your own account');
          }

          assertCanManageNonOwnerAction(actor, target, 'disable');

          if (target.disabledAt === null) {
            await assertNotLastActiveSpaceOwnerTx(tx, id, 'disable');
          }

          const [row] = await tx
            .update(schema.user)
            .set({ disabledAt: target.disabledAt ?? now, updatedAt: now })
            .where(eq(schema.user.id, id))
            .returning({
              id: schema.user.id,
              name: schema.user.name,
              email: schema.user.email,
              role: schema.user.role,
              disabledAt: schema.user.disabledAt,
              createdAt: schema.user.createdAt,
            });

          // In the same transaction: terminate all sessions, revoke all API keys, revoke unused invites.
          await tx.delete(schema.session).where(eq(schema.session.userId, id));
          await revokeUserOAuthGrants(tx, id, now);
          await revokeUserApiKeysTx(tx, id, now);
          await revokePendingInvitationsByCreatorTx(tx, id, now);

          return row;
        });
      } catch (error) {
        mapUserTxError(error);
      }

      await recordUserEvent(actor, id, 'user.disabled');
      await realtimeAccessChanged();
      return { user: serializeUserRow(updated) };
    }

    if (action === 'enable') {
      const updated = await db.transaction(async (tx) => {
        const [target] = await tx
          .select({
            id: schema.user.id,
            role: schema.user.role,
            disabledAt: schema.user.disabledAt,
          })
          .from(schema.user)
          .where(eq(schema.user.id, id))
          .limit(1);

        if (!target) {
          throw new DocsError('not_found', 'User not found');
        }
        assertCanManageNonOwnerAction(actor, target, 'enable');

        // Versions before this one left OAuth grants in place on disable; they must not come back.
        if (target.disabledAt !== null) await revokeUserOAuthGrants(tx, id, now);
        const [row] = await tx
          .update(schema.user)
          .set({ disabledAt: null, updatedAt: now })
          .where(eq(schema.user.id, id))
          .returning({
            id: schema.user.id,
            name: schema.user.name,
            email: schema.user.email,
            role: schema.user.role,
            disabledAt: schema.user.disabledAt,
            createdAt: schema.user.createdAt,
          });

        return row;
      });

      await recordUserEvent(actor, id, 'user.enabled');
      return { user: serializeUserRow(updated) };
    }

    if (action === 'reset-password') {
      const password = validatePassword(str(body, 'password'));
      const passwordHash = await hashPassword(password);

      try {
        await db.transaction(async (tx) => {
          const [target] = await tx
            .select({
              id: schema.user.id,
              role: schema.user.role,
            })
            .from(schema.user)
            .where(eq(schema.user.id, id))
            .limit(1);

          if (!target) {
            throw new DocsError('not_found', 'User not found');
          }
          if (target.role === 'owner') {
            throw new DocsError('forbidden', 'Cannot reset an owner password via member management');
          }
          assertCanManageNonOwnerAction(actor, target, 'reset passwords for');

          const updatedAccounts = await tx
            .update(schema.account)
            .set({ password: passwordHash, updatedAt: now })
            .where(and(eq(schema.account.userId, id), eq(schema.account.providerId, 'credential')))
            .returning({ id: schema.account.id });

          if (updatedAccounts.length === 0) {
            await tx.insert(schema.account).values({
              id: `acc_${randomBytes(12).toString('hex')}`,
              accountId: id,
              providerId: 'credential',
              userId: id,
              password: passwordHash,
              createdAt: now,
              updatedAt: now,
            });
          }

          // Force re-login and revoke all credentials in the same transaction:
          // terminate sessions, revoke active API keys, and revoke unused invitations.
          await tx.delete(schema.session).where(eq(schema.session.userId, id));
          await revokeUserOAuthGrants(tx, id, now);
          await revokeUserApiKeysTx(tx, id, now);
          await revokePendingInvitationsByCreatorTx(tx, id, now);
        });
      } catch (error) {
        mapUserTxError(error);
      }

      await recordUserEvent(actor, id, 'user.password_reset');
      await realtimeAccessChanged();
      return { ok: true, userId: id };
    }

    throw new DocsError(
      'bad_request',
      'Unsupported action; use "role", "disable", "enable", "reset-password", "revoke-access", or "remove"',
    );
  });
}

export async function DELETE(request: Request) {
  return asAdmin(request, async (actor) => {
    const body = await readBody(request);
    const id = str(body, 'id').trim();
    if (!id) {
      throw new DocsError('bad_request', '"id" must not be empty');
    }
    return removeUserById(actor, id);
  });
}

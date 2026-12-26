import { randomBytes } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { asAdmin, readBody, str } from '@/lib/auth/guard';
import { revokePendingInvitationsByCreatorTx } from '@/lib/auth/invitations';
import { validatePassword } from '@/lib/auth/setup';
import { isOwnerRole, type UserPrincipal, type UserRole } from '@/lib/auth/types';
import { ensureDbReady, schema, type AppTx } from '@/lib/db';
import { DocsError } from '@/lib/errors';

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

function assertCanManageNonOwnerAction(
  actor: UserPrincipal,
  target: { id: string; role: UserRole },
  verb: string,
): void {
  if (!isOwnerRole(actor.role) && target.role !== 'member') {
    throw new DocsError('forbidden', `Administrators can only ${verb} member accounts`);
  }
}

async function removeUserById(actor: UserPrincipal, id: string) {
  const db = await ensureDbReady();
  const now = new Date();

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

    await tx.delete(schema.session).where(eq(schema.session.userId, id));
    await tx
      .update(schema.apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(schema.apiKeys.userId, id), isNull(schema.apiKeys.revokedAt)));
    await revokePendingInvitationsByCreatorTx(tx, id, now);
    await tx.delete(schema.user).where(eq(schema.user.id, id));
  });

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

        // Atomically revoke all unused invitations issued by a demoted user.
        if (target.role !== 'member' && role === 'member') {
          await revokePendingInvitationsByCreatorTx(tx, id, now);
        }

        return row;
      });

      return { user: serializeUserRow(updated) };
    }

    if (action === 'disable') {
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
        await tx
          .update(schema.apiKeys)
          .set({ revokedAt: now })
          .where(and(eq(schema.apiKeys.userId, id), isNull(schema.apiKeys.revokedAt)));
        await revokePendingInvitationsByCreatorTx(tx, id, now);

        return row;
      });

      return { user: serializeUserRow(updated) };
    }

    if (action === 'enable') {
      const updated = await db.transaction(async (tx) => {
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
        assertCanManageNonOwnerAction(actor, target, 'enable');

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

      return { user: serializeUserRow(updated) };
    }

    if (action === 'reset-password') {
      const password = validatePassword(str(body, 'password'));
      const passwordHash = await hashPassword(password);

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
        await tx
          .update(schema.apiKeys)
          .set({ revokedAt: now })
          .where(and(eq(schema.apiKeys.userId, id), isNull(schema.apiKeys.revokedAt)));
        await revokePendingInvitationsByCreatorTx(tx, id, now);
      });

      return { ok: true, userId: id };
    }

    throw new DocsError(
      'bad_request',
      'Unsupported action; use "role", "disable", "enable", "reset-password", or "remove"',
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

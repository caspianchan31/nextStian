import { asc, eq, isNull, sql } from 'drizzle-orm';
import { asAdmin, readBody, str } from '@/lib/auth/guard';
import { isOwnerRole, type UserRole } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';

export interface PublicUserSummary {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  activeKeyCount: number;
  createdAt: string;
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
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      activeKeyCount: countByUser.get(u.id) ?? 0,
      createdAt: u.createdAt.toISOString(),
    }));

    return { users: list };
  });
}

export async function PATCH(request: Request) {
  return asAdmin(request, async (actor) => {
    if (!isOwnerRole(actor.role)) {
      throw new DocsError('forbidden', 'Only the site owner can change member roles');
    }

    const body = await readBody(request);
    const id = str(body, 'id');
    const role = str(body, 'role');

    if (role !== 'admin' && role !== 'member') {
      throw new DocsError('bad_request', 'Role must be "admin" or "member"');
    }
    if (id === actor.userId) {
      throw new DocsError('bad_request', 'Cannot change your own owner role');
    }

    const db = await ensureDbReady();
    const [target] = await db
      .select({ id: schema.user.id, role: schema.user.role })
      .from(schema.user)
      .where(eq(schema.user.id, id))
      .limit(1);

    if (!target) {
      throw new DocsError('not_found', 'User not found');
    }
    if (target.role === 'owner') {
      throw new DocsError('forbidden', 'Cannot modify an owner account role');
    }

    const [updated] = await db
      .update(schema.user)
      .set({ role, updatedAt: new Date() })
      .where(eq(schema.user.id, id))
      .returning({
        id: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        role: schema.user.role,
        createdAt: schema.user.createdAt,
      });

    return {
      user: {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        role: updated.role,
        createdAt: updated.createdAt.toISOString(),
      },
    };
  });
}

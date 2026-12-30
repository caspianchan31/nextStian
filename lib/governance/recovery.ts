import { randomBytes } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { recordAuditEventSafe } from '../audit/service';
import { revokeUserOAuthGrants } from '../auth/oauth';
import { normalizeEmail, validatePassword } from '../auth/setup';
import { ensureDbReady, schema } from '../db';
import { DocsError } from '../errors';

export interface RecoveryInput {
  email: string;
  /** Sets a new password; omit to keep the current one. */
  password?: string;
  enable?: boolean;
  makeOwner?: boolean;
  revokeKeys?: boolean;
}

/**
 * Break-glass recovery for someone with shell access to the server, for when nobody can sign in.
 * Sessions and OAuth grants of the account are always ended.
 */
export async function recoverAccount(input: RecoveryInput) {
  const email = normalizeEmail(input.email);
  const passwordHash = input.password === undefined ? null : await hashPassword(validatePassword(input.password));
  const db = await ensureDbReady();
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const [target] = await tx.select().from(schema.user).where(eq(schema.user.email, email)).limit(1);
    if (!target) throw new DocsError('not_found', 'User not found');
    await tx
      .update(schema.user)
      .set({
        ...(input.enable ? { disabledAt: null } : {}),
        ...(input.makeOwner ? { role: 'owner' as const } : {}),
        updatedAt: now,
      })
      .where(eq(schema.user.id, target.id));
    if (passwordHash) {
      const updated = await tx
        .update(schema.account)
        .set({ password: passwordHash, updatedAt: now })
        .where(and(eq(schema.account.userId, target.id), eq(schema.account.providerId, 'credential')))
        .returning({ id: schema.account.id });
      if (updated.length === 0) {
        await tx.insert(schema.account).values({
          id: `acc_${randomBytes(12).toString('hex')}`,
          accountId: target.id,
          providerId: 'credential',
          userId: target.id,
          password: passwordHash,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    const sessions = await tx
      .delete(schema.session)
      .where(eq(schema.session.userId, target.id))
      .returning({ id: schema.session.id });
    const tokens = await revokeUserOAuthGrants(tx, target.id, now);
    const keys = input.revokeKeys
      ? await tx
          .update(schema.apiKeys)
          .set({ revokedAt: now })
          .where(and(eq(schema.apiKeys.userId, target.id), isNull(schema.apiKeys.revokedAt)))
          .returning({ id: schema.apiKeys.id })
      : [];
    return { userId: target.id, sessions: sessions.length, tokens, keys: keys.length };
  });
  await recordAuditEventSafe(db, {
    spaceId: null,
    actorType: 'system',
    actorName: 'admin-recover CLI',
    eventType: 'user.password_recovered',
    targetType: 'user',
    targetId: result.userId,
    metadata: {
      passwordReset: passwordHash !== null,
      enabled: Boolean(input.enable),
      madeOwner: Boolean(input.makeOwner),
      sessions: result.sessions,
      tokens: result.tokens,
      keys: result.keys,
    },
  });
  return result;
}

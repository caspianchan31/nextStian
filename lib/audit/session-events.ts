import { eq } from 'drizzle-orm';
import { schema, type AppDbOrTx } from '@/lib/db';
import { hasDistinctClientIp, resolveClientIp } from '@/lib/auth/rate-limit';
import { recordAuditEventSafe } from './service';

/** Sign-in, sign-out and password change records. They carry the client IP, so only the site owner's export shows them. */
export const SESSION_AUDIT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'auth.signed_in',
  'auth.signed_out',
  'auth.password_changed',
]);

export type SessionAuditEventType = 'auth.signed_in' | 'auth.signed_out' | 'auth.password_changed';

export interface SessionAuditDetails {
  method: 'email' | 'oidc' | 'oauth' | 'sign_out' | 'revoked' | 'change_password';
  provider?: string;
  /** Password changes end every other session of the account. */
  otherSessionsRevoked?: boolean;
}

/** The client IP as the rate limiter sees it. Proxy headers count only when the operator trusts the proxy. */
export function trustedClientIp(headers: Headers | null | undefined): string | null {
  if (!headers) return null;
  const ip = resolveClientIp(headers);
  return hasDistinctClientIp(ip) ? ip : null;
}

/** Records a sign-in, sign-out or password change at site level. Never throws, so it cannot fail the request. */
export async function recordSessionAuditEvent(
  db: AppDbOrTx,
  input: {
    eventType: SessionAuditEventType;
    userId: string;
    sessionId?: string | null;
    headers?: Headers | null;
    details: SessionAuditDetails;
  },
): Promise<void> {
  try {
    const [user] = await db
      .select({ name: schema.user.name })
      .from(schema.user)
      .where(eq(schema.user.id, input.userId))
      .limit(1);
    await recordAuditEventSafe(db, {
      spaceId: null,
      actorType: 'user',
      actorId: input.userId,
      actorName: user?.name,
      eventType: input.eventType,
      targetType: 'user',
      targetId: input.userId,
      metadata: {
        ...input.details,
        sessionId: input.sessionId ?? null,
        ip: trustedClientIp(input.headers),
      },
    });
  } catch (error) {
    console.error('[audit] session_event_failed', error instanceof Error ? error.message : 'unknown');
  }
}

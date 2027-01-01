import { and, desc, eq, gt } from 'drizzle-orm';
import { recordSessionAuditEvent } from '@/lib/audit/session-events';
import { copySetCookieHeaders, getAuth } from '@/lib/auth/better-auth';
import { assertTrustedRequest } from '@/lib/auth/network';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { requireUser } from '@/lib/auth/principal';
import { ensureDbReady, schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';

async function currentSessionId(request: Request): Promise<string | null> {
  const auth = await getAuth(request);
  const result = await auth.api.getSession({ headers: request.headers });
  return result?.session?.id ?? null;
}

function sessionView(row: {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
}, currentId: string | null) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    ipAddress: row.ipAddress || null,
    userAgent: row.userAgent || null,
    current: currentId !== null && row.id === currentId,
  };
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);
    const currentId = await currentSessionId(request);
    const db = await ensureDbReady();
    const now = new Date();
    const rows = await db
      .select({
        id: schema.session.id,
        createdAt: schema.session.createdAt,
        updatedAt: schema.session.updatedAt,
        expiresAt: schema.session.expiresAt,
        ipAddress: schema.session.ipAddress,
        userAgent: schema.session.userAgent,
        token: schema.session.token,
      })
      .from(schema.session)
      .where(and(eq(schema.session.userId, user.userId), gt(schema.session.expiresAt, now)))
      .orderBy(desc(schema.session.updatedAt), desc(schema.session.createdAt));

    return Response.json(
      {
        sessions: rows.map((row) => sessionView(row, currentId)),
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);
    const currentId = await currentSessionId(request);
    const body = await readBody(request);
    const sessionId = str(body, 'sessionId');
    if (sessionId.length < 1 || sessionId.length > 200) {
      throw new DocsError('bad_request', 'Invalid session ID');
    }

    const db = await ensureDbReady();
    const [target] = await db
      .select({ id: schema.session.id, token: schema.session.token })
      .from(schema.session)
      .where(and(eq(schema.session.id, sessionId), eq(schema.session.userId, user.userId)))
      .limit(1);
    if (!target) throw new DocsError('not_found', 'Session not found');

    const isCurrent = target.id === currentId;
    if (isCurrent) {
      const auth = await getAuth(request);
      const signOutResponse = await auth.api.signOut({
        headers: request.headers,
        asResponse: true,
      });
      await realtimeAccessChanged();
      const headers = new Headers({ 'Cache-Control': 'private, no-store' });
      copySetCookieHeaders(signOutResponse.headers, headers);
      return Response.json({ ok: true, current: true }, { headers });
    }

    const removed = await db
      .delete(schema.session)
      .where(and(eq(schema.session.id, target.id), eq(schema.session.userId, user.userId)))
      .returning({ id: schema.session.id });
    if (removed.length > 0) {
      await recordSessionAuditEvent(db, {
        eventType: 'auth.signed_out',
        userId: user.userId,
        sessionId: target.id,
        headers: request.headers,
        details: { method: 'revoked' },
      });
    }
    await realtimeAccessChanged();
    return Response.json({ ok: true, current: false }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

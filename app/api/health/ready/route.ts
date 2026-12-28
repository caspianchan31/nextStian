import { sql } from 'drizzle-orm';
import { ensureDbReady, getDbDriver } from '@/lib/db';
import { assertTrustedRequest } from '@/lib/auth/network';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const healthHeaders = {
  'Cache-Control': 'no-store, max-age=0',
  'Content-Type': 'application/json; charset=utf-8',
};

/** Database readiness probe. Migrations must finish and a trivial query must succeed. */
export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const startedAt = Date.now();
    const db = await ensureDbReady();
    await db.execute(sql`SELECT 1`);
    return Response.json(
      {
        status: 'ok',
        service: 'nextstian',
        check: 'ready',
        database: getDbDriver(),
        latencyMs: Date.now() - startedAt,
      },
      { status: 200, headers: healthHeaders },
    );
  } catch (error) {
    console.error('[health] readiness check failed', error instanceof Error ? error.name : 'unknown_error');
    return Response.json(
      { status: 'error', service: 'nextstian', check: 'ready', error: 'database_unavailable' },
      { status: 503, headers: healthHeaders },
    );
  }
}

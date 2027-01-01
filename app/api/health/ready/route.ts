import { sql } from 'drizzle-orm';
import { checkAssetStorage } from '@/lib/assets/health';
import { ensureDbReady, getDbDriver } from '@/lib/db';
import { assertTrustedRequest } from '@/lib/auth/network';
import { realtimeHealth } from '@/lib/realtime/status';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const healthHeaders = {
  'Cache-Control': 'no-store, max-age=0',
  'Content-Type': 'application/json; charset=utf-8',
};

/**
 * Database readiness probe. Migrations must finish and a trivial query must succeed.
 * Asset storage is reported but does not fail readiness, and its probe is bounded by a short timeout.
 * Realtime collaboration is reported the same way, and only while its switch is on.
 */
export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const startedAt = Date.now();
    const storage = checkAssetStorage();
    const db = await ensureDbReady();
    await db.execute(sql`SELECT 1`);
    const latencyMs = Date.now() - startedAt;
    const realtime = realtimeHealth();
    return Response.json(
      {
        status: 'ok',
        service: 'nextstian',
        check: 'ready',
        database: getDbDriver(),
        latencyMs,
        storage: await storage,
        ...(realtime ? { realtime } : {}),
      },
      { status: 200, headers: healthHeaders },
    );
  } catch {
    console.error('[health] readiness_check_failed', 'database_unavailable');
    return Response.json(
      { status: 'error', service: 'nextstian', check: 'ready', error: 'database_unavailable' },
      { status: 503, headers: healthHeaders },
    );
  }
}

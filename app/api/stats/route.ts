import { and, eq, isNull, sql } from 'drizzle-orm';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { isAdminPrincipal, type Principal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { getSpaceStats } from '@/lib/docs/service';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';

export const dynamic = 'force-dynamic';

async function countVisibleActiveKeys(principal: Principal): Promise<number> {
  if (principal.kind === 'anonymous') return 0;
  const db = await ensureDbReady();
  const condition = isAdminPrincipal(principal)
    ? isNull(schema.apiKeys.revokedAt)
    : and(eq(schema.apiKeys.userId, principal.userId), isNull(schema.apiKeys.revokedAt));
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.apiKeys)
    .where(condition);
  return row?.count ?? 0;
}

/** Polled by open pages: metadata-only counters for the sidebar and space content signature. */
export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const spaceParam = new URL(request.url).searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const [stats, activeKeys] = await Promise.all([
      getSpaceStats(principal, spaceParam),
      countVisibleActiveKeys(principal),
    ]);

    return Response.json(
      {
        signature: stats.signature,
        spaceVersion: stats.spaceVersion,
        tools: TOOL_CATALOG.length,
        calls: stats.calls,
        keys: activeKeys,
        revisions: stats.revisions,
        docs: stats.docs.map(({ path, url, title, heading, version, lastActor }) => ({
          path,
          url,
          title,
          heading,
          version,
          actor: lastActor.name,
        })),
      },
      {
        headers: {
          'Cache-Control': cacheControlFor(principal),
          Vary: 'Authorization, Cookie',
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

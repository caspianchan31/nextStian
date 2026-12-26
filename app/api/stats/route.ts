import { and, eq, isNull, sql } from 'drizzle-orm';
import { errorResponse } from '@/lib/auth/guard';
import { listKeys } from '@/lib/auth/keys';
import { assertTrustedRequest } from '@/lib/auth/network';
import {
  cacheControlFor,
  createPrivateAnonymousPrincipal,
  resolvePrincipal,
} from '@/lib/auth/principal';
import { isAdminPrincipal, isOwnerRole, type ActorInfo, type Principal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { getSpaceStats } from '@/lib/docs/service';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';
import { countPendingProposalsForSpace } from '@/lib/proposals/service';

export const dynamic = 'force-dynamic';

function formatActorForStats(principal: Principal, lastActor: ActorInfo): string {
  if (principal.kind === 'anonymous') {
    return lastActor.type === 'api_key' ? 'AI Agent' : 'Maintainer';
  }
  return lastActor.name;
}

async function countVisibleActiveKeys(principal: Principal): Promise<number> {
  if (principal.kind === 'anonymous') return 0;
  if (principal.kind === 'user' && isAdminPrincipal(principal) && !isOwnerRole(principal.role)) {
    const visibleKeys = await listKeys(principal);
    return visibleKeys.filter((k) => !k.revokedAt).length;
  }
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
    const authHeader = request.headers.get('authorization');
    const principal =
      authHeader !== null && !/^Bearer\s+\S+/i.test(authHeader.trim())
        ? createPrivateAnonymousPrincipal()
        : await resolvePrincipal(request);
    const spaceParam = new URL(request.url).searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const [stats, activeKeys] = await Promise.all([
      getSpaceStats(principal, spaceParam),
      countVisibleActiveKeys(principal),
    ]);
    const pendingProposals = await countPendingProposalsForSpace(principal, stats.spaceId);

    return Response.json(
      {
        signature: stats.signature,
        spaceVersion: stats.spaceVersion,
        tools: TOOL_CATALOG.length,
        calls: stats.calls,
        keys: activeKeys,
        revisions: stats.revisions,
        pendingProposals,
        docs: stats.docs.map(({ path, url, title, heading, version, lastActor }) => ({
          path,
          url,
          title,
          heading,
          version,
          actor: formatActorForStats(principal, lastActor),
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

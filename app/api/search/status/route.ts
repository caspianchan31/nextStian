import { assertTrustedRequest } from '@/lib/auth/network';
import { errorResponse } from '@/lib/auth/guard';
import { requireAdmin } from '@/lib/auth/principal';
import { ensureDbReady } from '@/lib/db';
import { getSearchIndexHealth, startSearchRebuild } from '@/lib/search/indexer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };

/** Search index health for site administrators. */
export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    await requireAdmin(request);
    return Response.json(await getSearchIndexHealth(await ensureDbReady()), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Starts a background rebuild; `?force=1` re-indexes pages that look up to date too. */
export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    await requireAdmin(request);
    const db = await ensureDbReady();
    void startSearchRebuild(db, { force: new URL(request.url).searchParams.get('force') === '1' });
    return Response.json({ status: 'rebuilding' }, { status: 202, headers });
  } catch (error) {
    return errorResponse(error);
  }
}

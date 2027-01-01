import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { isRealtimeEnabled } from '@/lib/realtime/config';
import { REALTIME_PATH } from '@/lib/realtime/protocol';
import { realtimeGlobals } from '@/lib/realtime/status';

export const dynamic = 'force-dynamic';

/**
 * Hands the block editor the name of the page's realtime room. `room` is null while the switch is
 * off, the realtime entry is not running, or this user may not edit the page live; the editor then
 * stays in single-user mode. Only signed-in browsers join: API keys and OAuth tokens get null.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const documentId = str(await readBody(request), 'documentId').trim();
    const join = realtimeGlobals.__nextstianRealtimeJoin;
    const room =
      isRealtimeEnabled() && join && principal.kind === 'user' && documentId && !request.headers.has('authorization')
        ? await join(principal, documentId)
        : null;
    return Response.json(
      room && principal.kind === 'user'
        ? { room, path: REALTIME_PATH, user: { id: principal.userId, name: principal.name } }
        : { room: null },
      { headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

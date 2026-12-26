import { assertNoNul, errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { isValidProposalStatus, type ProposalStatus } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import { listProposals } from '@/lib/proposals/service';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    if (principal.kind === 'anonymous') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }
    if (principal.kind !== 'user') {
      throw new DocsError('forbidden', 'API keys cannot access proposal review endpoints');
    }

    const params = new URL(request.url).searchParams;
    const rawSpace = params.get('space')?.trim();
    const spaceSlug = rawSpace ? assertNoNul(rawSpace, 'space') : undefined;

    const rawStatus = params.get('status')?.trim();
    let status: ProposalStatus | 'all' | undefined;
    if (rawStatus) {
      assertNoNul(rawStatus, 'status');
      if (rawStatus === 'all' || isValidProposalStatus(rawStatus)) {
        status = rawStatus;
      } else {
        throw new DocsError(
          'bad_request',
          'Invalid "status": expected one of all, pending, approved, rejected, stale',
        );
      }
    }

    const result = await listProposals(principal, { spaceSlug, status });
    return Response.json(result, {
      headers: {
        'Cache-Control': 'private, no-store',
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

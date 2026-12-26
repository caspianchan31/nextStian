import { assertNoNul, errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { DocsError } from '@/lib/errors';
import { getProposal } from '@/lib/proposals/service';

export const dynamic = 'force-dynamic';

type ProposalRouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(request: Request, context: ProposalRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    if (principal.kind === 'anonymous') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }
    if (principal.kind !== 'user') {
      throw new DocsError('forbidden', 'API keys cannot access proposal review endpoints');
    }

    const { id } = await context.params;
    const proposal = await getProposal(principal, assertNoNul(id, 'id'));
    return Response.json(
      { proposal },
      {
        headers: {
          'Cache-Control': 'private, no-store',
          Vary: 'Authorization, Cookie',
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

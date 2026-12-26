import { assertNoNul, errorResponse, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { DocsError } from '@/lib/errors';
import { approveProposal } from '@/lib/proposals/service';

export const dynamic = 'force-dynamic';

type ProposalRouteContext = {
  params: Promise<{ id: string }>;
};

async function readOptionalReviewNote(request: Request): Promise<string | undefined> {
  const contentType = request.headers.get('content-type') ?? '';
  const text = await request.text();
  if (text.trim() === '') return undefined;
  if (!contentType.startsWith('application/json')) {
    throw new DocsError('bad_request', 'Send application/json');
  }
  if (text.length > 1024 * 1024) {
    throw new DocsError('bad_request', 'Request body is too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DocsError('bad_request', 'Body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DocsError('bad_request', 'Body must be a JSON object');
  }
  const body = parsed as Record<string, unknown>;
  if (body.reviewNote === undefined) return undefined;
  return str(body, 'reviewNote');
}

export async function POST(request: Request, context: ProposalRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    if (principal.kind === 'anonymous') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }
    if (principal.kind !== 'user') {
      throw new DocsError('forbidden', 'API keys cannot approve proposals');
    }

    const { id } = await context.params;
    const reviewNote = await readOptionalReviewNote(request);
    const result = await approveProposal(principal, assertNoNul(id, 'id'), { reviewNote });

    const headers = {
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Cookie',
    };

    if (result.conflict) {
      return Response.json(
        {
          error: 'version_conflict',
          message:
            result.proposal.reviewNote ||
            'Proposal is stale because the document changed since it was proposed',
          proposal: result.proposal,
        },
        { status: 409, headers },
      );
    }

    return Response.json(
      { proposal: result.proposal, document: result.document },
      { status: 200, headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

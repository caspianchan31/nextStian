import { createComment, listPageComments } from '@/lib/collab/comments';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) =>
  collabRoute(request, (principal) =>
    listPageComments(principal, new URL(request.url).searchParams.get('documentId') ?? ''),
  );

export const POST = (request: Request) =>
  collabRoute(request, async (principal, body) => createComment(principal, await body()));

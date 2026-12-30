import { deleteComment } from '@/lib/collab/comments';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const DELETE = (request: Request, context: { params: Promise<{ id: string }> }) =>
  collabRoute(request, async (principal) => deleteComment(principal, (await context.params).id));

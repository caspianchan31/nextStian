import { decideReview } from '@/lib/collab/reviews';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const POST = (request: Request, context: { params: Promise<{ id: string }> }) =>
  collabRoute(request, async (principal, body) => decideReview(principal, (await context.params).id, await body()));

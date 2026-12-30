import { purgeNow } from '@/lib/collab/retention';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const POST = (request: Request, context: { params: Promise<{ slug: string }> }) =>
  collabRoute(request, async (principal) => purgeNow(principal, (await context.params).slug));

import { setThreadStatus } from '@/lib/collab/comments';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const PATCH = (request: Request, context: { params: Promise<{ id: string }> }) =>
  collabRoute(request, async (principal, body) =>
    setThreadStatus(principal, (await context.params).id, (await body()).status),
  );

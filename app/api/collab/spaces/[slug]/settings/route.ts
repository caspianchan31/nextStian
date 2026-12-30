import { getCollaborationSettings, setCollaborationSettings } from '@/lib/collab/retention';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ slug: string }> };

export const GET = (request: Request, context: Context) =>
  collabRoute(request, async (principal) => getCollaborationSettings(principal, (await context.params).slug));

export const PUT = (request: Request, context: Context) =>
  collabRoute(request, async (principal, body) =>
    setCollaborationSettings(principal, (await context.params).slug, await body()),
  );

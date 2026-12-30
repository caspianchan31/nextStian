import { getBundle, updateBundle } from '@/lib/collab/reviews';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, context: Context) =>
  collabRoute(request, async (principal) => getBundle(principal, (await context.params).id));

export const PATCH = (request: Request, context: Context) =>
  collabRoute(request, async (principal, body) => updateBundle(principal, (await context.params).id, await body()));

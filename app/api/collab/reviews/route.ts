import { createBundle, listBundles } from '@/lib/collab/reviews';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) =>
  collabRoute(request, (principal) => {
    const params = new URL(request.url).searchParams;
    return listBundles(principal, {
      space: params.get('space') || undefined,
      documentId: params.get('documentId') || undefined,
    });
  });

export const POST = (request: Request) =>
  collabRoute(request, async (principal, body) => createBundle(principal, await body()));

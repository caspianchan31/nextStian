import { listBundleOptions } from '@/lib/collab/reviews';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) =>
  collabRoute(request, (principal) =>
    listBundleOptions(principal, new URL(request.url).searchParams.get('space') ?? ''),
  );

import { errorResponse } from '@/lib/auth/guard';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { ANONYMOUS_PRINCIPAL } from '@/lib/auth/types';
import { searchReadableSpaces } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('authorization');
    const principal =
      authHeader !== null && !/^Bearer\s+\S+/i.test(authHeader.trim())
        ? ANONYMOUS_PRINCIPAL
        : await resolvePrincipal(request);
    const url = new URL(request.url);
    const query = url.searchParams.get('query') ?? '';
    const spaceParam = url.searchParams.get('space')?.trim() || undefined;
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 50)
        : undefined;
    const tag = url.searchParams.get('tag')?.split(',').filter(Boolean);
    const locale = url.searchParams.get('locale') ?? undefined;

    const results = await searchReadableSpaces(principal, query, spaceParam, {
      limit,
      tag: tag && tag.length > 0 ? tag : undefined,
      locale,
    });

    return Response.json(results, {
      status: 200,
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

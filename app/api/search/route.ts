import { errorResponse } from '@/lib/auth/guard';
import {
  cacheControlFor,
  createPrivateAnonymousPrincipal,
  resolvePrincipal,
} from '@/lib/auth/principal';
import { searchReadableSpaces, searchReadableSpacesPaged } from '@/lib/docs/source';
import { instrumentSearch } from '@/lib/telemetry/instrument';
import { parseSearchFilters } from '@/lib/search/facets';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('authorization');
    const principal =
      authHeader !== null && !/^Bearer\s+\S+/i.test(authHeader.trim())
        ? createPrivateAnonymousPrincipal()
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
    const filters = parseSearchFilters(url.searchParams);

    const format = url.searchParams.get('format')?.trim().toLowerCase();
    const rawPage = url.searchParams.get('page');
    const rawPageSize = url.searchParams.get('pageSize');
    const parsedPage = rawPage !== null ? Number(rawPage) : undefined;
    const parsedPageSize = rawPageSize !== null ? Number(rawPageSize) : undefined;

    if (format === 'notion' || rawPage !== null || rawPageSize !== null) {
      const result = await instrumentSearch(
        'http',
        () =>
          searchReadableSpacesPaged(principal, query, spaceParam, {
            page: parsedPage,
            pageSize: parsedPageSize,
            tag: tag && tag.length > 0 ? tag : undefined,
            locale,
            filters,
            facets: url.searchParams.get('facets') === '1',
          }),
        (found) => found.results.length,
      );
      return Response.json(result, {
        status: 200,
        headers: {
          'Cache-Control': cacheControlFor(principal),
          Vary: 'Authorization, Cookie',
        },
      });
    }

    const results = await instrumentSearch(
      'http',
      () =>
        searchReadableSpaces(principal, query, spaceParam, {
          limit,
          tag: tag && tag.length > 0 ? tag : undefined,
          locale,
          filters,
        }),
      (found) => found.length,
    );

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

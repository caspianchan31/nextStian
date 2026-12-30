import { exportCollaboration } from '@/lib/collab/retention';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const GET = (request: Request, context: { params: Promise<{ slug: string }> }) =>
  collabRoute(request, async (principal) => {
    const data = await exportCollaboration(principal, (await context.params).slug);
    const filename = `nextstian-${data.space.slug}-reviews-${data.exportedAt.slice(0, 10)}.json`;
    return new Response(JSON.stringify(data, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAdmin } from '@/lib/auth/principal';
import { exportToZip } from '@/lib/docs/import-export';
import { DEFAULT_SPACE_SLUG, normalizeSpaceSlug } from '@/lib/docs/paths';

export async function GET(request: Request): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const admin = await requireAdmin(request);

    const url = new URL(request.url);
    const rawSpace = url.searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const spaceSlug = normalizeSpaceSlug(rawSpace);

    const zipBytes = await exportToZip(admin, spaceSlug);
    const date = new Date().toISOString().slice(0, 10);
    const filename = `nextstian-${spaceSlug}-${date}.zip`;

    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': String(zipBytes.byteLength),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

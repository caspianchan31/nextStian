import { eq } from 'drizzle-orm';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireUser } from '@/lib/auth/principal';
import { canManageSpace, canReadSpaceWithRole } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { exportToZip, prepareExportWithAssets } from '@/lib/docs/import-export';
import { DEFAULT_SPACE_SLUG, normalizeSpaceSlug } from '@/lib/docs/paths';
import { getPrincipalMemberRole, NOT_FOUND_MESSAGE } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);

    const url = new URL(request.url);
    const rawSpace = url.searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const spaceSlug = normalizeSpaceSlug(rawSpace);

    const db = await ensureDbReady();
    const [space] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.slug, spaceSlug))
      .limit(1);
    const memberRole = space ? await getPrincipalMemberRole(db, user, space.id) : null;
    if (!space || !canReadSpaceWithRole(user, space, memberRole)) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    if (!canManageSpace(user, memberRole)) {
      throw new DocsError('forbidden', 'Space administrator permission required for export', {
        requiredScope: 'admin',
      });
    }

    const date = new Date().toISOString().slice(0, 10);
    const headers = {
      'Content-Type': 'application/zip',
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Cookie',
      'X-Content-Type-Options': 'nosniff',
    };

    if (url.searchParams.get('assets') === '1') {
      const { stream, skipped } = await prepareExportWithAssets(user, space.slug);
      const filename = `nextstian-${space.slug}-${date}-with-images.zip`;
      return new Response(stream, {
        status: 200,
        headers: {
          ...headers,
          'Content-Disposition': `attachment; filename="${filename}"`,
          // Videos left out of the archive; manifest.json lists them under assets.skipped.
          'X-Nextstian-Skipped-Assets': String(skipped.length),
        },
      });
    }

    const zipBytes = await exportToZip(user, space.slug);
    const filename = `nextstian-${space.slug}-${date}.zip`;

    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: {
        ...headers,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': String(zipBytes.byteLength),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

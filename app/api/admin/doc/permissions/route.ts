import { and, eq, isNull } from 'drizzle-orm';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { ensureDbReady, schema } from '@/lib/db';
import { describeEffectiveAccess } from '@/lib/docs/effective-access';
import { checkGrantSubjects, listGrantCandidates } from '@/lib/docs/grant-subjects';
import {
  assertPageAccess,
  listPagePermissions,
  pageGrantSelf,
  updatePageAccess,
  type SetPageAccessInput,
} from '@/lib/docs/page-permissions';
import { resolveAuthorizedSpaceWithRole } from '@/lib/docs/service';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

async function loadPage(request: Request) {
  const principal = await requireAuthenticated(request);
  const db = await ensureDbReady();
  const params = new URL(request.url).searchParams;
  const spaceSlug = params.get('space')?.trim() || DEFAULT_SPACE_SLUG;
  const documentId = params.get('documentId')?.trim();
  if (!documentId) throw new DocsError('bad_request', 'Missing "documentId"');
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');
  const [document] = await db
    .select({ id: schema.documents.id, spaceId: schema.documents.spaceId, accessMode: schema.documents.accessMode, path: schema.documents.path })
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.id, documentId),
        eq(schema.documents.spaceId, space.id),
        isNull(schema.documents.deletedAt),
      ),
    )
    .limit(1);
  if (!document) throw new DocsError('not_found', 'Document or space not found');
  await assertPageAccess(db, principal, space, memberRole, document, 'read', document.path);
  return { principal, db, space, memberRole, document };
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const { principal, db, space, memberRole, document } = await loadPage(request);
    const grants = await listPagePermissions(db, document.spaceId, document.id);
    const effective = await describeEffectiveAccess(db, { principal, space, memberRole, documentId: document.id });
    const candidates =
      effective.viewer.level === 'manager'
        ? await listGrantCandidates(db, { principal, spaceId: space.id, memberRole, grants })
        : null;
    return Response.json(
      { documentId: document.id, accessMode: document.accessMode, grants, effective, candidates, self: pageGrantSelf(principal, memberRole) },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const { principal, db, space, memberRole, document } = await loadPage(request);
    const body = await readBody(request);
    // Checked first, so subject validation cannot be used to probe who is in a space.
    await assertPageAccess(db, principal, space, memberRole, document, 'manage', document.path);
    const accessMode = str(body, 'accessMode') as SetPageAccessInput['accessMode'];
    const grants = await checkGrantSubjects(
      db,
      document.spaceId,
      accessMode === 'restricted' && Array.isArray(body.grants) ? body.grants : [],
      await listPagePermissions(db, document.spaceId, document.id),
    );
    const input: SetPageAccessInput = {
      accessMode,
      grants,
    };
    const result = await updatePageAccess(db, principal, space, memberRole, document, input);
    return Response.json(
      { documentId: document.id, ...result },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

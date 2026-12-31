import { assertNoNul, errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import type { Principal } from '@/lib/auth/types';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import {
  createDoc,
  deleteDoc,
  listDeleted,
  moveDoc,
  previewMove,
  readDoc,
  replaceDoc,
  summaries,
  updateFrontmatter,
} from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

function assertRestWriteAllowed(principal: Principal): void {
  if (principal.kind === 'api_key' && principal.writeMode === 'propose') {
    throw new DocsError(
      'forbidden',
      'Propose-only API keys must submit proposals via /api/mcp rather than REST /api/admin/doc',
    );
  }
}

function optionalSpaceField(body: Record<string, unknown>): string | undefined {
  if (body.space === undefined) return undefined;
  const value = str(body, 'space').trim();
  return value || undefined;
}

function optionalParentField(body: Record<string, unknown>): string | null | undefined {
  if (body.parentId === undefined) return undefined;
  if (body.parentId === null) return null;
  const value = str(body, 'parentId').trim();
  return value || null;
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const params = new URL(request.url).searchParams;
    const path = params.get('path');
    const rawSpace = params.get('space')?.trim();
    const explicitSpace = rawSpace ? assertNoNul(rawSpace, 'space') : undefined;
    const spaceSlug = explicitSpace || DEFAULT_SPACE_SLUG;
    const data = path
      ? await readDoc(principal, assertNoNul(path, 'path'), explicitSpace)
      : {
          docs: await summaries(principal, '', spaceSlug),
          deleted: await listDeleted(principal, spaceSlug),
        };
    return Response.json(data, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    assertRestWriteAllowed(principal);
    const body = await readBody(request);
    const result = await createDoc(principal, {
      path: body.path === undefined ? undefined : str(body, 'path'),
      space: optionalSpaceField(body),
      parentId: optionalParentField(body) ?? undefined,
      title: body.title === undefined ? undefined : str(body, 'title'),
      description: body.description === undefined ? undefined : str(body, 'description'),
      content: str(body, 'content'),
    });
    return Response.json(result, {
      status: 201,
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    assertRestWriteAllowed(principal);
    const body = await readBody(request);
    if (body.editor !== undefined && body.editor !== 'blocks') {
      throw new DocsError('bad_request', '"editor" must be "blocks" when provided');
    }
    if (body.autosave !== undefined && typeof body.autosave !== 'boolean') {
      throw new DocsError('bad_request', '"autosave" must be a boolean when provided');
    }
    const summary =
      typeof body.summary === 'string' && body.summary.trim()
        ? body.summary
        : principal.kind === 'api_key'
          ? undefined
          : 'Web 在线编辑保存';
    const result = await replaceDoc(principal, {
      path: str(body, 'path'),
      space: optionalSpaceField(body),
      content: str(body, 'content'),
      expectedVersion: int(body, 'expectedVersion'),
      summary,
      editor: body.editor === 'blocks' ? 'blocks' : undefined,
      autosave: body.autosave === true,
    });
    return Response.json(result, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    assertRestWriteAllowed(principal);
    const body = await readBody(request);
    if (body.confirmWiderAccess !== undefined && typeof body.confirmWiderAccess !== 'boolean') {
      throw new DocsError('bad_request', '"confirmWiderAccess" must be a boolean');
    }
    const headers = {
      'Cache-Control': cacheControlFor(principal),
      Vary: 'Authorization, Cookie',
    };
    const expectedVersion = body.expectedVersion === undefined ? undefined : int(body, 'expectedVersion');
    // Title or icon change: { path, title?, icon? }. The path, and with it the link, stays as it is.
    // `icon: null` or an empty string removes the icon.
    if (body.from === undefined && body.to === undefined && body.path !== undefined) {
      const set: Record<string, string | null> = {};
      if (body.icon !== undefined) {
        if (body.icon !== null && typeof body.icon !== 'string') {
          throw new DocsError('bad_request', '"icon" must be a string or null');
        }
        set.icon = body.icon?.trim() || null;
      }
      if (body.title !== undefined || body.icon === undefined) {
        const title = str(body, 'title').trim();
        if (!title) throw new DocsError('bad_request', 'Missing "title"');
        set.title = title;
      }
      const renamed = await updateFrontmatter(principal, {
        path: str(body, 'path'),
        space: optionalSpaceField(body),
        set,
        expectedVersion,
      });
      return Response.json(renamed, { headers });
    }
    const syncTitle = body.syncTitle === true;
    let synchronizedTitle: string | undefined;
    if (syncTitle) {
      const explicitTitle = typeof body.title === 'string' ? str(body, 'title').trim() : '';
      const fallbackTitle =
        body.to === undefined ? '' : (str(body, 'to').split('/').pop()?.replace(/\.mdx?$/i, '') ?? '');
      synchronizedTitle = explicitTitle || fallbackTitle;
      if (!synchronizedTitle) throw new DocsError('bad_request', 'Missing title for synchronized rename');
    }
    const move = {
      from: str(body, 'from'),
      to: body.to === undefined ? undefined : str(body, 'to'),
      slug: body.slug === undefined ? undefined : str(body, 'slug'),
      parentId: optionalParentField(body),
      beforeId: body.beforeId === undefined ? undefined : str(body, 'beforeId'),
      afterId: body.afterId === undefined ? undefined : str(body, 'afterId'),
      space: optionalSpaceField(body),
      expectedVersion,
      confirmWiderAccess: body.confirmWiderAccess === true,
      ...(synchronizedTitle ? { syncTitle: synchronizedTitle } : {}),
    };
    const result = body.preview === true ? await previewMove(principal, move) : await moveDoc(principal, move);
    return Response.json(result, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const contentType = request.headers.get('content-type') ?? '';
    let docPath: string;
    let space: string | undefined;
    let expectedVersion: number | undefined;

    if (contentType.startsWith('application/json')) {
      const body = await readBody(request);
      docPath = str(body, 'path');
      space = optionalSpaceField(body);
      expectedVersion = body.expectedVersion === undefined ? undefined : int(body, 'expectedVersion');
    } else {
      const params = new URL(request.url).searchParams;
      const rawPath = params.get('path');
      if (!rawPath) throw new DocsError('bad_request', 'Missing "path"');
      docPath = assertNoNul(rawPath, 'path');
      const rawSpace = params.get('space')?.trim();
      space = rawSpace ? assertNoNul(rawSpace, 'space') : undefined;
      const rawVersion = params.get('expectedVersion');
      expectedVersion =
        rawVersion === null ? undefined : int({ expectedVersion: Number(rawVersion || NaN) }, 'expectedVersion');
    }

    const result = await deleteDoc(principal, {
      path: docPath,
      space,
      expectedVersion,
    });
    return Response.json(result, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

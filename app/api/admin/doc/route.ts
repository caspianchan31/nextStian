import { assertNoNul, errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import type { Principal } from '@/lib/auth/types';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { createDoc, deleteDoc, listDeleted, moveDoc, readDoc, replaceDoc, summaries, updateFrontmatter } from '@/lib/docs/service';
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

function optionalParentField(body: Record<string, unknown>): string | undefined {
  if (body.parentId === undefined) return undefined;
  const value = str(body, 'parentId').trim();
  return value || undefined;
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
      path: str(body, 'path'),
      space: optionalSpaceField(body),
      parentId: optionalParentField(body),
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
    const result = await moveDoc(principal, {
      from: str(body, 'from'),
      to: str(body, 'to'),
      space: optionalSpaceField(body),
      expectedVersion: body.expectedVersion === undefined ? undefined : int(body, 'expectedVersion'),
    });
    const syncTitle = body.syncTitle === true;
    if (syncTitle) {
      const explicitTitle = typeof body.title === 'string' ? str(body, 'title').trim() : '';
      const fallbackTitle = result.path.split('/').pop()?.replace(/\.mdx?$/i, '') ?? '';
      const title = explicitTitle || fallbackTitle;
      if (!title) throw new DocsError('bad_request', 'Missing title for synchronized rename');
      const renamed = await updateFrontmatter(principal, {
        path: result.path,
        space: optionalSpaceField(body),
        set: { title },
        expectedVersion: result.version,
      });
      return Response.json(renamed, {
        headers: {
          'Cache-Control': cacheControlFor(principal),
          Vary: 'Authorization, Cookie',
        },
      });
    }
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

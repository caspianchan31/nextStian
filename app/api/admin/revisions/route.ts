import { asAdmin, int, readBody, str } from '@/lib/auth/guard';
import { webAdmin } from '@/lib/docs/principal';
import { getRevision, listRevisions, restoreRevision } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  return asAdmin(request, async () => {
    const path = params.get('path');
    if (!path) throw new DocsError('bad_request', 'Missing "path"');
    const version = params.get('version');
    return version ? getRevision(webAdmin, path, Number(version)) : listRevisions(webAdmin, path);
  });
}

export async function POST(request: Request) {
  return asAdmin(request, async () => {
    const body = await readBody(request);
    return restoreRevision(webAdmin, {
      path: str(body, 'path'),
      version: int(body, 'version'),
      expectedVersion: int(body, 'expectedVersion'),
    });
  });
}

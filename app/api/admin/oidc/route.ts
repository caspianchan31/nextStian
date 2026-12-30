import { asUser, readBody, str } from '@/lib/auth/guard';
import { DocsError } from '@/lib/errors';
import { getOidcSyncOverview, runOidcSync } from '@/lib/governance/oidc-admin';

export async function GET(request: Request) {
  return asUser(request, (user) => getOidcSyncOverview(user));
}

export async function POST(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    if (typeof body.dryRun !== 'boolean') throw new DocsError('bad_request', '"dryRun" must be a boolean');
    if (body.groups !== undefined && !Array.isArray(body.groups)) {
      throw new DocsError('bad_request', '"groups" must be a list of strings');
    }
    return runOidcSync(user, {
      dryRun: body.dryRun,
      mapping: body.mapping === undefined ? undefined : str(body, 'mapping'),
      userId: body.userId === undefined ? undefined : str(body, 'userId'),
      groups: body.groups as string[] | undefined,
    });
  });
}

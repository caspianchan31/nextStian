import { asUser, readBody, str } from '@/lib/auth/guard';
import { issueKey, listKeys, revokeKey } from '@/lib/auth/keys';
import { DocsError } from '@/lib/errors';

const strings = (value: unknown, key: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DocsError('bad_request', `"${key}" must be a list of strings`);
  }
  return value as string[];
};

export async function GET(request: Request) {
  return asUser(request, async (user) => ({ keys: await listKeys(user) }));
}

export async function POST(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    return issueKey(user, {
      name: str(body, 'name'),
      scopes: strings(body.scopes, 'scopes'),
      pathPrefixes: strings(body.pathPrefixes, 'pathPrefixes'),
    });
  });
}

export async function DELETE(request: Request) {
  return asUser(request, async (user) => ({
    key: await revokeKey(user, str(await readBody(request), 'id')),
  }));
}

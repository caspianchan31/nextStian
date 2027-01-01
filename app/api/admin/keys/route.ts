import { asUser, readBody, str } from '@/lib/auth/guard';
import { issueKey, listKeys, revokeKey, rotateKey, transferKey, updateKey } from '@/lib/auth/keys';
import { isValidApiKeyLifetime, isValidApiKeyWriteMode, type ApiKeyWriteMode } from '@/lib/auth/types';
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
    const spaceIds = body.spaceIds !== undefined ? strings(body.spaceIds, 'spaceIds') : undefined;
    const spaceSlugs =
      body.spaceSlugs !== undefined ? strings(body.spaceSlugs, 'spaceSlugs') : undefined;
    let writeMode: ApiKeyWriteMode | undefined;
    if (body.writeMode !== undefined) {
      const rawWriteMode = str(body, 'writeMode');
      if (!isValidApiKeyWriteMode(rawWriteMode)) {
        throw new DocsError('bad_request', 'Invalid "writeMode": expected "direct" or "propose"');
      }
      writeMode = rawWriteMode;
    }
    const expiresInDays = body.expiresInDays;
    if (expiresInDays !== undefined && !isValidApiKeyLifetime(expiresInDays)) {
      throw new DocsError('bad_request', 'Invalid "expiresInDays": expected 30, 90, 365 or null for no expiry');
    }
    return issueKey(user, {
      name: str(body, 'name'),
      scopes: strings(body.scopes, 'scopes'),
      pathPrefixes: strings(body.pathPrefixes, 'pathPrefixes'),
      ...(spaceIds !== undefined ? { spaceIds } : {}),
      ...(spaceSlugs !== undefined ? { spaceSlugs } : {}),
      ...(writeMode !== undefined ? { writeMode } : {}),
      ...(expiresInDays !== undefined ? { expiresInDays } : {}),
    });
  });
}

export async function DELETE(request: Request) {
  return asUser(request, async (user) => ({
    key: await revokeKey(user, str(await readBody(request), 'id')),
  }));
}

export async function PATCH(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    const action = str(body, 'action');
    if (action === 'rotate') return rotateKey(user, str(body, 'id'));
    if (action === 'transfer') return { key: await transferKey(user, str(body, 'id'), str(body, 'userId')) };
    throw new DocsError('bad_request', 'Unsupported action; use "rotate" or "transfer"');
  });
}

export async function PUT(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    const spaceIds = body.spaceIds !== undefined ? strings(body.spaceIds, 'spaceIds') : undefined;
    const spaceSlugs =
      body.spaceSlugs !== undefined ? strings(body.spaceSlugs, 'spaceSlugs') : undefined;
    let writeMode: ApiKeyWriteMode | undefined;
    if (body.writeMode !== undefined) {
      const rawWriteMode = str(body, 'writeMode');
      if (!isValidApiKeyWriteMode(rawWriteMode)) {
        throw new DocsError('bad_request', 'Invalid "writeMode": expected "direct" or "propose"');
      }
      writeMode = rawWriteMode;
    }
    return {
      key: await updateKey(user, {
        id: str(body, 'id'),
        name: str(body, 'name'),
        scopes: strings(body.scopes, 'scopes'),
        pathPrefixes: strings(body.pathPrefixes, 'pathPrefixes'),
        ...(spaceIds !== undefined ? { spaceIds } : {}),
        ...(spaceSlugs !== undefined ? { spaceSlugs } : {}),
        ...(writeMode !== undefined ? { writeMode } : {}),
      }),
    };
  });
}

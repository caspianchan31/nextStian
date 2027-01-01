import { isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '@/app/(shell)/docs/[[...slug]]/page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { createDoc } from '@/lib/docs/service';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/principal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/principal')>()),
  resolvePrincipal: vi.fn(),
}));

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('empty-owner', 'owner');
const viewer = user('empty-viewer', 'member');

async function open(principal: Principal, ...slug: string[]) {
  vi.mocked(resolvePrincipal).mockResolvedValue(principal);
  const element = await Page({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
  if (!isValidElement(element)) throw new Error('expected an element');
  const component = element as ReactElement<object, (props: object) => Promise<ReactElement>>;
  return renderToStaticMarkup(await component.type(component.props));
}

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const item of [owner, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaces).values([
    { id: 'space_empty', slug: 'empty', name: 'Empty', visibility: 'internal' },
    { id: 'space_secret', slug: 'secret', name: 'Secret', visibility: 'private' },
    { id: 'space_noindex', slug: 'noindex', name: 'No index', visibility: 'internal' },
  ]);
  await createDoc(owner, { space: 'noindex', path: 'start.mdx', title: 'Start', content: 'Hello' });
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

describe('space root without a home page', () => {
  it('offers to create the first page only to someone who can write', async () => {
    expect(await open(owner, 'empty')).toContain('href="/edit/empty?new=1"');
    const readOnly = await open(viewer, 'empty');
    expect(readOnly).toContain('这里还没有页面');
    expect(readOnly).not.toContain('创建第一个页面');
  });

  it('stays a 404 for anyone who cannot read the space', async () => {
    const notFound = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };
    await expect(open(viewer, 'secret')).rejects.toMatchObject(notFound);
    await expect(open(ANONYMOUS_PRINCIPAL, 'empty')).rejects.toMatchObject(notFound);
    await expect(open(owner, 'missing')).rejects.toMatchObject(notFound);
  });

  it('opens the first page when the space has pages but no home page', async () => {
    await expect(open(viewer, 'noindex')).rejects.toMatchObject({
      digest: expect.stringContaining('/docs/noindex/start'),
    });
  });
});

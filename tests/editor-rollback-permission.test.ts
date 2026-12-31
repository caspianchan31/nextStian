import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '@/app/(shell)/edit/[[...slug]]/page';
import { Editor, RollbackButton } from '@/components/editor';
import { resolvePrincipal } from '@/lib/auth/principal';
import { createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, patchSection, restoreRevision } from '@/lib/docs/service';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/principal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/principal')>()),
  resolvePrincipal: vi.fn(),
}));

const user = (id: string) => createUserPrincipal({ id, email: `${id}@example.com`, name: id, role: 'member' });
const owner = createUserPrincipal({ id: 'rb-owner', email: 'rb-owner@example.com', name: 'o', role: 'owner' });
const admin = user('rb-admin');
const editor = user('rb-editor');
const manager = user('rb-manager');

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let version = 0;

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const item of [owner, admin, editor, manager]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: admin.userId, role: 'admin' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: manager.userId, role: 'editor' },
  ]);
  const page = await createDoc(owner, { path: 'guide.mdx', title: 'Guide', content: '## Intro\n\nfirst' });
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, page.docId));
  await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
    accessMode: 'restricted',
    grants: [
      { subjectType: 'user', subjectId: editor.userId, role: 'editor' },
      { subjectType: 'user', subjectId: manager.userId, role: 'manager' },
    ],
  });
  version = (
    await patchSection(owner, {
      path: 'guide.mdx',
      space: 'main',
      heading: 'Intro',
      content: 'second',
      expectedVersion: page.version,
    })
  ).version;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

function findEditor(node: ReactNode): ReactElement<{ canRollback: boolean }> | undefined {
  if (Array.isArray(node)) return node.map(findEditor).find(Boolean);
  if (!isValidElement<{ children?: ReactNode; canRollback: boolean }>(node)) return undefined;
  return node.type === Editor ? node : findEditor(node.props.children);
}

async function canRollback(principal: Principal) {
  vi.mocked(resolvePrincipal).mockResolvedValue(principal);
  const element = await Page({
    params: Promise.resolve({ slug: ['main', 'guide'] }),
    searchParams: Promise.resolve({}),
  });
  return findEditor(element)?.props.canRollback;
}

const button = (allowed: boolean) =>
  renderToStaticMarkup(
    createElement(RollbackButton, {
      allowed,
      busy: false,
      confirming: false,
      onClick: () => undefined,
      onBlur: () => undefined,
    }),
  );

describe('rolling back to an older revision', () => {
  it('offers it in the editor exactly to those the server lets roll back', async () => {
    // Without a manager grant the restricted page answers not_found; a manager grant still lacks `admin`.
    for (const [actor, code] of [
      [editor, 'not_found'],
      [manager, 'forbidden'],
    ] as const) {
      expect(await canRollback(actor)).toBe(false);
      await expect(
        restoreRevision(actor, { path: 'guide.mdx', space: 'main', version: 1, expectedVersion: version }),
      ).rejects.toMatchObject({ code });
    }
    for (const actor of [admin, owner]) {
      expect(await canRollback(actor)).toBe(true);
      const restored = await restoreRevision(actor, {
        path: 'guide.mdx',
        space: 'main',
        version: 1,
        expectedVersion: version,
      });
      version = restored.version;
    }
  });

  it('disables the button and says which role is needed', () => {
    expect(button(false)).toContain('disabled=""');
    expect(button(false)).toContain('回滚到旧版本需要空间的 admin 或 owner 角色');
    expect(button(true)).not.toContain('disabled=""');
    expect(button(true)).not.toContain('admin');
  });
});

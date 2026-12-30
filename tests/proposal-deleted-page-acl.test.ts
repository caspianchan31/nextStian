import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import {
  approveProposal,
  createProposal,
  getProposal,
  listProposals,
  listProposalsForApiKey,
  rejectProposal,
} from '@/lib/proposals/service';

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('gone-owner', 'owner');
const editor = user('gone-editor', 'member');
const viewer = user('gone-viewer', 'member');
const granted = user('gone-granted', 'member');

const key = (id: string, userId: string, userRole: 'owner' | 'member', writeMode: 'direct' | 'propose') =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId,
    userRole,
    scopes: ['read', 'write'],
    pathPrefixes: [''],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode,
  });

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  for (const item of [owner, editor, viewer, granted]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
    { spaceId: DEFAULT_SPACE_ID, userId: granted.userId, role: 'editor' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

async function pageWithProposal(path: string, parentId?: string) {
  const page = await docs.createDoc(owner, {
    space: 'main',
    path,
    title: 'Page',
    content: '## Intro\n\noriginal body\n',
    ...(parentId ? { parentId } : {}),
  });
  const proposal = await createProposal(key('gone-propose', owner.userId, 'owner', 'propose'), {
    spaceSlug: 'main',
    documentId: page.docId,
    path: page.path,
    title: 'Page',
    action: 'replace',
    baseVersion: page.version,
    proposedContent: '---\ntitle: Page\n---\n\n## Intro\n\nproposed body\n',
    summary: 'change',
  });
  return { page, proposalId: proposal.id };
}

async function restrict(documentId: string) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId));
  await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
    accessMode: 'restricted',
    grants: [{ subjectType: 'user', subjectId: granted.userId, role: 'editor' }],
  });
}

const remove = (page: { path: string; version: number }) =>
  docs.deleteDoc(owner, { space: 'main', path: page.path, expectedVersion: page.version });

const listed = async (principal: Principal) => {
  const options = { spaceSlug: 'main' };
  const result =
    principal.kind === 'api_key'
      ? await listProposalsForApiKey(principal, options)
      : await listProposals(principal as typeof owner, options);
  return { ids: result.proposals.map((item) => item.id).sort(), total: result.counts.all };
};

const ungranted: Principal[] = [
  viewer,
  editor,
  key('gone-viewer-key', viewer.userId, 'member', 'direct'),
  key('gone-editor-key', editor.userId, 'member', 'direct'),
];

async function expectHidden(proposalId: string) {
  for (const principal of ungranted) expect(await listed(principal)).toEqual({ ids: [], total: 0 });
  for (const actor of [viewer, editor]) {
    await expect(getProposal(actor, proposalId)).rejects.toMatchObject({ code: 'not_found' });
  }
  await expect(approveProposal(editor, proposalId)).rejects.toMatchObject({ code: 'not_found' });
  await expect(rejectProposal(editor, proposalId)).rejects.toMatchObject({ code: 'not_found' });
}

describe('proposals of deleted pages', () => {
  it('stay hidden from readers without a grant after a restricted page is deleted', async () => {
    const { page, proposalId } = await pageWithProposal('closed.mdx');
    await restrict(page.docId);
    await remove(page);

    await expectHidden(proposalId);
    for (const actor of [owner, granted]) {
      expect(await listed(actor)).toEqual({ ids: [proposalId], total: 1 });
      await expect(getProposal(actor, proposalId)).resolves.toMatchObject({ id: proposalId });
    }
  });

  it('keep the restriction of a deleted ancestor', async () => {
    const parent = await docs.createDoc(owner, { space: 'main', path: 'closed.mdx', title: 'Parent', content: 'parent' });
    const { page, proposalId } = await pageWithProposal('closed/child.mdx', parent.docId);
    await restrict(parent.docId);
    await remove(page);
    await expectHidden(proposalId);

    await remove(parent);
    await expectHidden(proposalId);
    expect(await listed(owner)).toEqual({ ids: [proposalId], total: 1 });
    await expect(getProposal(owner, proposalId)).resolves.toMatchObject({ id: proposalId });
  });

  it('stay readable to members when the deleted page was not restricted', async () => {
    const { page, proposalId } = await pageWithProposal('shared.mdx');
    await remove(page);

    for (const actor of [viewer, editor]) {
      expect(await listed(actor)).toEqual({ ids: [proposalId], total: 1 });
      await expect(getProposal(actor, proposalId)).resolves.toMatchObject({ id: proposalId });
    }
    await expect(rejectProposal(editor, proposalId)).resolves.toMatchObject({ status: 'rejected' });
  });
});

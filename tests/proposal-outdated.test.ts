import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { matchesProposalFilter, visibleProposalCounts } from '@/components/proposals-view';
import { createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import {
  approveProposal,
  countPendingProposalsForSpace,
  createProposal,
  listProposals,
  listProposalsForApiKey,
  rejectProposal,
} from '@/lib/proposals/service';
import { createSpace } from '@/lib/spaces/service';

const owner = createUserPrincipal({ id: 'out-owner', email: 'out-owner@example.com', name: 'out-owner', role: 'owner' });

const key = (id: string, spaceIds: string[], pathPrefixes = ['']) =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId: owner.userId,
    userRole: 'owner',
    scopes: ['read', 'write'],
    pathPrefixes,
    spaceIds,
    writeMode: 'propose',
  });
const proposer = key('out-propose', [DEFAULT_SPACE_ID]);

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  await db
    .insert(schema.user)
    .values({ id: owner.userId, name: owner.name, email: owner.email, emailVerified: true, role: owner.role });
  await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' });
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

const body = (text: string) => `---\ntitle: Page\n---\n\n${text}\n`;

async function page(path: string, space = 'main') {
  return docs.createDoc(owner, { space, path, title: 'Page', content: 'original\n' });
}

async function propose(target: { docId: string; path: string; version: number }, spaceSlug = 'main', author = proposer) {
  return createProposal(author, {
    spaceSlug,
    documentId: target.docId,
    path: target.path,
    title: 'Page',
    action: 'replace',
    baseVersion: target.version,
    proposedContent: body('proposed'),
  });
}

const proposeCreate = (path: string) =>
  createProposal(proposer, {
    spaceSlug: 'main',
    documentId: null,
    path,
    title: 'Page',
    action: 'create',
    baseVersion: null,
    proposedContent: body('new page'),
  });

const outdatedById = async () =>
  Object.fromEntries(
    (await listProposals(owner, { spaceSlug: 'main' })).proposals.map((item) => [item.id, item.outdated]),
  );

describe('outdated proposal marks', () => {
  it('marks pending proposals whose page changed, was deleted, or whose path got taken', async () => {
    const fresh = await page('fresh.mdx');
    const changed = await page('changed.mdx');
    const removed = await page('removed.mdx');
    const freshProposal = await propose(fresh);
    const changedProposal = await propose(changed);
    const removedProposal = await propose(removed);
    const createProposalRow = await proposeCreate('later.mdx');
    const openCreate = await proposeCreate('still-free.mdx');

    const edited = await docs.replaceDoc(owner, {
      space: 'main',
      path: changed.path,
      content: body('edited by a person'),
      expectedVersion: changed.version,
    });
    await docs.deleteDoc(owner, { space: 'main', path: removed.path, expectedVersion: removed.version });
    await page('later.mdx');

    const marks = await outdatedById();
    expect(marks[freshProposal.id]).toBeNull();
    expect(marks[openCreate.id]).toBeNull();
    expect(marks[changedProposal.id]).toEqual({ reason: 'page_changed', currentVersion: edited.version });
    expect(marks[removedProposal.id]).toEqual({ reason: 'page_deleted', currentVersion: null });
    expect(marks[createProposalRow.id]).toEqual({ reason: 'path_taken', currentVersion: null });

    const listed = await listProposals(owner, { spaceSlug: 'main' });
    expect(listed.counts.pending).toBe(5);
    expect(listed.counts.outdated).toBe(3);
    expect((await listProposals(owner, { spaceSlug: 'main', status: 'approved' })).counts.outdated).toBe(3);
    expect(listed.proposals.find((item) => item.id === changedProposal.id)?.status).toBe('pending');

    for (const id of [changedProposal.id, removedProposal.id, createProposalRow.id]) {
      expect((await approveProposal(owner, id)).conflict).toBe(true);
    }
    const after = await outdatedById();
    for (const id of [changedProposal.id, removedProposal.id, createProposalRow.id]) expect(after[id]).toBeNull();
    expect((await approveProposal(owner, freshProposal.id)).conflict).toBe(false);
  });

  it('files outdated pending proposals under 已过期 in the list', async () => {
    const fresh = await propose(await page('keep.mdx'));
    const target = await page('moved-on.mdx');
    const moved = await propose(target);
    await docs.replaceDoc(owner, { space: 'main', path: target.path, content: body('edited'), expectedVersion: target.version });

    const listed = await listProposals(owner, { spaceSlug: 'main' });
    expect(visibleProposalCounts(listed.counts)).toMatchObject({ all: 2, pending: 1, stale: 1 });
    const ids = (filter: 'pending' | 'stale') =>
      listed.proposals.filter((item) => matchesProposalFilter(item, filter)).map((item) => item.id);
    expect(ids('pending')).toEqual([fresh.id]);
    expect(ids('stale')).toEqual([moved.id]);
    expect(await countPendingProposalsForSpace(owner, DEFAULT_SPACE_ID)).toBe(1);
    expect(visibleProposalCounts({ all: 1, pending: 1, stale: 0, approved: 0, rejected: 0 })).toMatchObject({ pending: 1, stale: 0 });
  });

  it('only marks pending proposals', async () => {
    const target = await page('rejected.mdx');
    const proposal = await propose(target);
    await rejectProposal(owner, proposal.id);
    await docs.replaceDoc(owner, { space: 'main', path: target.path, content: body('edited'), expectedVersion: target.version });
    expect((await outdatedById())[proposal.id]).toBeNull();
  });

  it('gives API keys the same marks within their spaces and paths only', async () => {
    const team = await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    const mainPage = await page('guide/a.mdx');
    const teamPage = await page('plan.mdx', 'team');
    const mainProposal = await propose(mainPage);
    const teamProposal = await propose(teamPage, 'team', key('out-team-propose', [team.id]));
    await docs.replaceDoc(owner, { space: 'main', path: mainPage.path, content: body('edited'), expectedVersion: mainPage.version });
    await docs.replaceDoc(owner, { space: 'team', path: teamPage.path, content: body('edited'), expectedVersion: teamPage.version });

    const mainKey = await listProposalsForApiKey(key('out-main-reader', [DEFAULT_SPACE_ID]));
    expect(mainKey.proposals.map((item) => item.id)).toEqual([mainProposal.id]);
    expect(mainKey.proposals[0].outdated).toMatchObject({ reason: 'page_changed' });

    const narrow = await listProposalsForApiKey(key('out-narrow', [DEFAULT_SPACE_ID], ['other']));
    expect(narrow.proposals).toEqual([]);

    const teamKey = await listProposalsForApiKey(key('out-team-reader', [team.id]));
    expect(teamKey.proposals.map((item) => item.id)).toEqual([teamProposal.id]);
    expect(teamKey.proposals[0].outdated).toMatchObject({ reason: 'page_changed' });
    await expect(listProposalsForApiKey(key('out-team-reader', [team.id]), { spaceSlug: 'main' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

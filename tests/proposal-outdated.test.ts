import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  getProposalDiffProposed,
  isProposalVersionMismatch,
  matchesProposalFilter,
  visibleProposalCounts,
} from '@/components/proposals-view';
import { createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { rebaseSectionEdit } from '@/lib/docs/sections';
import * as docs from '@/lib/docs/service';
import {
  approveProposal,
  countPendingProposalsForSpace,
  createProposal,
  getProposal,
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

describe('section proposals on a page that moved on', () => {
  const sections = (a: string, b: string, extra = '') =>
    `---\ntitle: Sections\n---\n\n## Alpha\n\n${a}\n\n## Beta\n\n${b}\n${extra}`;

  async function sectionPage(path = 'sections.mdx') {
    return docs.createDoc(owner, { space: 'main', path, content: sections('alpha one', 'beta one') });
  }

  const proposeSection = async (path: string, heading: string, content: string, expectedVersion: number) => {
    const result = await docs.patchSection(proposer, { space: 'main', path, heading, content, expectedVersion });
    return result.proposalId!;
  };

  const live = async (path = 'sections.mdx') => docs.readDoc(owner, path, 'main');

  it('merges edits to different sections one after another, whichever goes first', async () => {
    const target = await sectionPage();
    const alpha = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    const beta = await proposeSection(target.path, 'Beta', 'beta two', target.version);
    expect((await outdatedById())[beta]).toBeNull();

    const first = await approveProposal(owner, beta);
    expect(first.conflict).toBe(false);

    expect((await outdatedById())[alpha]).toBeNull();
    expect(await countPendingProposalsForSpace(owner, DEFAULT_SPACE_ID)).toBe(1);
    const detail = await getProposal(owner, alpha);
    expect(detail.currentVersion).toBe(target.version + 1);
    expect(detail.rebasedContent).toBe(sections('alpha two', 'beta two'));
    expect(isProposalVersionMismatch(detail)).toBe(false);
    expect(getProposalDiffProposed(detail)).toBe(detail.rebasedContent);

    const second = await approveProposal(owner, alpha);
    expect(second.conflict).toBe(false);
    if (!second.conflict) expect(second.document.version).toBe(target.version + 2);
    const page = await live();
    expect(page.version).toBe(target.version + 2);
    expect(page.content).toBe(sections('alpha two', 'beta two'));
  });

  it('keeps changes made by people elsewhere on the page, frontmatter included', async () => {
    const target = await sectionPage();
    const alpha = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    const edited = sections('alpha one', 'beta by a person', '\n## Gamma\n\nadded later\n').replace(
      'title: Sections',
      'title: Renamed',
    );
    await docs.replaceDoc(owner, { space: 'main', path: target.path, content: edited, expectedVersion: target.version });

    expect((await outdatedById())[alpha]).toBeNull();
    expect((await approveProposal(owner, alpha)).conflict).toBe(false);
    expect((await live()).content).toBe(edited.replace('alpha one', 'alpha two'));
  });

  it('marks a second edit of the same section stale, in the list and on approval', async () => {
    const target = await sectionPage();
    const first = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    const second = await proposeSection(target.path, 'Alpha', 'alpha three', target.version);
    expect((await approveProposal(owner, first)).conflict).toBe(false);

    expect((await outdatedById())[second]).toEqual({ reason: 'page_changed', currentVersion: target.version + 1 });
    expect((await getProposal(owner, second)).rebasedContent).toBeUndefined();
    const outcome = await approveProposal(owner, second);
    expect(outcome.conflict).toBe(true);
    expect(outcome.proposal.status).toBe('stale');
    expect((await live()).content).toBe(sections('alpha two', 'beta one'));
  });

  it('marks a section edit stale when a parent section or a subsection changed', async () => {
    const nested = '---\ntitle: Nested\n---\n\n## Parent\n\nintro\n\n### Child\n\nchild one\n\n## Other\n\nother\n';
    const target = await docs.createDoc(owner, { space: 'main', path: 'nested.mdx', content: nested });
    const parent = await proposeSection(target.path, 'Parent', 'new intro\n\n### Child\n\nchild one', target.version);
    const child = await proposeSection(target.path, 'Child', 'child two', target.version);
    expect((await approveProposal(owner, child)).conflict).toBe(false);

    expect((await outdatedById())[parent]).toMatchObject({ reason: 'page_changed' });
    expect((await approveProposal(owner, parent)).conflict).toBe(true);
    expect((await live('nested.mdx')).content).toContain('child two');
  });

  it('marks it stale when the heading is gone or now appears twice', async () => {
    const target = await sectionPage();
    const gone = await proposeSection(target.path, 'Beta', 'beta two', target.version);
    const twice = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    const edited = `${sections('alpha one', 'beta one').replace('## Beta', '## Renamed')}\n## Alpha\n\nanother alpha\n`;
    await docs.replaceDoc(owner, { space: 'main', path: target.path, content: edited, expectedVersion: target.version });

    const marks = await outdatedById();
    expect(marks[gone]).toMatchObject({ reason: 'page_changed' });
    expect(marks[twice]).toMatchObject({ reason: 'page_changed' });
    expect((await approveProposal(owner, gone)).conflict).toBe(true);
    expect((await approveProposal(owner, twice)).conflict).toBe(true);
    expect((await live()).content).toBe(edited);
  });

  it('marks it stale when the base version content is missing', async () => {
    const target = await sectionPage();
    const alpha = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    await docs.patchSection(owner, { space: 'main', path: target.path, heading: 'Beta', content: 'beta two', expectedVersion: target.version });
    await db
      .delete(schema.revisions)
      .where(and(eq(schema.revisions.documentId, target.docId), eq(schema.revisions.version, target.version)));

    expect((await outdatedById())[alpha]).toMatchObject({ reason: 'page_changed' });
    expect((await approveProposal(owner, alpha)).conflict).toBe(true);
    expect((await live()).content).toBe(sections('alpha one', 'beta two'));
  });

  it('gives API keys the same marks', async () => {
    const target = await sectionPage();
    const alpha = await proposeSection(target.path, 'Alpha', 'alpha two', target.version);
    const same = await proposeSection(target.path, 'Beta', 'beta three', target.version);
    await docs.patchSection(owner, { space: 'main', path: target.path, heading: 'Beta', content: 'beta two', expectedVersion: target.version });

    const listed = await listProposalsForApiKey(key('out-section-reader', [DEFAULT_SPACE_ID]));
    const marks = Object.fromEntries(listed.proposals.map((item) => [item.id, item.outdated]));
    expect(marks[alpha]).toBeNull();
    expect(marks[same]).toMatchObject({ reason: 'page_changed' });
    expect(listed.counts.outdated).toBe(1);
  });
});

describe('rebaseSectionEdit', () => {
  const base = '---\ntitle: Top\n---\n\n# Top\n\nintro\n\n## A\n\na\n\n## B\n\nb\n';
  const proposed = base.replace('## B\n\nb\n', '## B\n\nb2\n');

  it('puts the section into the newer page and keeps the gap before the next heading', () => {
    const live = '---\ntitle: Top\n---\n\n# Top\n\nintro changed\n\n## A\n\na\n\n## B\n\nb\n\n## C\n\nc\n';
    expect(rebaseSectionEdit({ base, proposed, live, heading: 'B', format: 'md' })).toBe(
      '---\ntitle: Top\n---\n\n# Top\n\nintro changed\n\n## A\n\na\n\n## B\n\nb2\n\n## C\n\nc\n',
    );
  });

  it('refuses proposals that changed anything outside the section', () => {
    const live = '---\ntitle: Top\n---\n\n# Top\n\nintro\n\n## A\n\nchanged\n\n## B\n\nb\n';
    const wider = proposed.replace('intro', 'intro edited');
    expect(rebaseSectionEdit({ base, proposed: wider, live, heading: 'B', format: 'md' })).toBeNull();
  });

  it('refuses a result whose section would swallow the headings after it', () => {
    const live = '---\ntitle: Top\n---\n\n# Top\n\nintro changed\n\n## A\n\na\n\n## B\n\nb\n\n## C\n\nc\n';
    const swallowing = proposed.replace('b2', 'b2\n\n```');
    expect(rebaseSectionEdit({ base, proposed: swallowing, live, heading: 'B', format: 'md' })).toBeNull();
  });
});
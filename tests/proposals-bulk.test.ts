import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { ApiError } from '@/lib/client/api';
import type { ProposalSummary } from '@/lib/client/proposals';
import { orderForBulkApproval, runBulkApproval, supersededProposalIds } from '@/lib/client/proposals-bulk';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { createDoc, patchSection, readDoc } from '@/lib/docs/service';
import { approveProposal, createProposal, listProposals } from '@/lib/proposals/service';

vi.mock('server-only', () => ({}));

const proposal = (id: string, minute: number, over: Partial<ProposalSummary> = {}): ProposalSummary => ({
  id,
  spaceId: 'space_main',
  spaceSlug: 'main',
  documentId: `doc_${id}`,
  path: `${id}.mdx`,
  title: id,
  targetHeading: null,
  action: 'replace',
  baseVersion: 1,
  summary: '',
  status: 'pending',
  authorKeyId: null,
  authorName: 'bot',
  reviewerId: null,
  reviewerName: null,
  reviewNote: null,
  mergedVersion: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  reviewedAt: null,
  ...over,
});

describe('bulk approval order', () => {
  it('keeps only pending proposals, newest first', () => {
    const items = [
      proposal('old', 1),
      proposal('stale', 4, { status: 'stale' }),
      proposal('rejected', 5, { status: 'rejected' }),
      proposal('approved', 6, { status: 'approved' }),
      proposal('new', 3),
    ];
    expect(orderForBulkApproval(items).map((item) => item.id)).toEqual(['new', 'old']);
  });

  it('marks older proposals for the same page, including creates that differ only by extension', () => {
    const create = { action: 'create' as const, documentId: null, baseVersion: null };
    const items = [
      proposal('edit-old', 1, { documentId: 'doc_a' }),
      proposal('edit-new', 2, { documentId: 'doc_a' }),
      proposal('create-old', 3, { ...create, path: 'Guide.md' }),
      proposal('create-new', 4, { ...create, path: 'guide.mdx' }),
      proposal('other', 5),
    ];
    expect([...supersededProposalIds(items)].sort()).toEqual(['create-old', 'edit-old']);
  });

  it('expects section edits of one page to collide only on the same heading or with whole-page edits', () => {
    const patch = (heading: string) => ({ action: 'patch_section' as const, documentId: 'doc_a', targetHeading: heading });
    const items = [
      proposal('alpha-old', 1, patch('Alpha')),
      proposal('beta', 2, patch('Beta')),
      proposal('alpha-new', 3, patch('Alpha')),
      proposal('replace-old', 0, { documentId: 'doc_a' }),
    ];
    expect([...supersededProposalIds(items)].sort()).toEqual(['alpha-old', 'replace-old']);
  });});

describe('bulk approval summary', () => {
  it('leaves older proposals pending when the newer one for that page fails', async () => {
    const calls: string[] = [];
    const result = await runBulkApproval(
      [proposal('older', 1, { documentId: 'doc_a' }), proposal('newer', 3, { documentId: 'doc_a' }), proposal('other', 2)],
      async (id) => {
        calls.push(id);
        if (id === 'newer') throw new ApiError(500, {});
        return { conflict: false };
      },
    );

    expect(calls).toEqual(['newer', 'other']);
    expect(result.approved.map((item) => item.id)).toEqual(['other']);
    expect(result.failed.map((item) => [item.proposal.id, item.reason])).toEqual([
      ['newer', '服务器处理失败，请稍后重试。'],
      ['older', expect.stringContaining('仍是待审')],
    ]);
  });

  it('runs one at a time, continues after failures and counts every outcome', async () => {
    const calls: string[] = [];
    const progress: number[] = [];
    let inFlight = 0;
    const result = await runBulkApproval(
      [proposal('ok', 5), proposal('stale', 4), proposal('handled', 3), proposal('offline', 2), proposal('last', 1)],
      async (id) => {
        expect(++inFlight).toBe(1);
        calls.push(id);
        await Promise.resolve();
        inFlight--;
        if (id === 'handled') throw new ApiError(409, { error: 'version_conflict' });
        if (id === 'offline') throw new TypeError('Failed to fetch');
        return { conflict: id === 'stale' };
      },
      (done) => progress.push(done),
    );

    expect(calls).toEqual(['ok', 'stale', 'handled', 'offline', 'last']);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
    expect(result.approved.map((item) => item.id)).toEqual(['ok', 'last']);
    expect(result.stale.map((item) => item.id)).toEqual(['stale']);
    expect(result.failed.map((item) => [item.proposal.id, item.reason])).toEqual([
      ['handled', expect.stringContaining('已被别人处理')],
      ['offline', expect.stringContaining('结果不确定')],
    ]);
  });
});

describe('bulk approval of section edits', () => {
  it('still runs older edits of other sections when a newer one for the page fails', async () => {
    const patch = (heading: string) => ({ action: 'patch_section' as const, documentId: 'doc_a', targetHeading: heading });
    const calls: string[] = [];
    const result = await runBulkApproval(
      [proposal('alpha-old', 1, patch('Alpha')), proposal('beta', 2, patch('Beta')), proposal('alpha-new', 3, patch('Alpha'))],
      async (id) => {
        calls.push(id);
        if (id === 'alpha-new') throw new ApiError(500, {});
        return { conflict: false };
      },
    );
    expect(calls).toEqual(['alpha-new', 'beta']);
    expect(result.approved.map((item) => item.id)).toEqual(['beta']);
    expect(result.failed.map((item) => item.proposal.id)).toEqual(['alpha-new', 'alpha-old']);
  });
});
describe('bulk approval against the single-proposal service', () => {
  const owner = createUserPrincipal({ id: 'bulk-owner', email: 'bulk@example.com', name: 'Owner', role: 'owner' });
  const bot = createApiKeyPrincipal({
    keyId: 'key_bulk',
    keyName: 'Bulk Bot',
    userId: owner.userId,
    userRole: 'owner',
    scopes: ['read', 'write'],
    pathPrefixes: ['*'],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode: 'propose',
  });
  const source = (body: string) => `---\ntitle: Bulk\n---\n\n${body}\n`;
  const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

  beforeAll(async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await db
      .insert(schema.user)
      .values({ id: owner.userId, name: owner.name, email: owner.email, emailVerified: true, role: 'owner' });
  });

  afterAll(async () => {
    if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
    await closeDb();
  });

  it('merges the latest proposal per page and leaves the older one stale without overwriting', async () => {
    const page = await createDoc(owner, { space: 'main', path: 'bulk.mdx', content: source('original') });
    const propose = async (body: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return createProposal(bot, {
        spaceSlug: 'main',
        documentId: page.docId,
        path: page.path,
        title: 'Bulk',
        action: 'replace',
        baseVersion: page.version,
        proposedContent: source(body),
      });
    };
    const older = await propose('older');
    const newer = await propose('newer');
    const { proposals } = await listProposals(owner, { spaceSlug: 'main', status: 'pending' });

    const result = await runBulkApproval(proposals, (id) => approveProposal(owner, id));

    expect(result.approved.map((item) => item.id)).toEqual([newer.id]);
    expect(result.stale.map((item) => item.id)).toEqual([older.id]);
    expect(result.failed).toEqual([]);
    const live = await readDoc(owner, 'bulk.mdx', 'main');
    expect(live.version).toBe(page.version + 1);
    expect(live.content).toContain('newer');
  });

  it('merges edits to different sections of one page and leaves a second edit of the same section stale', async () => {
    const sections = (alpha: string, beta: string) => source(`## Alpha\n\n${alpha}\n\n## Beta\n\n${beta}`);
    const page = await createDoc(owner, { space: 'main', path: 'bulk-sections.mdx', content: sections('a1', 'b1') });
    const propose = async (heading: string, content: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result = await patchSection(bot, { space: 'main', path: page.path, heading, content, expectedVersion: page.version });
      return result.proposalId!;
    };
    const alphaOld = await propose('Alpha', 'a-old');
    const beta = await propose('Beta', 'b2');
    const alphaNew = await propose('Alpha', 'a2');
    const { proposals } = await listProposals(owner, { spaceSlug: 'main', status: 'pending' });
    const mine = proposals.filter((item) => item.documentId === page.docId);
    expect(mine.every((item) => item.outdated === null)).toBe(true);

    const result = await runBulkApproval(mine, (id) => approveProposal(owner, id));

    expect(result.approved.map((item) => item.id)).toEqual([alphaNew, beta]);
    expect(result.stale.map((item) => item.id)).toEqual([alphaOld]);
    expect(result.failed).toEqual([]);
    const live = await readDoc(owner, page.path, 'main');
    expect(live.version).toBe(page.version + 2);
    expect(live.content).toBe(sections('a2', 'b2'));
  });});

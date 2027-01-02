import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { canManageSpace, type Principal, type UserPrincipal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { AppDbOrTx } from '../db/types';
import { spaceDocUrl } from '../docs/paths';
import { DocsError } from '../errors';
import { findParticipantSpace, loadSpacePages, pageAllows, requireHuman } from './access';
import { bundleAllows, loadBundles } from './reviews';
import { cleanIds } from './store';
import type { Inbox, NotificationItem } from './types';

type NotificationRow = typeof schema.notifications.$inferSelect;

const PROPOSAL_TEXT = {
  pending: '有一条新提案等待审批',
  approved: '的提案已批准并合并',
  rejected: '的提案已被驳回',
  stale: '的提案已过期，需要基于最新版本重新提交',
} as const;

/**
 * Text, link and visibility of one space's notifications, computed from the live sources.
 * A source the user can no longer see simply drops out, which is how access loss revokes.
 */
async function describeSpace(
  db: AppDbOrTx,
  principal: UserPrincipal,
  spaceId: string,
  rows: readonly NotificationRow[],
): Promise<NotificationItem[]> {
  const found = await findParticipantSpace(db, principal, { id: spaceId });
  if (!found) return [];
  const { space, memberRole } = found;
  const pages = await loadSpacePages(db, space);
  const idsOf = (...types: NotificationRow['type'][]) =>
    rows.filter((row) => types.includes(row.type)).map((row) => row.sourceId);

  const commentIds = idsOf('mention');
  const comments = commentIds.length
    ? await db
        .select({
          id: schema.comments.id,
          threadId: schema.comments.threadId,
          documentId: schema.commentThreads.documentId,
        })
        .from(schema.comments)
        .innerJoin(schema.commentThreads, eq(schema.comments.threadId, schema.commentThreads.id))
        .where(and(inArray(schema.comments.id, commentIds), isNull(schema.comments.deletedAt)))
    : [];
  const bundleIds = idsOf('review_request', 'review_decision');
  const bundles = bundleIds.length
    ? await loadBundles(
        db,
        await db.select().from(schema.reviewBundles).where(inArray(schema.reviewBundles.id, bundleIds)),
      )
    : [];
  const assigned = new Set(
    bundleIds.length
      ? (
          await db
            .select({ bundleId: schema.reviewReviewers.bundleId })
            .from(schema.reviewReviewers)
            .where(eq(schema.reviewReviewers.userId, principal.userId))
        ).map((row) => row.bundleId)
      : [],
  );
  const proposalIds = idsOf('proposal');
  const proposals = proposalIds.length
    ? await db
        .select({
          id: schema.proposals.id,
          documentId: schema.proposals.documentId,
          path: schema.proposals.path,
          title: schema.proposals.title,
          status: schema.proposals.status,
        })
        .from(schema.proposals)
        .where(inArray(schema.proposals.id, proposalIds))
    : [];
  const webhookIds = idsOf('webhook_failure');
  const webhooks =
    webhookIds.length && canManageSpace(principal, memberRole)
      ? await db
          .select({ id: schema.webhooks.id, name: schema.webhooks.name })
          .from(schema.webhooks)
          .where(and(eq(schema.webhooks.spaceId, space.id), inArray(schema.webhooks.id, webhookIds)))
      : [];
  const keyIds = idsOf('api_key_expiry');
  const keys = keyIds.length
    ? await db
        .select({ id: schema.apiKeys.id, name: schema.apiKeys.name, expiresAt: schema.apiKeys.expiresAt })
        .from(schema.apiKeys)
        .where(
          and(
            inArray(schema.apiKeys.id, keyIds),
            eq(schema.apiKeys.userId, principal.userId),
            isNull(schema.apiKeys.revokedAt),
          ),
        )
    : [];
  const directWriteIds = idsOf('direct_write_request');
  const directWrites = directWriteIds.length
    ? await db
        .select({
          id: schema.directWriteAllowlist.id,
          status: schema.directWriteAllowlist.status,
          createdAt: schema.directWriteAllowlist.createdAt,
          targetType: schema.directWriteAllowlist.targetType,
          folder: schema.directWriteAllowlist.folder,
          documentId: schema.directWriteAllowlist.documentId,
        })
        .from(schema.directWriteAllowlist)
        .where(
          and(
            inArray(schema.directWriteAllowlist.id, directWriteIds),
            eq(schema.directWriteAllowlist.ownerUserId, principal.userId),
            eq(schema.directWriteAllowlist.spaceId, space.id),
          ),
        )
    : [];

  const describe = (row: NotificationRow): { text: string; url: string } | null => {
    if (row.type === 'direct_write_request') {
      // A to-do until someone decides it or it lapses after a day.
      const entry = directWrites.find((item) => item.id === row.sourceId);
      if (!entry || entry.status !== 'pending' || Date.now() - entry.createdAt.getTime() >= 86_400_000) return null;
      const page = entry.documentId ? pages.live.get(entry.documentId) : undefined;
      const target =
        entry.targetType === 'folder' ? `目录 ${space.slug}/${entry.folder}` : page ? `页面《${page.title}》` : null;
      if (!target) return null;
      return {
        text: `${row.actorName} 申请在${target}直接写入，等待你批准`,
        url: `/keys?directWrite=${encodeURIComponent(entry.id)}#direct-write`,
      };
    }
    if (row.type === 'api_key_expiry') {
      // A rotation moves the expiry, so a notice about the old date quietly goes away.
      const key = keys.find((entry) => entry.id === row.sourceId);
      if (!key?.expiresAt || key.expiresAt.toISOString() !== row.metadata.expiresAt) return null;
      const days = Math.ceil((key.expiresAt.getTime() - Date.now()) / 86_400_000);
      return {
        text:
          days <= 0
            ? `API Key「${key.name}」已过期，REST 和 MCP 已拒绝它。请轮换后换上新密钥`
            : `API Key「${key.name}」将在 ${days} 天内过期，过期后 REST 和 MCP 会拒绝它。请及时轮换`,
        url: '/keys',
      };
    }
    if (row.type === 'mention') {
      const comment = comments.find((entry) => entry.id === row.sourceId);
      const page = comment && pages.live.get(comment.documentId);
      if (!page || !pageAllows(pages, principal, memberRole, page.id)) return null;
      return {
        text: `${row.actorName} 在《${page.title}》的评论里提到了你`,
        url: `${spaceDocUrl(page.path, space.slug)}?thread=${comment.threadId}`,
      };
    }
    if (row.type === 'review_request' || row.type === 'review_decision') {
      const loaded = bundles.find((entry) => entry.bundle.id === row.sourceId);
      if (!loaded || !bundleAllows(pages, principal, memberRole, loaded)) return null;
      const url = `/reviews?id=${row.sourceId}`;
      if (row.type === 'review_request') {
        return assigned.has(row.sourceId)
          ? { text: `${row.actorName} 请你审阅「${loaded.bundle.title}」`, url }
          : null;
      }
      const verdict = row.metadata.decision === 'approved' ? '通过了' : '要求修改';
      return { text: `${row.actorName} ${verdict}「${loaded.bundle.title}」`, url };
    }
    if (row.type === 'proposal') {
      const proposal = proposals.find((entry) => entry.id === row.sourceId);
      if (!proposal) return null;
      if (proposal.documentId && !pageAllows(pages, principal, memberRole, proposal.documentId)) return null;
      const status = row.metadata.status as keyof typeof PROPOSAL_TEXT;
      // "Waiting for approval" is a to-do: it goes once anyone has settled the proposal.
      if (status === 'pending' && proposal.status !== 'pending') return null;
      const name = `《${proposal.title || proposal.path}》`;
      return {
        text:
          status === 'pending'
            ? `${row.actorName} 对${name}提交了提案，等待审批`
            : `${name}${PROPOSAL_TEXT[status] ?? '的提案有变化'}`,
        url: `/proposals?space=${encodeURIComponent(space.slug)}`,
      };
    }
    const webhook = webhooks.find((entry) => entry.id === row.sourceId);
    if (!webhook) return null;
    return {
      text: row.metadata.final
        ? `Webhook「${webhook.name}」多次重试后仍然失败，已停止投递`
        : `Webhook「${webhook.name}」投递失败，系统会自动重试`,
      url: `/spaces/${encodeURIComponent(space.slug)}`,
    };
  };

  return rows.flatMap((row) => {
    const described = describe(row);
    return described
      ? [
          {
            id: row.id,
            type: row.type,
            spaceSlug: space.slug,
            ...described,
            createdAt: row.createdAt.toISOString(),
            read: row.readAt !== null,
          },
        ]
      : [];
  });
}

export async function listInbox(principal: Principal): Promise<Inbox> {
  requireHuman(principal);
  const db = await ensureDbReady();
  const rows = await db
    .select()
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, principal.userId),
        isNull(schema.notifications.revokedAt),
        isNull(schema.notifications.dismissedAt),
      ),
    )
    .orderBy(desc(schema.notifications.createdAt), desc(schema.notifications.id))
    .limit(200);
  const bySpace = Map.groupBy(rows, (row) => row.spaceId);
  const items: NotificationItem[] = [];
  for (const [spaceId, spaceRows] of bySpace) {
    items.push(...(await describeSpace(db, principal, spaceId, spaceRows)));
  }
  items.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return { items, unread: items.filter((item) => !item.read).length };
}

/** Every update is limited to the caller's own rows, so foreign IDs change nothing. */
export async function updateInbox(principal: Principal, input: { action?: unknown; ids?: unknown }): Promise<Inbox> {
  requireHuman(principal);
  const { action } = input;
  if (action !== 'read' && action !== 'unread' && action !== 'dismiss' && action !== 'read_all') {
    throw new DocsError('bad_request', 'Invalid "action"');
  }
  const ids = cleanIds(input.ids, 'ids', 200);
  if (action === 'read_all' || ids.length > 0) {
    const db = await ensureDbReady();
    const now = new Date();
    await db
      .update(schema.notifications)
      .set(action === 'dismiss' ? { dismissedAt: now } : { readAt: action === 'unread' ? null : now })
      .where(
        and(
          eq(schema.notifications.userId, principal.userId),
          action === 'read_all' ? isNull(schema.notifications.readAt) : inArray(schema.notifications.id, ids),
        ),
      );
  }
  return listInbox(principal);
}

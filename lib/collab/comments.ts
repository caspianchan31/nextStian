import { and, asc, eq, inArray } from 'drizzle-orm';
import { canWriteSpaceWithRole, type Principal, type SpaceRole } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { loadSpacePeople, notFound, openPage, pageAllows, peopleWhoCanRead, requireHuman, type SpacePages } from './access';
import {
  cleanIds,
  cleanRequestId,
  cleanText,
  newId,
  notify,
  pgErrorCode,
  recordReviewEvent,
  revokeNotifications,
} from './store';
import { COMMENT_MAX_LENGTH, MENTION_MAX, type CommentThread, type PageComments } from './types';

/** Keys need the write scope; propose-only keys may read but not post. */
function canComment(principal: Principal, space: SpaceRow, memberRole: SpaceRole | null): boolean {
  if (principal.kind === 'user') return true;
  if (principal.kind !== 'api_key' || principal.writeMode === 'propose') return false;
  return canWriteSpaceWithRole(principal, space, 'write', memberRole);
}

function canDeleteComment(
  principal: Principal,
  pages: SpacePages,
  memberRole: SpaceRole | null,
  documentId: string,
  authorId: string,
): boolean {
  if (principal.actor.id === authorId) return canComment(principal, pages.space, memberRole);
  return principal.kind === 'user' && pageAllows(pages, principal, memberRole, documentId, 'manage');
}

export async function listPageComments(principal: Principal, documentId: string): Promise<PageComments> {
  const db = await ensureDbReady();
  const { space, memberRole, pages, page } = await openPage(db, principal, documentId);
  const people = await loadSpacePeople(db, space.id);
  const names = new Map(people.map((person) => [person.principal.userId, person.principal.name]));
  const threads = await db
    .select()
    .from(schema.commentThreads)
    .where(and(eq(schema.commentThreads.spaceId, space.id), eq(schema.commentThreads.documentId, page.id)))
    .orderBy(asc(schema.commentThreads.createdAt), asc(schema.commentThreads.id));
  const comments = threads.length
    ? await db
        .select()
        .from(schema.comments)
        .where(inArray(schema.comments.threadId, threads.map((thread) => thread.id)))
        .orderBy(asc(schema.comments.createdAt), asc(schema.comments.id))
    : [];
  const canEdit = principal.kind === 'user' && pageAllows(pages, principal, memberRole, page.id, 'edit');

  return {
    documentId: page.id,
    pageVersion: page.version,
    canComment: canComment(principal, space, memberRole),
    canRequestReview: canEdit,
    // Keys never receive the member list, as in the permission dialog.
    people:
      principal.kind === 'user'
        ? peopleWhoCanRead(pages, people, [page.id]).map((person) => ({
            id: person.principal.userId,
            name: person.principal.name,
          }))
        : [],
    threads: threads.map((thread): CommentThread => ({
      id: thread.id,
      status: thread.status,
      pageVersion: thread.pageVersion,
      resolvedByName: thread.resolvedByName,
      resolvedAt: thread.resolvedAt?.toISOString() ?? null,
      createdAt: thread.createdAt.toISOString(),
      canResolve: principal.kind === 'user' && (canEdit || thread.createdBy === principal.userId),
      comments: comments
        .filter((comment) => comment.threadId === thread.id)
        .map((comment) => ({
          id: comment.id,
          authorId: comment.authorId,
          authorName: comment.authorName,
          body: comment.body,
          mentions: comment.mentions.map((id) => ({ id, name: names.get(id) ?? '已停用成员' })),
          createdAt: comment.createdAt.toISOString(),
          deleted: comment.deletedAt !== null,
          canDelete:
            comment.deletedAt === null &&
            canDeleteComment(principal, pages, memberRole, page.id, comment.authorId),
        })),
    })),
  };
}

export async function createComment(
  principal: Principal,
  input: { documentId?: unknown; threadId?: unknown; body?: unknown; mentions?: unknown; requestId?: unknown },
): Promise<{ threadId: string; commentId: string }> {
  const documentId = cleanText(input.documentId, 'documentId', 128);
  const threadId = input.threadId === undefined ? undefined : cleanText(input.threadId, 'threadId', 128);
  const body = cleanText(input.body, 'body', COMMENT_MAX_LENGTH);
  const mentions = cleanIds(input.mentions, 'mentions', MENTION_MAX);
  const requestId = cleanRequestId(input.requestId);

  const db = await ensureDbReady();
  const { space, memberRole, pages, page } = await openPage(db, principal, documentId);
  if (!canComment(principal, space, memberRole)) {
    throw new DocsError('forbidden', 'This principal cannot comment in this space');
  }
  const authorId = principal.actor.id!;
  const findSubmitted = async () => {
    const [existing] = await db
      .select({
        commentId: schema.comments.id,
        threadId: schema.comments.threadId,
        documentId: schema.commentThreads.documentId,
      })
      .from(schema.comments)
      .innerJoin(schema.commentThreads, eq(schema.comments.threadId, schema.commentThreads.id))
      .where(and(eq(schema.comments.authorId, authorId), eq(schema.comments.requestId, requestId)))
      .limit(1);
    if (!existing) return null;
    if (existing.documentId !== page.id) throw new DocsError('bad_request', '"requestId" was already used');
    return { threadId: existing.threadId, commentId: existing.commentId };
  };
  const submitted = await findSubmitted();
  if (submitted) return submitted;

  if (mentions.length > 0) {
    const readers = new Set(
      peopleWhoCanRead(pages, await loadSpacePeople(db, space.id), [page.id]).map((person) => person.principal.userId),
    );
    if (mentions.some((id) => !readers.has(id))) {
      throw new DocsError('bad_request', 'A mentioned member cannot read this page');
    }
  }

  const commentId = newId('cmt');
  const target = threadId ?? newId('thr');
  try {
    await db.transaction(async (tx) => {
      if (threadId) {
        const [thread] = await tx
          .update(schema.commentThreads)
          .set({ updatedAt: new Date() })
          .where(
            and(
              eq(schema.commentThreads.id, threadId),
              eq(schema.commentThreads.spaceId, space.id),
              eq(schema.commentThreads.documentId, page.id),
            ),
          )
          .returning({ id: schema.commentThreads.id });
        if (!thread) throw notFound();
      } else {
        await tx.insert(schema.commentThreads).values({
          id: target,
          spaceId: space.id,
          documentId: page.id,
          pageVersion: page.version,
          createdBy: authorId,
        });
      }
      await tx.insert(schema.comments).values({
        id: commentId,
        threadId: target,
        spaceId: space.id,
        authorId,
        authorName: principal.actor.name,
        body,
        mentions,
        requestId,
      });
      await recordReviewEvent(tx, principal, {
        spaceId: space.id,
        documentId: page.id,
        threadId: target,
        eventType: threadId ? 'comment.replied' : 'comment.created',
        metadata: { commentId },
      });
      await notify(tx, {
        userIds: mentions.filter((id) => id !== authorId),
        spaceId: space.id,
        type: 'mention',
        sourceId: commentId,
        actorName: principal.actor.name,
        dedupeKey: `mention:${commentId}`,
      });
    });
  } catch (error) {
    // A concurrent retry of the same submit committed first.
    const winner = pgErrorCode(error) === '23505' ? await findSubmitted() : null;
    if (winner) return winner;
    throw error;
  }
  return { threadId: target, commentId };
}

export async function deleteComment(principal: Principal, commentId: string): Promise<{ ok: true }> {
  const db = await ensureDbReady();
  const [row] = await db
    .select({ comment: schema.comments, documentId: schema.commentThreads.documentId })
    .from(schema.comments)
    .innerJoin(schema.commentThreads, eq(schema.comments.threadId, schema.commentThreads.id))
    .where(eq(schema.comments.id, commentId))
    .limit(1);
  if (!row) throw notFound();
  const { space, memberRole, pages } = await openPage(db, principal, row.documentId);
  if (!canDeleteComment(principal, pages, memberRole, row.documentId, row.comment.authorId)) {
    throw new DocsError('forbidden', 'Only the author or someone who can manage this page can delete this comment');
  }
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ deletedAt: schema.comments.deletedAt })
      .from(schema.comments)
      .where(eq(schema.comments.id, commentId))
      .for('update');
    if (!locked || locked.deletedAt) return;
    await tx
      .update(schema.comments)
      .set({ body: '', mentions: [], deletedAt: new Date() })
      .where(eq(schema.comments.id, commentId));
    await revokeNotifications(tx, { type: 'mention', sourceId: commentId });
    await recordReviewEvent(tx, principal, {
      spaceId: space.id,
      documentId: row.documentId,
      threadId: row.comment.threadId,
      eventType: 'comment.deleted',
      metadata: { commentId },
    });
  });
  return { ok: true };
}

export async function setThreadStatus(principal: Principal, threadId: string, status: unknown): Promise<{ ok: true }> {
  requireHuman(principal);
  if (status !== 'open' && status !== 'resolved') throw new DocsError('bad_request', 'Invalid "status"');
  const db = await ensureDbReady();
  const [thread] = await db.select().from(schema.commentThreads).where(eq(schema.commentThreads.id, threadId)).limit(1);
  if (!thread) throw notFound();
  const { space, memberRole, pages } = await openPage(db, principal, thread.documentId);
  if (thread.createdBy !== principal.userId && !pageAllows(pages, principal, memberRole, thread.documentId, 'edit')) {
    throw new DocsError('forbidden', 'Only the thread author or a page editor can change its status');
  }
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: schema.commentThreads.status, statusSeq: schema.commentThreads.statusSeq })
      .from(schema.commentThreads)
      .where(eq(schema.commentThreads.id, threadId))
      .for('update');
    if (!locked || locked.status === status) return;
    const now = new Date();
    await tx
      .update(schema.commentThreads)
      .set({
        status,
        statusSeq: locked.statusSeq + 1,
        resolvedByName: status === 'resolved' ? principal.name : null,
        resolvedAt: status === 'resolved' ? now : null,
        updatedAt: now,
      })
      .where(eq(schema.commentThreads.id, threadId));
    await recordReviewEvent(tx, principal, {
      spaceId: space.id,
      documentId: thread.documentId,
      threadId,
      eventType: status === 'resolved' ? 'thread.resolved' : 'thread.reopened',
    });
  });
  return { ok: true };
}

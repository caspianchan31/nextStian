import { and, eq, or } from 'drizzle-orm';
import type { ActorInfo } from '../auth/types';
import { schema, type AppTx } from '../db';
import type { DocumentRow, RevisionRow } from '../db/schema';

/** Summary of every revision the web editor's autosave writes. Only these are merged into. */
export const AUTOSAVE_SUMMARY = '自动保存';
/** Summary of property edits from a database table. Same merge rule as autosaves. */
export const PROPERTY_EDIT_SUMMARY = '更新属性';
/**
 * Saves by the same author, or by the same realtime room generation, within this time of a
 * revision's first save become part of it.
 */
export const AUTOSAVE_MERGE_WINDOW_MS = 10 * 60_000;
/** `doc.updated` for autosaves waits this long after the last save, so one event covers a burst. */
export const AUTOSAVE_WEBHOOK_DELAY_MS = 30_000;

/**
 * The revision an autosave may be folded into: the page's latest revision, written by an
 * autosave of the same user, of the same editor kind, opened less than the merge window ago, and
 * not pinned as the base of a proposal or a review. Anything else gets a revision of its own.
 * A realtime room passes `roomVersion`, the version its current generation saved last: while
 * that is still the page's version, its revision is merged into whoever saves now.
 */
export async function findAutosaveRunTx(
  tx: AppTx,
  input: {
    row: DocumentRow;
    actor: ActorInfo;
    blockSaved: boolean;
    now: Date;
    /** The kind of revision to merge into. Defaults to editor autosaves. */
    run?: { action: 'replace' | 'update_frontmatter'; summary: string };
    roomVersion?: number;
  },
): Promise<RevisionRow | undefined> {
  const { row, actor, blockSaved, now } = input;
  const run = input.run ?? { action: 'replace', summary: AUTOSAVE_SUMMARY };
  if (actor.type !== 'user' || !actor.id) return undefined;
  const sameRoom = input.roomVersion === row.version;
  const [revision] = await tx
    .select()
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.spaceId, row.spaceId),
        eq(schema.revisions.documentId, row.id),
        eq(schema.revisions.version, row.version),
      ),
    )
    .limit(1);
  if (
    !revision ||
    revision.action !== run.action ||
    revision.summary !== run.summary ||
    revision.actorType !== 'user' ||
    (revision.actorId !== actor.id && !sameRoom) ||
    revision.blockSaved !== blockSaved ||
    revision.path !== row.path ||
    revision.contentHash !== row.contentHash
  ) {
    return undefined;
  }
  const age = now.getTime() - revision.createdAt.getTime();
  if (age < 0 || age >= AUTOSAVE_MERGE_WINDOW_MS) return undefined;

  const [proposal] = await tx
    .select({ id: schema.proposals.id })
    .from(schema.proposals)
    .where(and(eq(schema.proposals.documentId, row.id), eq(schema.proposals.baseVersion, row.version)))
    .limit(1);
  if (proposal) return undefined;
  const [review] = await tx
    .select({ id: schema.reviewItems.id })
    .from(schema.reviewItems)
    .where(
      and(
        eq(schema.reviewItems.documentId, row.id),
        or(eq(schema.reviewItems.fromVersion, row.version), eq(schema.reviewItems.toVersion, row.version)),
      ),
    )
    .limit(1);
  return review ? undefined : revision;
}

/**
 * Moves the run's revision up to `version` with the new content and the latest actor, adding the
 * new participants. It keeps its first save time.
 */
export async function mergeAutosaveRevisionTx(
  tx: AppTx,
  revision: RevisionRow,
  next: Pick<RevisionRow, 'version' | 'title' | 'description' | 'content' | 'frontmatter' | 'contentHash'>,
  by?: { actor: ActorInfo; participants: readonly string[] },
): Promise<void> {
  const attribution = by
    ? {
        actorType: by.actor.type,
        actorId: by.actor.id,
        actorName: by.actor.name,
        participants: [...new Set([...revision.participants, ...by.participants])],
      }
    : {};
  await tx
    .update(schema.revisions)
    .set({ ...next, ...attribution, id: `${revision.documentId}@${next.version}` })
    .where(eq(schema.revisions.id, revision.id));
}

/** When the `doc.updated` event of an autosave run is sent: a quiet spell later, at most at the window's end. */
export function autosaveWebhookDueAt(runStartedAt: Date, now: Date): Date {
  return new Date(
    Math.min(now.getTime() + AUTOSAVE_WEBHOOK_DELAY_MS, runStartedAt.getTime() + AUTOSAVE_MERGE_WINDOW_MS),
  );
}

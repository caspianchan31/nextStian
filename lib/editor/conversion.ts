import { and, eq } from 'drizzle-orm';
import { principalAuditActor, recordAuditEvent } from '../audit/service';
import type { Principal } from '../auth/types';
import { schema, type AppDbOrTx, type AppTx } from '../db';
import type { DocumentRow } from '../db/schema';
import { WRITE_PARSE_BUDGET_MS, withParseBudget } from '../docs/parse-budget';
import { insertRevisionTx, rowToActor } from '../docs/revisions';
import { DocsError } from '../errors';
import { openBlockDocument, type BlockFormat } from './document';

export const BLOCK_SAVE_EVENT = 'editor.block_saved';

/** Keeps the content a block save replaces. An existing revision is never overwritten. */
async function ensureSnapshotTx(tx: AppTx, row: DocumentRow): Promise<void> {
  const [existing] = await tx
    .select({ content: schema.revisions.content })
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.spaceId, row.spaceId),
        eq(schema.revisions.documentId, row.id),
        eq(schema.revisions.version, row.version),
      ),
    )
    .limit(1);
  if (existing) {
    if (existing.content !== row.content) {
      throw new DocsError(
        'invalid_content',
        '当前版本的历史快照与页面内容不一致，无法用块编辑保存，请改用源码编辑。',
      );
    }
    return;
  }
  await insertRevisionTx(tx, {
    spaceId: row.spaceId,
    documentId: row.id,
    path: row.path,
    title: row.title,
    description: row.description,
    content: row.content,
    frontmatter: row.frontmatter,
    contentHash: row.contentHash,
    version: row.version,
    action: 'baseline',
    summary: '块编辑转换前快照',
    actor: rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
    createdAt: row.updatedAt,
  });
}

async function assertEnabled(db: AppDbOrTx, spaceId: string): Promise<void> {
  const [space] = await db
    .select({ blockEditor: schema.spaces.blockEditor })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, spaceId))
    .limit(1);
  if (!space?.blockEditor) {
    throw new DocsError('forbidden', '该空间未开启块编辑，请改用源码编辑保存。', {
      blockEditor: 'disabled',
    });
  }
}

/**
 * Refuses a block save the block editor could not have made. Parsing is slow and synchronous, so
 * this runs before the write transaction takes any lock, and lets other requests in between.
 */
export async function assertBlockSaveAllowed(
  db: AppDbOrTx,
  input: { spaceId: string; before: string; after: string; format: BlockFormat },
): Promise<void> {
  await assertEnabled(db, input.spaceId);
  for (const source of [input.before, input.after]) {
    await new Promise((resolve) => setImmediate(resolve));
    const opened = withParseBudget(WRITE_PARSE_BUDGET_MS, () => openBlockDocument(source, input.format));
    if (!opened.ok) throw new DocsError('invalid_content', opened.reason);
  }
}

/**
 * The part of a block save that belongs to the write transaction: the switch is read again, the
 * replaced content is kept and the save is recorded. `checked` is the content that was validated.
 */
export async function recordBlockSaveTx(
  tx: AppTx,
  input: { principal: Principal; row: DocumentRow; checked: string },
): Promise<void> {
  const { principal, row, checked } = input;
  await assertEnabled(tx, row.spaceId);
  if (row.content !== checked) {
    throw new DocsError('version_conflict', '页面在保存过程中发生了变化。', { currentVersion: row.version });
  }
  await ensureSnapshotTx(tx, row);
  await recordAuditEvent(tx, {
    spaceId: row.spaceId,
    ...principalAuditActor(principal),
    eventType: BLOCK_SAVE_EVENT,
    targetType: 'document',
    targetId: row.id,
    metadata: { path: row.path, fromVersion: row.version, toVersion: row.version + 1 },
  });
}

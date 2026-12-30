import { and, eq } from 'drizzle-orm';
import { principalAuditActor, recordAuditEvent } from '../audit/service';
import type { Principal } from '../auth/types';
import { schema, type AppTx } from '../db';
import type { DocumentRow } from '../db/schema';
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

/**
 * Guards a block editor save. Runs inside the document write transaction after the version check,
 * with the space and page rows locked, so a refusal or a later failure leaves nothing behind.
 */
export async function prepareBlockSaveTx(
  tx: AppTx,
  input: { principal: Principal; row: DocumentRow; content: string; format: BlockFormat },
): Promise<void> {
  const { principal, row, content, format } = input;
  const [space] = await tx
    .select({ blockEditor: schema.spaces.blockEditor })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, row.spaceId))
    .limit(1);
  if (!space?.blockEditor) {
    throw new DocsError('forbidden', '该空间未开启块编辑，请改用源码编辑保存。', {
      blockEditor: 'disabled',
    });
  }
  for (const source of [row.content, content]) {
    const opened = openBlockDocument(source, format);
    if (!opened.ok) throw new DocsError('invalid_content', opened.reason);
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

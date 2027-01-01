import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { ActorInfo, ActorType } from '../auth/types';
import { DEFAULT_SPACE_ID, ensureDbReady, schema, type AppTx } from '../db';
import type { RevisionRow } from '../db/schema';

export type Actor = ActorInfo;

export type RevisionAction =
  | 'baseline'
  | 'import'
  | 'create'
  | 'patch_section'
  | 'replace'
  | 'update_frontmatter'
  | 'move'
  | 'reorder'
  | 'delete'
  | 'restore';

export interface RevisionMeta {
  id: string;
  docId: string;
  spaceId: string;
  /** path of the document at the time of this revision */
  path: string;
  title: string;
  description?: string;
  version: number;
  action: RevisionAction;
  actor: ActorInfo;
  timestamp: string;
  summary: string;
  restoredFrom?: number;
  /** User IDs who changed the content in a realtime room; absent when the actor wrote it alone. */
  participants?: string[];
}

export interface Revision extends RevisionMeta {
  content: string;
}

export type RevisionMetaRow = Pick<
  RevisionRow,
  | 'id'
  | 'spaceId'
  | 'documentId'
  | 'path'
  | 'title'
  | 'description'
  | 'version'
  | 'action'
  | 'summary'
  | 'actorType'
  | 'actorId'
  | 'actorName'
  | 'restoredFrom'
  | 'participants'
  | 'createdAt'
>;

export const hashContent = (content: string) =>
  createHash('sha256').update(content, 'utf8').digest('hex');

export const newDocId = () => `d_${randomBytes(8).toString('hex')}`;

export function rowToActor(type: ActorType, id: string | null, name: string): ActorInfo {
  if (type === 'api_key' && id) {
    return { type, id, name, keyId: id };
  }
  return { type, id, name };
}

function parseRestoredFrom(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  const atMatch = /@(\d+)$/.exec(trimmed);
  if (atMatch) return Number.parseInt(atMatch[1], 10);
  return undefined;
}

export function rowToRevisionMeta(row: RevisionMetaRow): RevisionMeta {
  const restoredFrom = parseRestoredFrom(row.restoredFrom);
  return {
    id: row.id,
    docId: row.documentId,
    spaceId: row.spaceId,
    path: row.path,
    title: row.title,
    ...(row.description ? { description: row.description } : {}),
    version: row.version,
    action: row.action as RevisionAction,
    actor: rowToActor(row.actorType, row.actorId, row.actorName),
    timestamp: row.createdAt.toISOString(),
    summary: row.summary,
    ...(restoredFrom === undefined ? {} : { restoredFrom }),
    ...(row.participants.length > 0 ? { participants: [...row.participants] } : {}),
  };
}

export function rowToRevision(row: RevisionRow): Revision {
  return {
    ...rowToRevisionMeta(row),
    content: row.content,
  };
}

export async function insertRevisionTx(
  tx: AppTx,
  input: {
    spaceId: string;
    documentId: string;
    path: string;
    title: string;
    description: string;
    content: string;
    frontmatter: Record<string, unknown>;
    contentHash: string;
    version: number;
    action: RevisionAction;
    summary: string;
    actor: ActorInfo;
    restoredFrom?: number;
    blockSaved?: boolean;
    participants?: string[];
    createdAt: Date;
  },
): Promise<RevisionRow> {
  const [inserted] = await tx
    .insert(schema.revisions)
    .values({
      id: `${input.documentId}@${input.version}`,
      spaceId: input.spaceId,
      documentId: input.documentId,
      path: input.path,
      title: input.title,
      description: input.description,
      content: input.content,
      frontmatter: input.frontmatter,
      contentHash: input.contentHash,
      version: input.version,
      action: input.action,
      summary: input.summary,
      actorType: input.actor.type,
      actorId: input.actor.id,
      actorName: input.actor.name,
      restoredFrom: input.restoredFrom === undefined ? null : String(input.restoredFrom),
      blockSaved: input.blockSaved ?? false,
      participants: input.participants ?? [],
      createdAt: input.createdAt,
    })
    .returning();
  return inserted;
}

export async function countRevisions(spaceId: string = DEFAULT_SPACE_ID): Promise<number> {
  const db = await ensureDbReady();
  const [row] = await db
    .select({ revisionCount: schema.spaceStats.revisionCount })
    .from(schema.spaceStats)
    .where(eq(schema.spaceStats.spaceId, spaceId))
    .limit(1);
  if (row) return row.revisionCount;
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.revisions)
    .where(eq(schema.revisions.spaceId, spaceId));
  return counted?.count ?? 0;
}

export async function readCallCount(spaceId: string = DEFAULT_SPACE_ID): Promise<number> {
  const db = await ensureDbReady();
  const [row] = await db
    .select({ mcpCallCount: schema.spaceStats.mcpCallCount })
    .from(schema.spaceStats)
    .where(eq(schema.spaceStats.spaceId, spaceId))
    .limit(1);
  return row?.mcpCallCount ?? 0;
}

/** Atomically increments `space_stats.mcp_call_count` in PostgreSQL/PGlite. */
export async function countToolCall(spaceId: string = DEFAULT_SPACE_ID): Promise<number> {
  const db = await ensureDbReady();
  const now = new Date();
  const [row] = await db
    .insert(schema.spaceStats)
    .values({
      spaceId,
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 1,
      contentSignature: '',
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.spaceStats.spaceId,
      set: {
        mcpCallCount: sql`${schema.spaceStats.mcpCallCount} + 1`,
        updatedAt: now,
      },
    })
    .returning({ mcpCallCount: schema.spaceStats.mcpCallCount });
  return row?.mcpCallCount ?? 1;
}

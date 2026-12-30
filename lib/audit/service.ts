import { randomUUID } from 'node:crypto';
import { and, desc, eq, ilike, lt, or } from 'drizzle-orm';
import { ensureDbReady, schema, type AppDbOrTx } from '@/lib/db';
import {
  canManageSpace,
  canReadSpaceWithRole,
  isValidSpaceRole,
  type ActorType,
  type Principal,
  type SpaceRole,
} from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';

export interface AuditEventInput {
  /** Null records an account or instance level event, visible only in the site owner's export. */
  spaceId: string | null;
  actorType: ActorType;
  actorId?: string | null;
  actorName?: string;
  eventType: string;
  targetType: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditEventItem {
  id: string;
  spaceId: string | null;
  actorType: ActorType;
  actorId: string | null;
  actorName: string;
  eventType: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ListAuditOptions {
  q?: string;
  eventType?: string;
  before?: string;
  limit?: number;
}

function decodeAuditCursor(value: string): { date: Date; id: string | null } {
  const separator = value.indexOf('|');
  const rawDate = separator >= 0 ? value.slice(0, separator) : value;
  const id = separator >= 0 ? value.slice(separator + 1).trim() || null : null;
  const date = new Date(rawDate);
  if (Number.isNaN(date.getTime())) throw new DocsError('bad_request', 'Invalid audit cursor');
  return { date, id };
}

function normalizeText(value: string | null | undefined, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = value.trim();
  if (!normalized || normalized.includes('\0')) return undefined;
  return normalized.slice(0, max);
}

export function serializeAuditEvent(row: typeof schema.auditEvents.$inferSelect): AuditEventItem {
  return {
    id: row.id,
    spaceId: row.spaceId,
    actorType: row.actorType,
    actorId: row.actorId ?? null,
    actorName: row.actorName,
    eventType: row.eventType,
    targetType: row.targetType,
    targetId: row.targetId ?? null,
    metadata: row.metadata ?? {},
    createdAt: row.createdAt.toISOString(),
  };
}

export async function recordAuditEvent(
  db: AppDbOrTx,
  input: AuditEventInput,
): Promise<AuditEventItem> {
  const eventType = normalizeText(input.eventType, 120);
  const targetType = normalizeText(input.targetType, 80);
  if (!eventType || !targetType) {
    throw new DocsError('bad_request', 'Audit event and target types are required');
  }
  const [row] = await db
    .insert(schema.auditEvents)
    .values({
      id: `aud_${randomUUID().replaceAll('-', '')}`,
      spaceId: input.spaceId,
      actorType: input.actorType,
      actorId: normalizeText(input.actorId, 128) ?? null,
      actorName: normalizeText(input.actorName, 200) ?? 'system',
      eventType,
      targetType,
      targetId: normalizeText(input.targetId, 200) ?? null,
      metadata: input.metadata ?? {},
    })
    .returning();
  return serializeAuditEvent(row);
}

/** Audit logging must never make a committed user action fail. */
export async function recordAuditEventSafe(
  db: AppDbOrTx,
  input: AuditEventInput,
): Promise<void> {
  try {
    await recordAuditEvent(db, input);
  } catch (error) {
    console.error('[audit] write_failed', error instanceof Error ? error.message : 'unknown');
  }
}

export async function listAuditEvents(
  principal: Principal,
  spaceSlug: string,
  options: ListAuditOptions = {},
): Promise<{ events: AuditEventItem[]; nextBefore: string | null }> {
  if (principal.kind !== 'user') {
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }
  const db = await ensureDbReady();
  const normalizedSlug = spaceSlug.trim().toLowerCase();
  const [spaceRow] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1);
  if (!spaceRow) throw new DocsError('not_found', 'Document or space not found');
  const [member] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceRow.id), eq(schema.spaceMembers.userId, principal.userId)))
    .limit(1);
  const memberRole: SpaceRole | null = member && isValidSpaceRole(member.role) ? member.role : null;
  if (!canReadSpaceWithRole(principal, spaceRow, memberRole)) {
    throw new DocsError('not_found', 'Document or space not found');
  }
  if (!canManageSpace(principal, memberRole)) {
    throw new DocsError('forbidden', 'Space management permission required');
  }
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 100);
  const q = normalizeText(options.q, 120);
  const eventType = normalizeText(options.eventType, 120);
  const before = normalizeText(options.before, 80);
  const predicates = [eq(schema.auditEvents.spaceId, spaceRow.id)];
  if (eventType) predicates.push(eq(schema.auditEvents.eventType, eventType));
  if (q) {
    const pattern = `%${q.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
    predicates.push(
      or(
        ilike(schema.auditEvents.eventType, pattern),
        ilike(schema.auditEvents.actorName, pattern),
        ilike(schema.auditEvents.targetType, pattern),
        ilike(schema.auditEvents.targetId, pattern),
      )!,
    );
  }
  if (before) {
    const cursor = decodeAuditCursor(before);
    predicates.push(
      cursor.id
        ? or(
            lt(schema.auditEvents.createdAt, cursor.date),
            and(eq(schema.auditEvents.createdAt, cursor.date), lt(schema.auditEvents.id, cursor.id)),
          )!
        : lt(schema.auditEvents.createdAt, cursor.date),
    );
  }
  const rows = await db
    .select()
    .from(schema.auditEvents)
    .where(and(...predicates))
    .orderBy(desc(schema.auditEvents.createdAt), desc(schema.auditEvents.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    events: page.map(serializeAuditEvent),
    nextBefore: hasMore
      ? page.at(-1)
        ? `${page.at(-1)!.createdAt.toISOString()}|${page.at(-1)!.id}`
        : null
      : null,
  };
}

export function principalAuditActor(principal: Principal): Pick<AuditEventInput, 'actorType' | 'actorId' | 'actorName'> {
  if (principal.kind === 'user') {
    return { actorType: 'user', actorId: principal.userId, actorName: principal.name };
  }
  if (principal.kind === 'api_key') {
    return { actorType: 'api_key', actorId: principal.keyId, actorName: principal.keyName };
  }
  return { actorType: 'system', actorId: null, actorName: 'system' };
}

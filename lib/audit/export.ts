import { and, desc, eq, gte, isNull, lte, type SQL } from 'drizzle-orm';
import {
  canReadSpaceWithRole,
  canManageSpace,
  intersectSpaceKeyScopes,
  isOwnerRole,
  isPathAllowedInSpace,
  type Principal,
} from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { SpaceRow } from '../db/schema';
import { canReadPageChain, listPagePermissionsForSpace, type PagePermissionDocument } from '../docs/page-permissions';
import { DocsError } from '../errors';
import { loadMemberRole } from '../governance/managed-space';
import { redactText, redactValue } from './redact';
import { auditRetentionDays } from './retention';
import { principalAuditActor, recordAuditEventSafe, serializeAuditEvent, type AuditEventItem } from './service';
import { SESSION_AUDIT_EVENT_TYPES } from './session-events';

export const AUDIT_EXPORT_LIMIT = 10_000;

export interface AuditExportOptions {
  since?: string | null;
  until?: string | null;
  /** Only events of this page and the pages under it. */
  pageId?: string | null;
}

export interface AuditExport {
  events: AuditEventItem[];
  /** More events matched than fit; narrow the time range. */
  truncated: boolean;
}

function parseDate(value: string | null | undefined, name: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (value.length > 40 || Number.isNaN(date.getTime())) throw new DocsError('bad_request', `"${name}" must be an ISO date`);
  return date;
}

async function loadEvents(scope: SQL, options: AuditExportOptions): Promise<AuditExport> {
  const requested = parseDate(options.since, 'since');
  // Events past retention must not be exportable while they wait for the next sweep.
  const days = auditRetentionDays();
  const floor = days === null ? undefined : new Date(Date.now() - days * 86_400_000);
  const since = floor && (!requested || requested < floor) ? floor : requested;
  const until = parseDate(options.until, 'until');
  const db = await ensureDbReady();
  const rows = await db
    .select()
    .from(schema.auditEvents)
    .where(
      and(
        scope,
        since ? gte(schema.auditEvents.createdAt, since) : undefined,
        until ? lte(schema.auditEvents.createdAt, until) : undefined,
      ),
    )
    .orderBy(desc(schema.auditEvents.createdAt), desc(schema.auditEvents.id))
    .limit(AUDIT_EXPORT_LIMIT + 1);
  return { events: rows.slice(0, AUDIT_EXPORT_LIMIT).map(serializeAuditEvent), truncated: rows.length > AUDIT_EXPORT_LIMIT };
}

function redactEvent(event: AuditEventItem): AuditEventItem {
  return {
    ...event,
    actorName: redactText(event.actorName),
    metadata: redactValue(event.metadata) as Record<string, unknown>,
  };
}

/** The site owner's export keeps the client IP of sign-ins and sign-outs, which is why they are recorded. */
function redactSiteEvent(event: AuditEventItem): AuditEventItem {
  const redacted = redactEvent(event);
  const ip = event.metadata.ip;
  if (!SESSION_AUDIT_EVENT_TYPES.has(event.eventType) || (typeof ip !== 'string' && ip !== null)) return redacted;
  return { ...redacted, metadata: { ...redacted.metadata, ip } };
}

const pageIdOf = (event: AuditEventItem): string | null =>
  event.targetType === 'document'
    ? event.targetId
    : typeof event.metadata.documentId === 'string'
      ? event.metadata.documentId
      : null;

/** Space managers, or their API keys holding the `admin` scope. */
async function openExportableSpace(principal: Principal, slug: string) {
  if (principal.kind === 'anonymous') throw new DocsError('unauthorized', 'Authentication required');
  const db = await ensureDbReady();
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.slug, slug.trim().toLowerCase())).limit(1);
  const memberRole = space ? await loadMemberRole(db, space.id, principal.userId) : null;
  if (!space || !canReadSpaceWithRole(principal, space, memberRole)) {
    throw new DocsError('not_found', 'Document or space not found');
  }
  const manages =
    principal.kind === 'user'
      ? canManageSpace(principal, memberRole)
      : intersectSpaceKeyScopes(principal, space, memberRole).includes('admin') ||
        // A read-only space strips write scopes but its history must stay exportable.
        intersectSpaceKeyScopes(principal, { ...space, allowMcpWrite: true }, memberRole).includes('admin');
  if (!manages) throw new DocsError('forbidden', 'Space management permission required');
  return { db, space, memberRole, principal };
}

/** Which pages this principal may read, by the same ancestor chain that guards the pages. */
async function pageFilter(
  { db, space, memberRole, principal }: Awaited<ReturnType<typeof openExportableSpace>>,
) {
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
      deletedAt: schema.documents.deletedAt,
    })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, (space as SpaceRow).id));
  const all = new Map<string, PagePermissionDocument>(rows.map((row) => [row.id, row]));
  const live = new Map<string, PagePermissionDocument>(rows.filter((row) => !row.deletedAt).map((row) => [row.id, row]));
  const deleted = new Set(rows.filter((row) => row.deletedAt).map((row) => row.id));
  const grants = await listPagePermissionsForSpace(db, space.id);
  const readable = (documentId: string) => {
    const page = all.get(documentId);
    return Boolean(
      page &&
        canReadPageChain(principal, space, memberRole, page, grants, deleted.has(documentId) ? all : live, page.path),
    );
  };
  const isUnder = (documentId: string, ancestorId: string) => {
    const seen = new Set<string>();
    for (let page = all.get(documentId); page && !seen.has(page.id); page = page.parentId ? all.get(page.parentId) : undefined) {
      if (page.id === ancestorId) return true;
      seen.add(page.id);
    }
    return false;
  };
  return { readable, isUnder };
}

export async function exportSpaceAudit(principal: Principal, slug: string, options: AuditExportOptions = {}): Promise<AuditExport> {
  const opened = await openExportableSpace(principal, slug);
  const { db, space } = opened;
  const pages = await pageFilter(opened);
  if (options.pageId && !pages.readable(options.pageId)) throw new DocsError('not_found', 'Document or space not found');
  const loaded = await loadEvents(eq(schema.auditEvents.spaceId, space.id), options);
  // A key limited to some paths sees the events of those pages, not the space-wide ones.
  const wholeSpace = isPathAllowedInSpace(opened.principal, space.id, '');
  const events = loaded.events
    .filter((event) => {
      if (SESSION_AUDIT_EVENT_TYPES.has(event.eventType)) return false;
      const documentId = pageIdOf(event);
      if (options.pageId && !(documentId && pages.isUnder(documentId, options.pageId))) return false;
      return documentId ? pages.readable(documentId) : wholeSpace;
    })
    .map(redactEvent);
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(opened.principal),
    eventType: 'audit.exported',
    targetType: 'space',
    targetId: space.id,
    metadata: { count: events.length, since: options.since ?? null, until: options.until ?? null },
  });
  return { events, truncated: loaded.truncated };
}

/** Account and instance events, which belong to no space. Site owners only. */
export async function exportSiteAudit(principal: Principal, options: AuditExportOptions = {}): Promise<AuditExport> {
  if (principal.kind !== 'user') throw new DocsError('unauthorized', 'Sign in with your account first');
  if (!isOwnerRole(principal.role)) throw new DocsError('forbidden', 'Only the site owner can export the site audit log');
  const loaded = await loadEvents(isNull(schema.auditEvents.spaceId), options);
  const events = loaded.events.map(redactSiteEvent);
  await recordAuditEventSafe(await ensureDbReady(), {
    spaceId: null,
    ...principalAuditActor(principal),
    eventType: 'audit.exported',
    targetType: 'site',
    metadata: { count: events.length, since: options.since ?? null, until: options.until ?? null },
  });
  return { events, truncated: loaded.truncated };
}

const csvCell = (value: string) => {
  // Spreadsheet apps run a cell starting with these characters as a formula.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
};

export function auditCsv(events: readonly AuditEventItem[]): string {
  const header = ['createdAt', 'actorType', 'actorId', 'actorName', 'eventType', 'targetType', 'targetId', 'metadata'];
  const rows = events.map((event) =>
    [
      event.createdAt,
      event.actorType,
      event.actorId ?? '',
      event.actorName,
      event.eventType,
      event.targetType,
      event.targetId ?? '',
      JSON.stringify(event.metadata),
    ]
      .map(csvCell)
      .join(','),
  );
  return `\uFEFF${[header.join(','), ...rows].join('\r\n')}\r\n`;
}

export function auditExportResponse(result: AuditExport, format: string, name: string): Response {
  if (format !== 'json' && format !== 'csv') throw new DocsError('bad_request', '"format" must be "json" or "csv"');
  const date = new Date().toISOString().slice(0, 10);
  return new Response(
    format === 'csv' ? auditCsv(result.events) : JSON.stringify({ exportedAt: new Date().toISOString(), ...result }, null, 2),
    {
      headers: {
        'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-${name.replace(/[^a-z0-9-]/gi, '')}-${date}.${format}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Audit-Truncated': result.truncated ? '1' : '0',
      },
    },
  );
}

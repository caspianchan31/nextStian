import { randomBytes } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  ANONYMOUS_PRINCIPAL,
  canManageSpace,
  canReadSpaceWithRole,
  isValidSpaceRole,
  isValidUserRole,
  isValidWebhookEvent,
  type Principal,
  type SpaceRole,
  type UserPrincipal,
  type UserRole,
  type WebhookEvent,
} from '@/lib/auth/types';
import { ensureDbReady, schema, type AppDbOrTx, type AppTx } from '@/lib/db';
import type { SpaceRow, WebhookRow } from '@/lib/db/schema';
import { SPACE_SLUG_REGEX } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';
import { SPACE_NOT_FOUND_MESSAGE } from '@/lib/spaces/service';
import {
  deliverWebhook,
  serializeDeliveryRow,
  type WebhookDeliveryItem,
} from './dispatcher';
import { assertSafeWebhookUrl } from './ssrf';

export type { WebhookDeliveryItem } from './dispatcher';

export const MAX_WEBHOOKS_PER_SPACE = 20;
export const RECENT_DELIVERIES_LIMIT = 50;
export const WEBHOOK_NAME_MAX_LENGTH = 80;
export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 200;

export interface WebhookItem {
  id: string;
  spaceId: string;
  name: string;
  url: string;
  secretPreview: string;
  events: WebhookEvent[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWebhookInput {
  name: string;
  url: string;
  events: WebhookEvent[];
  secret?: string;
  enabled?: boolean;
}

export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  events?: WebhookEvent[];
  secret?: string;
  enabled?: boolean;
}

function notFoundError(): DocsError {
  return new DocsError('not_found', SPACE_NOT_FOUND_MESSAGE);
}

function normalizeLookupSlug(slug: string): string | null {
  if (typeof slug !== 'string' || slug.includes('\0')) return null;
  const normalized = slug.trim().toLowerCase();
  if (!SPACE_SLUG_REGEX.test(normalized)) return null;
  return normalized;
}

function validateWebhookId(webhookId: unknown): string {
  if (typeof webhookId !== 'string' || webhookId.includes('\0')) {
    throw new DocsError('not_found', 'Webhook not found');
  }
  const trimmed = webhookId.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new DocsError('not_found', 'Webhook not found');
  }
  return trimmed;
}

function validateWebhookName(input: unknown): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError(
      'bad_request',
      `Webhook name must be 1 to ${WEBHOOK_NAME_MAX_LENGTH} printable characters`,
    );
  }
  const trimmed = input.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > WEBHOOK_NAME_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new DocsError(
      'bad_request',
      `Webhook name must be 1 to ${WEBHOOK_NAME_MAX_LENGTH} printable characters`,
    );
  }
  return trimmed;
}

function validateWebhookEvents(input: unknown): WebhookEvent[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new DocsError('bad_request', 'At least one webhook event must be selected');
  }
  const deduped: WebhookEvent[] = [];
  const seen = new Set<WebhookEvent>();
  for (const item of input) {
    if (!isValidWebhookEvent(item)) {
      throw new DocsError('bad_request', `Invalid webhook event: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return deduped;
}

function validateWebhookEnabled(input: unknown): boolean {
  if (typeof input !== 'boolean') {
    throw new DocsError('bad_request', '"enabled" must be a boolean');
  }
  return input;
}

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('hex')}`;
}

function validateCustomSecret(input: unknown, allowEmptyAutoGenerate: boolean): string {
  if (input === undefined || input === null) {
    if (allowEmptyAutoGenerate) return generateWebhookSecret();
    throw new DocsError(
      'bad_request',
      `Webhook secret must be ${WEBHOOK_SECRET_MIN_LENGTH} to ${WEBHOOK_SECRET_MAX_LENGTH} characters`,
    );
  }
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError('bad_request', 'Webhook secret must not contain NUL bytes');
  }
  if (allowEmptyAutoGenerate && input.trim() === '') {
    return generateWebhookSecret();
  }
  if (/[\u0000-\u001f\u007f]/.test(input)) {
    throw new DocsError('bad_request', 'Webhook secret must not contain control characters');
  }
  if (input.length < WEBHOOK_SECRET_MIN_LENGTH || input.length > WEBHOOK_SECRET_MAX_LENGTH) {
    throw new DocsError(
      'bad_request',
      `Webhook secret must be between ${WEBHOOK_SECRET_MIN_LENGTH} and ${WEBHOOK_SECRET_MAX_LENGTH} characters`,
    );
  }
  return input;
}

/**
 * Produces a masked preview (e.g. `whsec_a1b2••••`) that never reveals the
 * full signing secret in GET/PATCH responses.
 */
export function maskWebhookSecret(secret: string): string {
  if (secret.startsWith('whsec_') && secret.length >= 10) {
    return `${secret.slice(0, 10)}••••`;
  }
  if (secret.length >= 4) {
    return `${secret.slice(0, 4)}••••`;
  }
  return '••••';
}

function serializeWebhookRow(row: WebhookRow): WebhookItem {
  const events = Array.isArray(row.events) ? row.events.filter(isValidWebhookEvent) : [];
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    url: row.url,
    secretPreview: maskWebhookSecret(row.secret),
    events,
    enabled: row.enabled,
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function getMemberRole(
  db: AppDbOrTx,
  spaceId: string,
  userId: string,
): Promise<SpaceRole | null> {
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
    .limit(1);
  return row && isValidSpaceRole(row.role) ? row.role : null;
}

/**
 * Route-level pre-check that enforces:
 * 1. Unified 404 for non-existent spaces and private spaces unreadable by `principal`
 *    (preventing private-space existence leaks before auth or body validation).
 * 2. 401 for anonymous callers on public spaces.
 * 3. 403 for API key callers on public/internal or readable private spaces.
 * 4. Returns the authenticated `UserPrincipal` for subsequent space-manager checks.
 */
export async function requireWebhookRouteUser(
  principal: Principal,
  slug: string,
): Promise<UserPrincipal> {
  const normalizedSlug = normalizeLookupSlug(slug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const db = await ensureDbReady();
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1);

  if (!space) {
    throw notFoundError();
  }

  if (principal.kind === 'anonymous') {
    if (!canReadSpaceWithRole(principal, space, null)) {
      throw notFoundError();
    }
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }

  const memberRole = await getMemberRole(db, space.id, principal.userId);

  if (principal.kind === 'api_key') {
    // Preserve 404 isolation for unreadable private spaces; return 403 for any visible space.
    if (space.visibility === 'private' && !canReadSpaceWithRole(principal, space, memberRole)) {
      throw notFoundError();
    }
    throw new DocsError('forbidden', 'Webhooks can only be managed by signed-in users');
  }

  const [liveUser] = await db
    .select({
      role: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, principal.userId))
    .limit(1);

  if (!liveUser || liveUser.disabledAt !== null) {
    if (!canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, space, null)) {
      throw notFoundError();
    }
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }

  const liveActor: UserPrincipal = {
    ...principal,
    role: isValidUserRole(liveUser.role) ? liveUser.role : 'member',
  };

  if (!canReadSpaceWithRole(liveActor, space, memberRole)) {
    throw notFoundError();
  }

  if (!canManageSpace(liveActor, memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage webhooks for this space');
  }

  return liveActor;
}

async function loadManagedSpace(
  db: AppDbOrTx,
  actor: UserPrincipal,
  slug: string,
): Promise<{ space: SpaceRow; liveActor: UserPrincipal; memberRole: SpaceRole | null }> {
  const normalizedSlug = normalizeLookupSlug(slug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1);

  if (!space) {
    throw notFoundError();
  }

  const [liveUser] = await db
    .select({
      role: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, actor.userId))
    .limit(1);

  if (!liveUser || liveUser.disabledAt !== null) {
    if (!canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, space, null)) {
      throw notFoundError();
    }
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }

  const liveSiteRole: UserRole = isValidUserRole(liveUser.role) ? liveUser.role : 'member';
  const liveActor: UserPrincipal = {
    ...actor,
    role: liveSiteRole,
  };

  const memberRole = await getMemberRole(db, space.id, actor.userId);
  if (!canReadSpaceWithRole(liveActor, space, memberRole)) {
    throw notFoundError();
  }

  if (!canManageSpace(liveActor, memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage webhooks for this space');
  }

  return { space, liveActor, memberRole };
}

async function loadLockedManagedSpaceTx(
  tx: AppTx,
  actor: UserPrincipal,
  slug: string,
): Promise<{ space: SpaceRow; liveActor: UserPrincipal; memberRole: SpaceRole | null }> {
  const normalizedSlug = normalizeLookupSlug(slug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const [space] = await tx
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1)
    .for('no key update');

  if (!space) {
    throw notFoundError();
  }

  const [liveUser] = await tx
    .select({
      role: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, actor.userId))
    .limit(1);

  if (!liveUser || liveUser.disabledAt !== null) {
    if (!canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, space, null)) {
      throw notFoundError();
    }
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }

  const liveSiteRole: UserRole = isValidUserRole(liveUser.role) ? liveUser.role : 'member';
  const liveActor: UserPrincipal = {
    ...actor,
    role: liveSiteRole,
  };

  const memberRole = await getMemberRole(tx, space.id, actor.userId);
  if (!canReadSpaceWithRole(liveActor, space, memberRole)) {
    throw notFoundError();
  }

  if (!canManageSpace(liveActor, memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage webhooks for this space');
  }

  return { space, liveActor, memberRole };
}

export async function listSpaceWebhooks(
  actor: UserPrincipal,
  spaceSlug: string,
): Promise<{ webhooks: WebhookItem[]; recentDeliveries: WebhookDeliveryItem[] }> {
  const db = await ensureDbReady();
  const { space } = await loadManagedSpace(db, actor, spaceSlug);

  const [hookRows, deliveryRows] = await Promise.all([
    db
      .select()
      .from(schema.webhooks)
      .where(eq(schema.webhooks.spaceId, space.id))
      .orderBy(desc(schema.webhooks.createdAt), desc(schema.webhooks.id)),
    db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.spaceId, space.id))
      .orderBy(desc(schema.webhookDeliveries.createdAt), desc(schema.webhookDeliveries.id))
      .limit(RECENT_DELIVERIES_LIMIT),
  ]);

  return {
    webhooks: hookRows.map(serializeWebhookRow),
    recentDeliveries: deliveryRows.map(serializeDeliveryRow),
  };
}

export async function createSpaceWebhook(
  actor: UserPrincipal,
  spaceSlug: string,
  input: CreateWebhookInput,
): Promise<{ webhook: WebhookItem; signingSecret: string; secret: string }> {
  const db = await ensureDbReady();

  // Check space visibility (404) & management permission (403) before validating fields or DNS.
  await loadManagedSpace(db, actor, spaceSlug);

  const name = validateWebhookName(input.name);
  const events = validateWebhookEvents(input.events);
  const enabled = input.enabled !== undefined ? validateWebhookEnabled(input.enabled) : true;
  const signingSecret = validateCustomSecret(input.secret, true);
  const { url: safeUrl } = await assertSafeWebhookUrl(input.url);

  const id = `wh_${randomBytes(6).toString('hex')}`;
  const now = new Date();

  const created = await db.transaction(async (tx) => {
    const { space, liveActor } = await loadLockedManagedSpaceTx(tx, actor, spaceSlug);

    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.webhooks)
      .where(eq(schema.webhooks.spaceId, space.id));

    if (Number(countRow?.count ?? 0) >= MAX_WEBHOOKS_PER_SPACE) {
      throw new DocsError(
        'bad_request',
        `A space can have at most ${MAX_WEBHOOKS_PER_SPACE} webhooks`,
      );
    }

    const [inserted] = await tx
      .insert(schema.webhooks)
      .values({
        id,
        spaceId: space.id,
        name,
        url: safeUrl.toString(),
        secret: signingSecret,
        events,
        enabled,
        createdBy: liveActor.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return inserted!;
  });

  return {
    webhook: serializeWebhookRow(created),
    signingSecret,
    secret: signingSecret,
  };
}

export async function updateSpaceWebhook(
  actor: UserPrincipal,
  spaceSlug: string,
  webhookId: string,
  input: UpdateWebhookInput,
): Promise<WebhookItem> {
  const db = await ensureDbReady();

  // Check space visibility (404) & management permission (403) before validating fields or DNS.
  await loadManagedSpace(db, actor, spaceSlug);

  const normalizedId = validateWebhookId(webhookId);
  const nextName = input.name !== undefined ? validateWebhookName(input.name) : undefined;
  const nextEvents = input.events !== undefined ? validateWebhookEvents(input.events) : undefined;
  const nextEnabled =
    input.enabled !== undefined ? validateWebhookEnabled(input.enabled) : undefined;
  const nextSecret =
    input.secret !== undefined ? validateCustomSecret(input.secret, false) : undefined;
  const nextUrl =
    input.url !== undefined ? (await assertSafeWebhookUrl(input.url)).url.toString() : undefined;

  const now = new Date();

  const updated = await db.transaction(async (tx) => {
    const { space } = await loadLockedManagedSpaceTx(tx, actor, spaceSlug);

    const [existing] = await tx
      .select()
      .from(schema.webhooks)
      .where(and(eq(schema.webhooks.id, normalizedId), eq(schema.webhooks.spaceId, space.id)))
      .limit(1);

    if (!existing) {
      throw new DocsError('not_found', 'Webhook not found');
    }

    const patch: Partial<{
      name: string;
      url: string;
      secret: string;
      events: WebhookEvent[];
      enabled: boolean;
      updatedAt: Date;
    }> = {};

    if (nextName !== undefined) patch.name = nextName;
    if (nextUrl !== undefined) patch.url = nextUrl;
    if (nextSecret !== undefined) patch.secret = nextSecret;
    if (nextEvents !== undefined) patch.events = nextEvents;
    if (nextEnabled !== undefined) patch.enabled = nextEnabled;

    if (Object.keys(patch).length === 0) {
      return existing;
    }

    patch.updatedAt = now;

    const [row] = await tx
      .update(schema.webhooks)
      .set(patch)
      .where(and(eq(schema.webhooks.id, existing.id), eq(schema.webhooks.spaceId, space.id)))
      .returning();

    return row!;
  });

  return serializeWebhookRow(updated);
}

export async function deleteSpaceWebhook(
  actor: UserPrincipal,
  spaceSlug: string,
  webhookId: string,
): Promise<{ deleted: true; id: string }> {
  const db = await ensureDbReady();
  await loadManagedSpace(db, actor, spaceSlug);
  const normalizedId = validateWebhookId(webhookId);

  return await db.transaction(async (tx) => {
    const { space } = await loadLockedManagedSpaceTx(tx, actor, spaceSlug);

    const deleted = await tx
      .delete(schema.webhooks)
      .where(and(eq(schema.webhooks.id, normalizedId), eq(schema.webhooks.spaceId, space.id)))
      .returning({ id: schema.webhooks.id });

    if (deleted.length === 0) {
      throw new DocsError('not_found', 'Webhook not found');
    }

    return { deleted: true as const, id: normalizedId };
  });
}

export async function testSpaceWebhook(
  actor: UserPrincipal,
  spaceSlug: string,
  webhookId: string,
): Promise<WebhookDeliveryItem> {
  const db = await ensureDbReady();
  const { space, liveActor } = await loadManagedSpace(db, actor, spaceSlug);
  const normalizedId = validateWebhookId(webhookId);

  const [hook] = await db
    .select()
    .from(schema.webhooks)
    .where(and(eq(schema.webhooks.id, normalizedId), eq(schema.webhooks.spaceId, space.id)))
    .limit(1);

  if (!hook) {
    throw new DocsError('not_found', 'Webhook not found');
  }

  return await deliverWebhook({
    webhookId: hook.id,
    spaceId: space.id,
    spaceSlug: space.slug,
    url: hook.url,
    secret: hook.secret,
    event: 'webhook.ping',
    actor: {
      type: 'user',
      name: liveActor.name,
    },
    data: {
      ping: true,
      webhookId: hook.id,
      webhookName: hook.name,
    },
  });
}

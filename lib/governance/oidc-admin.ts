import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { getOidcConfig, parseGroupSpaceRoles } from '../auth/oidc';
import { extractOidcGroups, planOidcSync, syncOidcGroupMemberships, type OidcSyncChange } from '../auth/oidc-groups';
import { isOwnerRole, type UserPrincipal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import { DocsError } from '../errors';

function requireSiteOwner(actor: UserPrincipal) {
  if (!isOwnerRole(actor.role)) throw new DocsError('forbidden', 'Only the site owner can manage group synchronization');
}

export async function getOidcSyncOverview(actor: UserPrincipal) {
  requireSiteOwner(actor);
  const db = await ensureDbReady();
  const config = getOidcConfig();
  const events = await db
    .select({
      id: schema.auditEvents.id,
      createdAt: schema.auditEvents.createdAt,
      userId: schema.auditEvents.targetId,
      metadata: schema.auditEvents.metadata,
      userName: schema.user.name,
      spaceSlug: schema.spaces.slug,
    })
    .from(schema.auditEvents)
    .innerJoin(schema.spaces, eq(schema.auditEvents.spaceId, schema.spaces.id))
    .leftJoin(schema.user, eq(schema.auditEvents.targetId, schema.user.id))
    .where(eq(schema.auditEvents.eventType, 'member.revoked'))
    .orderBy(desc(schema.auditEvents.createdAt))
    .limit(200);
  return {
    configured: config !== null,
    mappings: config?.groupSpaceRoles ?? [],
    revocations: events.map((event) => ({
      id: event.id,
      createdAt: event.createdAt.toISOString(),
      userId: event.userId ?? '',
      userName: event.userName ?? '',
      spaceSlug: event.spaceSlug,
      role: String(event.metadata?.role ?? ''),
      groups: Array.isArray(event.metadata?.groups) ? event.metadata.groups.map(String) : [],
    })),
  };
}

export interface OidcSyncRequest {
  dryRun: boolean;
  /** Dry run only: a mapping to try before putting it in the environment. */
  mapping?: string;
  userId?: string;
  /** Dry run only: pretend this user's next login carries these groups. */
  groups?: string[];
}

/**
 * Reconciles every single sign-on account against the groups of its last login. A dry run
 * returns the same differences without writing anything.
 */
export async function runOidcSync(actor: UserPrincipal, input: OidcSyncRequest) {
  requireSiteOwner(actor);
  const config = getOidcConfig();
  if (!config) throw new DocsError('bad_request', 'OIDC is not configured');
  if (!input.dryRun && (input.mapping !== undefined || input.groups !== undefined)) {
    throw new DocsError('bad_request', 'A proposed mapping or group list can only be previewed');
  }
  if (input.groups !== undefined && !input.userId) throw new DocsError('bad_request', '"groups" needs a "userId"');
  let mappings = config.groupSpaceRoles;
  if (input.mapping !== undefined) {
    try {
      mappings = parseGroupSpaceRoles(input.mapping);
    } catch {
      throw new DocsError('bad_request', 'Mapping entries must look like group=space:viewer|editor|admin');
    }
  }

  const db = await ensureDbReady();
  const linked = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .where(eq(schema.account.providerId, config.providerId));
  const ledger = await db.select({ userId: schema.oidcGroupMemberships.userId }).from(schema.oidcGroupMemberships);
  const ids = [...new Set([...linked, ...ledger].map((row) => row.userId))].filter(
    (id) => !input.userId || id === input.userId,
  );
  const users = ids.length
    ? await db
        .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email, groups: schema.user.oidcGroups })
        .from(schema.user)
        .where(and(inArray(schema.user.id, ids), isNull(schema.user.disabledAt)))
    : [];
  const keys = await db
    .select({ id: schema.apiKeys.id, name: schema.apiKeys.name, userId: schema.apiKeys.userId, spaceIds: schema.apiKeys.spaceIds })
    .from(schema.apiKeys)
    .where(isNull(schema.apiKeys.revokedAt));

  const changes: Array<
    Omit<OidcSyncChange, 'spaceId'> & { userId: string; userName: string; email: string; affectedKeys: { id: string; name: string }[] }
  > = [];
  for (const user of users) {
    const groups = extractOidcGroups(input.groups ?? user.groups);
    const planned = input.dryRun
      ? (await planOidcSync(db, user.id, groups, mappings)).changes
      : await syncOidcGroupMemberships(db, user.id, groups, config);
    for (const { spaceId, ...change } of planned) {
      const reduces = change.change === 'revoke' || change.change === 'update';
      changes.push({
        ...change,
        userId: user.id,
        userName: user.name,
        email: user.email,
        affectedKeys: reduces
          ? keys.filter((key) => key.userId === user.id && key.spaceIds.includes(spaceId)).map(({ id, name }) => ({ id, name }))
          : [],
      });
    }
  }
  return { dryRun: input.dryRun, changes };
}

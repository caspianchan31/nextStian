import { and, eq, isNull, sql } from 'drizzle-orm';
import { DEFAULT_SPACE_SLUG } from '../docs/paths';
import { documents, spaceMemberGrants, spaceStats, spaces, user, type SpaceRow } from './schema';
import type { AppDb } from './types';

export { DEFAULT_SPACE_SLUG };
export const DEFAULT_SPACE_ID = 'space_main' as const;
export const DEFAULT_SPACE_NAME = 'Main' as const;
export const DEFAULT_SPACE_DESCRIPTION = 'Default public documentation space';

export type PostSeedHook = (db: AppDb, defaultSpace: SpaceRow) => Promise<void>;

const globalHooks = globalThis as typeof globalThis & {
  __nextstianPostSeedHooks?: Map<string, PostSeedHook>;
};

const postSeedHooks = (globalHooks.__nextstianPostSeedHooks ??= new Map<string, PostSeedHook>());

/**
 * Registers an optional idempotent hook invoked once after `ensureDefaultSpace()`
 * during `ensureDbReady()` (e.g. Wave 2C empty-DB starter docs import).
 */
export function registerPostSeedHook(name: string, hook: PostSeedHook): void {
  postSeedHooks.set(name, hook);
}

export function getPostSeedHooks(): readonly PostSeedHook[] {
  return [...postSeedHooks.values()];
}

export function getPostSeedHookEntries(): ReadonlyArray<[string, PostSeedHook]> {
  return [...postSeedHooks.entries()];
}

export async function getDefaultSpace(db?: AppDb): Promise<SpaceRow | null> {
  const activeDb = db ?? (await import('./index')).getDb();
  const rows = await activeDb
    .select()
    .from(spaces)
    .where(eq(spaces.slug, DEFAULT_SPACE_SLUG))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Idempotently creates the default `main` space (`visibility = 'public'`)
 * and its `space_stats` row. Safe under concurrent startup calls.
 */
export async function ensureDefaultSpace(db?: AppDb): Promise<SpaceRow> {
  const activeDb = db ?? (await import('./index')).getDb();

  await activeDb
    .insert(spaces)
    .values({
      id: DEFAULT_SPACE_ID,
      slug: DEFAULT_SPACE_SLUG,
      name: DEFAULT_SPACE_NAME,
      description: DEFAULT_SPACE_DESCRIPTION,
      visibility: 'public',
      version: 1,
    })
    .onConflictDoNothing({ target: spaces.slug });

  const space = await getDefaultSpace(activeDb);
  if (!space) {
    throw new Error(`Failed to ensure default space "${DEFAULT_SPACE_SLUG}"`);
  }

  await activeDb
    .insert(spaceStats)
    .values({
      spaceId: space.id,
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    })
    .onConflictDoNothing({ target: spaceStats.spaceId });

  const owners = await activeDb
    .select({ id: user.id })
    .from(user)
    .where(eq(user.role, 'owner'));
  if (owners.length > 0) {
    await activeDb
      .insert(spaceMemberGrants)
      .values(
        owners.map((owner) => ({
          spaceId: space.id,
          userId: owner.id,
          role: 'owner' as const,
        })),
      )
      .onConflictDoNothing({ target: [spaceMemberGrants.spaceId, spaceMemberGrants.userId] });
  }

  return space;
}

/**
 * Checks whether a space (default: `space_main`) already has at least one live document.
 * Useful for empty-DB starter content seeding in import pipelines.
 */
export async function hasAnyDocuments(db?: AppDb, spaceId: string = DEFAULT_SPACE_ID): Promise<boolean> {
  const activeDb = db ?? (await import('./index')).getDb();
  const rows = await activeDb
    .select({ count: sql<number>`count(*)::int` })
    .from(documents)
    .where(and(eq(documents.spaceId, spaceId), isNull(documents.deletedAt)));
  return (rows[0]?.count ?? 0) > 0;
}

import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import {
  canManageSpace,
  createUserPrincipal,
  isValidUserRole,
  type UserPrincipal,
} from '../auth/types';
import { ensureDbReady, schema, type AppDb } from '../db';
import { getMemberRole, restoreRevision } from '../docs/service';
import { DocsError } from '../errors';
import { updateSpace } from '../spaces/service';

export interface BlockEditorRollbackOptions {
  space: string;
  restorePages?: boolean;
  dryRun?: boolean;
  actorEmail?: string;
}

export interface BlockEditorRollbackPage {
  documentId: string;
  path: string;
  status: 'listed' | 'would_restore' | 'restored' | 'skipped' | 'failed';
  currentVersion?: number;
  /** Version before the run of block saves that ends at the current version. */
  targetVersion?: number;
  newVersion?: number;
  reason?: string;
}

export interface BlockEditorRollbackReport {
  space: string;
  actor: string;
  dryRun: boolean;
  wasEnabled: boolean;
  pages: BlockEditorRollbackPage[];
}

/** The first site owner, or the named account. Space and page checks still apply to it. */
async function loadActor(db: AppDb, email?: string): Promise<UserPrincipal> {
  const [row] = await db
    .select()
    .from(schema.user)
    .where(
      and(
        email
          ? eq(schema.user.email, email.trim().toLowerCase())
          : eq(schema.user.role, 'owner'),
        isNull(schema.user.disabledAt),
      ),
    )
    .orderBy(asc(schema.user.createdAt))
    .limit(1);
  if (!row) {
    throw new DocsError(
      'not_found',
      email ? `No active user with email ${email}` : 'No active site owner found',
    );
  }
  return createUserPrincipal({
    id: row.id,
    email: row.email,
    name: row.name,
    role: isValidUserRole(row.role) ? row.role : 'member',
  });
}

/**
 * The history of each page that block saves wrote to, newest first, marking those saves. Read from
 * the history itself, because audit events are deleted once they pass the retention period.
 * Merged autosaves leave gaps in the version numbers, so the rows are walked, not the numbers.
 */
async function loadBlockSaves(db: AppDb, spaceId: string) {
  const rows = await db
    .select({
      documentId: schema.revisions.documentId,
      version: schema.revisions.version,
      blockSaved: schema.revisions.blockSaved,
    })
    .from(schema.revisions)
    .where(eq(schema.revisions.spaceId, spaceId))
    .orderBy(desc(schema.revisions.version));
  const pages = new Map<string, Array<{ version: number; blockSaved: boolean }>>();
  for (const { documentId, version, blockSaved } of rows) {
    const history = pages.get(documentId) ?? [];
    history.push({ version, blockSaved });
    pages.set(documentId, history);
  }
  return [...pages].filter(([, history]) => history.some((item) => item.blockSaved));
}

/** The version before the run of block saves that ends at `current`; `current` when there is none. */
export function versionBeforeBlockSaves(
  history: ReadonlyArray<{ version: number; blockSaved: boolean }>,
  current: number,
): number {
  const older = history.filter((item) => item.version <= current);
  if (older[0]?.version !== current || !older[0].blockSaved) return current;
  return older.find((item) => !item.blockSaved)?.version ?? 0;
}

/**
 * Turns block editing off for a space and reports the pages it saved. With `restorePages`, a page
 * whose latest versions are all block saves goes back to the version before them, as a new
 * revision. A page changed any other way since is left alone so those edits survive.
 */
export async function rollbackBlockEditor(
  options: BlockEditorRollbackOptions,
): Promise<BlockEditorRollbackReport> {
  const db = await ensureDbReady();
  const actor = await loadActor(db, options.actorEmail);
  const slug = options.space.trim().toLowerCase();
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.slug, slug)).limit(1);
  if (!space) throw new DocsError('not_found', `Space "${options.space}" not found`);
  if (!canManageSpace(actor, await getMemberRole(db, space.id, actor.userId))) {
    throw new DocsError('forbidden', `${actor.email} cannot manage space "${slug}"`);
  }

  const dryRun = options.dryRun === true;
  /* Off first: a save in flight holds the space lock, so the list below is complete. */
  if (!dryRun && space.blockEditor) await updateSpace(actor, slug, { blockEditor: false });

  const pages: BlockEditorRollbackPage[] = [];
  for (const [documentId, history] of await loadBlockSaves(db, space.id)) {
    const [doc] = await db
      .select({
        path: schema.documents.path,
        version: schema.documents.version,
        deletedAt: schema.documents.deletedAt,
      })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), eq(schema.documents.id, documentId)))
      .limit(1);
    if (!doc || doc.deletedAt) {
      pages.push({ documentId, path: doc?.path ?? documentId, status: 'skipped', reason: 'page is deleted' });
      continue;
    }

    const targetVersion = versionBeforeBlockSaves(history, doc.version);
    const page = { documentId, path: doc.path, currentVersion: doc.version };
    if (targetVersion === doc.version) {
      pages.push({
        ...page,
        status: options.restorePages ? 'skipped' : 'listed',
        reason: 'latest version is not a block save',
      });
    } else if (!options.restorePages) {
      pages.push({ ...page, targetVersion, status: 'listed' });
    } else if (dryRun) {
      pages.push({ ...page, targetVersion, status: 'would_restore' });
    } else {
      try {
        const restored = await restoreRevision(actor, {
          path: doc.path,
          space: slug,
          version: targetVersion,
          expectedVersion: doc.version,
        });
        pages.push({ ...page, targetVersion, status: 'restored', newVersion: restored.version });
      } catch (error) {
        pages.push({
          ...page,
          targetVersion,
          status: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  pages.sort((a, b) => a.path.localeCompare(b.path));

  return { space: slug, actor: actor.email, dryRun, wasEnabled: space.blockEditor, pages };
}

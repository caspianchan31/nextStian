import { and, eq, isNull } from 'drizzle-orm';
import type { Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import { assertPageAccess } from '../docs/page-permissions';
import {
  NOT_FOUND_MESSAGE,
  readDoc,
  resolveAuthorizedSpaceWithRole,
  summaries,
  type DocContent,
} from '../docs/service';
import { DocsError } from '../errors';
import { getExtensions } from './registry';
import { describeFailure, runWithTimeout } from './run';
import type { PageAction, PageActionResult } from './types';

export const PAGE_ACTION_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 500;
const MAX_URL_LENGTH = 2048;

export type PageActionInfo = Pick<PageAction, 'id' | 'label' | 'requires'>;

/** The page as the principal may read it. Missing and hidden pages give the same 404. */
async function readPage(principal: Principal, pageId: string, spaceSlug: string): Promise<DocContent> {
  const summary = (await summaries(principal, '', spaceSlug)).find((page) => page.docId === pageId);
  if (!summary) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  const page = await readDoc(principal, summary.path, spaceSlug);
  if (page.docId !== pageId) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  return page;
}

/** Applies the checks of a REST page write, without writing. */
async function assertCanEdit(principal: Principal, page: DocContent): Promise<void> {
  if (principal.kind === 'api_key' && principal.writeMode === 'propose') {
    throw new DocsError('forbidden', 'Propose-only API keys cannot run write actions');
  }
  const db = await ensureDbReady();
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, page.spaceSlug, 'write');
  const [row] = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      accessMode: schema.documents.accessMode,
    })
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.id, page.docId),
        eq(schema.documents.spaceId, space.id),
        isNull(schema.documents.deletedAt),
      ),
    )
    .limit(1);
  if (!row) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  await assertPageAccess(db, principal, space, memberRole, row, 'edit', page.path);
}

/** Actions the principal may run on this page. Anonymous callers cannot run any. */
export async function listPageActions(
  principal: Principal,
  pageId: string,
  spaceSlug: string,
): Promise<PageActionInfo[]> {
  const page = await readPage(principal, pageId, spaceSlug);
  if (principal.kind === 'anonymous') return [];
  const actions = getExtensions().pageActions;
  const canEdit =
    actions.some((action) => action.requires !== 'read') &&
    (await assertCanEdit(principal, page).then(
      () => true,
      (error: unknown) => {
        if (error instanceof DocsError) return false;
        throw error;
      },
    ));
  return actions
    .filter((action) => action.requires === 'read' || canEdit)
    .map(({ id, label, requires }) => ({ id, label, requires }));
}

function cleanResult(result: PageActionResult | void): PageActionResult {
  const { message, url } = (result ?? {}) as PageActionResult;
  const clean: PageActionResult = {};
  if (typeof message === 'string') {
    clean.message = message.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, MAX_MESSAGE_LENGTH);
  }
  if (typeof url === 'string' && url.length <= MAX_URL_LENGTH && URL.canParse(url)) {
    const { protocol, username, password, href } = new URL(url);
    if ((protocol === 'http:' || protocol === 'https:') && !username && !password) {
      clean.url = href;
    }
  }
  return clean;
}

export async function runPageAction(
  principal: Principal,
  pageId: string,
  spaceSlug: string,
  actionId: string,
): Promise<PageActionResult> {
  if (principal.kind === 'anonymous') throw new DocsError('unauthorized', 'Authentication required');
  const page = await readPage(principal, pageId, spaceSlug);
  const action = getExtensions().pageActions.find((candidate) => candidate.id === actionId);
  if (!action) throw new DocsError('not_found', 'Page action not found');
  if (action.requires !== 'read') await assertCanEdit(principal, page);

  try {
    const result = await runWithTimeout(PAGE_ACTION_TIMEOUT_MS, (signal) =>
      action.run({
        page: {
          pageId: page.docId,
          spaceSlug: page.spaceSlug,
          path: page.path,
          title: page.title,
          url: page.url,
          version: page.version,
          content: page.content,
        },
        actor: { type: principal.actor.type, name: principal.actor.name },
        signal,
      }),
    );
    return cleanResult(result);
  } catch (error) {
    throw new Error(`Page action "${action.id}" failed: ${describeFailure(error)}`);
  }
}

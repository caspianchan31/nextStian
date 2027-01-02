import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import * as assets from '../assets/service';
import { sanitizeErrorForLog } from '../auth/guard';
import { hasScope, type Principal } from '../auth/types';
import { DocsError } from '../errors';
import {
  DEFAULT_SPACE_SLUG,
  isWithinPrefixes,
  normalizeFolderPath,
  normalizeSpaceSlug,
  parseSpaceFolderPath,
} from '../docs/paths';
import { countToolCall } from '../docs/revisions';
import * as docs from '../docs/service';
import {
  buildSource,
  createLlms,
  getSourceMeta,
  listReadableSpaces,
  searchServer,
  searchIndexedPages,
  serveLlmsText,
  usesSearchIndex,
} from '../docs/source';
import { assertNoNul } from '../docs/validate';
import { proposalNote, requestDirectWrite } from '../docs/direct-write-requests';
import * as proposals from '../proposals/service';
import { instrumentMcpServer, instrumentSearch } from '../telemetry/instrument';
import { citationUrl } from '../search/query';
import { registerDocPrompts } from './prompts';
import { registerDocResources } from './resources';
import { PLATFORM_RELEASE } from '../platform/contract';

const ok = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});

async function run(
  task: (onSpace: (spaceId: string) => void) => Promise<unknown>,
): Promise<CallToolResult> {
  const targetSpaceIds = new Set<string>();
  try {
    const result = await task((spaceId) => {
      targetSpaceIds.add(spaceId);
    });
    for (const spaceId of targetSpaceIds) {
      await countToolCall(spaceId);
    }
    return ok(result);
  } catch (error) {
    if (error instanceof DocsError) return { ...ok(error.toJSON()), isError: true };
    console.error('MCP tool failed:', sanitizeErrorForLog(error));
    return { ...ok({ error: 'internal_error', message: 'The tool failed, see the server log' }), isError: true };
  }
}

const path = z
  .string()
  .describe(
    'Document path. When "space" is provided, pass a pure space-relative path (e.g. "index.mdx", "mcp/overview.mdx", "guide/intro.mdx") and do NOT repeat the "<space>/" prefix. Without "space", you may pass "<space>/<path>" or a main-space path.',
  );
const optionalSpace = z
  .string()
  .optional()
  .describe(
    'Optional target space slug (defaults to "main" for single-document tools). When provided, "path", "folder", and "pathPrefix" are treated strictly as paths relative to this space (do NOT repeat the "<space>/" prefix).',
  );
const version = z.number().int().positive();
const optionalVersion = version.optional().describe('Reject the write if the document is no longer at this version');
const optionalFolderVersion = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Reject the reorder if folder metadata is no longer at this version');

async function search(
  principal: Principal,
  query: string,
  pathPrefix: string | undefined,
  space: string | undefined,
  limit: number,
  onSpace?: (spaceId: string) => void,
) {
  if (!hasScope(principal, 'read')) throw new DocsError('forbidden', 'This key lacks the "read" scope');
  assertNoNul(query, 'Search query');
  assertNoNul(pathPrefix, 'Path prefix');
  assertNoNul(space, 'Space');

  const cleanedPrefix = pathPrefix?.replace(/\/?\*+$/, '').trim();
  const trimmedSpace = space?.trim();

  let targetSpaces: Array<{ slug: string; folder: string }>;
  if (trimmedSpace) {
    const normalizedSpace = normalizeSpaceSlug(trimmedSpace);
    const folder = cleanedPrefix ? normalizeFolderPath(cleanedPrefix) : '';
    targetSpaces = [{ slug: normalizedSpace, folder }];
  } else if (cleanedPrefix) {
    const visibleSpaces = await docs.listVisibleSpaceSlugs(principal);
    const visibleSet = new Set(visibleSpaces.map((slug) => slug.toLowerCase()));
    const firstSegment = cleanedPrefix.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ?? '';
    if (firstSegment && visibleSet.has(firstSegment)) {
      const parsed = parseSpaceFolderPath(cleanedPrefix, visibleSpaces);
      targetSpaces = [{ slug: parsed.spaceSlug, folder: parsed.folder }];
    } else {
      const readableSpaces = await listReadableSpaces(principal);
      const folder = normalizeFolderPath(cleanedPrefix);
      targetSpaces = readableSpaces.map((s) => ({ slug: s.slug, folder }));
    }
  } else {
    const readableSpaces = await listReadableSpaces(principal);
    targetSpaces = readableSpaces.map((s) => ({ slug: s.slug, folder: '' }));
  }

  const hits: Array<{
    space: string;
    path: string;
    url: string;
    version: number;
    anchor?: string;
    type: string;
    text: string;
    pageId: string;
    citationUrl: string;
  }> = [];

  const builtSpaceIds: string[] = [];
  const indexed =
    usesSearchIndex(query) && targetSpaces.length > 0
      ? await searchIndexedPages(principal, query, targetSpaces, { limit, onePerUrl: false })
      : null;
  if (indexed) {
    builtSpaceIds.push(...indexed.spaceIds);
    for (const result of indexed.hits) {
      const [baseUrl, anchor] = result.url.split('#');
      const page = indexed.pages.get(baseUrl)!;
      hits.push({
        space: page.spaceSlug,
        path: page.path,
        url: page.url,
        version: page.version,
        anchor,
        type: result.type,
        text: result.content,
        pageId: result.pageId,
        citationUrl: result.citationUrl,
      });
    }
  }
  for (const target of indexed ? [] : targetSpaces) {
    const source = await buildSource(principal, target.slug);
    const meta = getSourceMeta(source);
    if (meta?.spaceId) builtSpaceIds.push(meta.spaceId);
    const pages = new Map(source.getPages().map((page) => [page.url, page.data.summary]));
    const results = await searchServer(source).search(query, { limit: Math.max(limit, 30) });
    for (const result of results) {
      const [baseUrl, anchor] = result.url.split('#');
      const page = pages.get(baseUrl);
      if (!page || !isWithinPrefixes(page.path, [target.folder])) continue;
      hits.push({
        space: page.spaceSlug,
        path: page.path,
        url: page.url,
        version: page.version,
        anchor,
        type: result.type,
        text: result.content,
        pageId: page.docId!,
        citationUrl: citationUrl(page.docId!, page.version, anchor),
      });
    }
  }

  // Only attribute MCP call count when search targeted a single authorized space;
  // multi-space enumeration must never pollute `space_main`'s call counter.
  if (builtSpaceIds.length === 1) {
    onSpace?.(builtSpaceIds[0]);
  }

  return { query, hits: hits.slice(0, limit) };
}

/**
 * Resolves a `get_page` URL (canonical `/docs/<space>/...` or legacy v0.1 `/docs` / `/docs/<slug>`)
 * using only spaces visible to `principal` so hidden spaces never leak via side channels.
 */
async function resolveGetPageTarget(
  principal: Principal,
  rawUrl: string,
  explicitSpace?: string,
): Promise<{ spaceSlug: string; canonicalPath: string; isMd: boolean } | null> {
  const pathname = rawUrl.trim().replace(/[?#].*$/, '').replace(/\/+$/, '') || '/';
  const trimmedSpace = explicitSpace?.trim();
  const normalizedExplicit = trimmedSpace ? normalizeSpaceSlug(trimmedSpace) : undefined;
  const fallbackSpace = normalizedExplicit ?? DEFAULT_SPACE_SLUG;

  if (pathname === '/docs') {
    return { spaceSlug: fallbackSpace, canonicalPath: `/docs/${fallbackSpace}`, isMd: false };
  }
  if (pathname === '/docs.md') {
    return { spaceSlug: fallbackSpace, canonicalPath: `/docs/${fallbackSpace}.md`, isMd: true };
  }
  if (!pathname.startsWith('/docs/')) {
    return null;
  }

  const rest = pathname.slice('/docs/'.length);
  if (!rest) {
    return { spaceSlug: fallbackSpace, canonicalPath: `/docs/${fallbackSpace}`, isMd: false };
  }

  const isMd = rest.toLowerCase().endsWith('.md');
  const bare = isMd ? rest.slice(0, -3) : rest;
  const segments = bare.split('/').filter(Boolean);
  if (segments.length === 0) {
    return {
      spaceSlug: fallbackSpace,
      canonicalPath: `/docs/${fallbackSpace}${isMd ? '.md' : ''}`,
      isMd,
    };
  }

  if (normalizedExplicit) {
    const docSegments =
      segments[0].toLowerCase() === normalizedExplicit ? segments.slice(1) : segments;
    const canonicalPath = `${['/docs', normalizedExplicit, ...docSegments].join('/')}${isMd ? '.md' : ''}`;
    return { spaceSlug: normalizedExplicit, canonicalPath, isMd };
  }

  const visibleSpaces = await docs.listVisibleSpaceSlugs(principal);
  const visibleSet = new Set(visibleSpaces.map((slug) => slug.toLowerCase()));
  const firstLower = segments[0].toLowerCase();

  if (visibleSet.has(firstLower)) {
    const docSegments = segments.slice(1);
    const canonicalPath = `${['/docs', firstLower, ...docSegments].join('/')}${isMd ? '.md' : ''}`;
    return { spaceSlug: firstLower, canonicalPath, isMd };
  }

  const canonicalPath = `${['/docs', DEFAULT_SPACE_SLUG, ...segments].join('/')}${isMd ? '.md' : ''}`;
  return { spaceSlug: DEFAULT_SPACE_SLUG, canonicalPath, isMd };
}

/** A server instance bound to one authenticated principal; built fresh for every request. */
export function createDocsMcpServer(principal: Principal) {
  /** A write receipt that became a proposal says why and what the user can change. */
  const explainProposal = async <T extends object>(result: T): Promise<T | (T & { note: string })> => {
    const proposed = (result as { proposed?: unknown }).proposed === true || (result as { mode?: unknown }).mode === 'propose';
    if (!proposed) return result;
    const note = await proposalNote(principal);
    return note ? { ...result, note } : result;
  };
  const mcp = new McpServer(
    { name: 'nextstian', version: PLATFORM_RELEASE },
    {
      instructions:
        'Read with get_tree, get_doc_outline and read_section (or nextstian://<space>/<path> resources). Path rules: (1) When "space" is provided, pass a pure space-relative path (e.g. "index.mdx", "mcp/overview.mdx", "guide/intro.mdx") and do NOT repeat the "<space>/" prefix. (2) When "space" is omitted on write operations, bare nested paths do not guess-create new top-level folders in "main"; pass "space" explicitly or prefix with "main/...". Before patch_section, read the current version and pass it as expectedVersion; on version_conflict read again and retry. Use batch_write for atomic multi-document writes (1-20 operations). Content is GFM Markdown plus the Fumadocs components Callout, Cards, Card, Steps, Step, Tabs, Tab, Accordions, Accordion and <OpenAPI /> (or ```openapi fenced blocks for inline OpenAPI specs) with quoted string attributes only.',
    },
  );
  instrumentMcpServer(mcp);

  if (hasScope(principal, 'read')) {
    registerDocResources(mcp, principal);
    registerDocPrompts(mcp, principal);

    mcp.registerTool(
      'list_pages',
      {
        title: 'List Pages',
        description: 'List all docs pages with their pathnames (URLs) across authorized spaces or a specific space',
        inputSchema: z.object({ space: optionalSpace }),
      },
      async ({ space }) => {
        try {
          assertNoNul(space, 'Space');
          const trimmedSpace = space?.trim() || undefined;
          if (trimmedSpace) {
            const source = await buildSource(principal, trimmedSpace);
            const response = await createLlms(() => Promise.resolve(source)).serve('/llms.txt');
            const text = response ? await response.text() : '';
            const meta = getSourceMeta(source);
            if (meta?.spaceId) await countToolCall(meta.spaceId);
            return { content: [{ type: 'text', text }] };
          }
          const readableSpaces = await listReadableSpaces(principal);
          const response = await serveLlmsText(principal, 'index');
          const text = await response.text();
          if (readableSpaces.length === 1) {
            await countToolCall(readableSpaces[0].id);
          }
          return {
            content: [{ type: 'text', text }],
          };
        } catch (error) {
          if (error instanceof DocsError) return { ...ok(error.toJSON()), isError: true };
          console.error('MCP tool failed:', sanitizeErrorForLog(error));
          return {
            ...ok({ error: 'internal_error', message: 'The tool failed, see the server log' }),
            isError: true,
          };
        }
      },
    );

    mcp.registerTool(
      'get_page',
      {
        title: 'Get Page',
        description: 'Get the Markdown content of a docs page by its pathname (URL)',
        inputSchema: z.object({ url: z.string(), space: optionalSpace }),
      },
      async ({ url, space }) => {
        try {
          assertNoNul(url, 'URL');
          assertNoNul(space, 'Space');
          const resolved = await resolveGetPageTarget(principal, url, space);
          if (!resolved) {
            throw new DocsError('not_found', docs.NOT_FOUND_MESSAGE);
          }
          const loader = await buildSource(principal, resolved.spaceSlug);
          const llms = createLlms(() => Promise.resolve(loader));
          const page = loader.getPageByUrl(resolved.canonicalPath);
          const text = page
            ? await llms.page(page)
            : resolved.isMd
              ? await (await llms.serve(resolved.canonicalPath))?.text()
              : undefined;
          if (text === undefined) {
            throw new DocsError('not_found', docs.NOT_FOUND_MESSAGE);
          }
          const meta = getSourceMeta(loader);
          if (meta?.spaceId) await countToolCall(meta.spaceId);
          return { content: [{ type: 'text', text }] };
        } catch (error) {
          if (error instanceof DocsError) return { ...ok(error.toJSON()), isError: true };
          console.error('MCP tool failed:', sanitizeErrorForLog(error));
          return {
            ...ok({ error: 'internal_error', message: 'The tool failed, see the server log' }),
            isError: true,
          };
        }
      },
    );
  }

  mcp.registerTool(
    'get_tree',
    {
      description: 'The document tree with titles and versions, limited to the spaces and paths this key may access',
      inputSchema: z.object({
        folder: z
          .string()
          .optional()
          .describe('Optional folder path; when "space" is provided, pass a space-relative folder without repeating "<space>/"'),
        space: optionalSpace,
      }),
    },
    async ({ folder, space }) =>
      run(async (onSpace) => ({
        tree: await docs.getTree(principal, folder, space, { onAuthorizedSpace: onSpace }),
      })),
  );
  mcp.registerTool(
    'get_doc_outline',
    {
      description: 'Headings of a document with their ids and the current version',
      inputSchema: z.object({ path, space: optionalSpace }),
    },
    async (args) =>
      run((onSpace) => docs.getOutline(principal, args.path, args.space, { onAuthorizedSpace: onSpace })),
  );
  mcp.registerTool(
    'read_doc',
    {
      description: 'Full source of a document, including frontmatter, and its version',
      inputSchema: z.object({ path, space: optionalSpace }),
    },
    async (args) =>
      run((onSpace) => docs.readDoc(principal, args.path, args.space, { onAuthorizedSpace: onSpace })),
  );
  mcp.registerTool(
    'read_section',
    {
      description: 'Text of one section, subsections included',
      inputSchema: z.object({
        path,
        heading: z.string().describe('Heading id or exact title'),
        space: optionalSpace,
      }),
    },
    async (args) =>
      run((onSpace) =>
        docs.readSection(principal, args.path, args.heading, args.space, { onAuthorizedSpace: onSpace }),
      ),
  );
  mcp.registerTool(
    'search_docs',
    {
      description:
        'Full text search over the documents this key may read across authorized spaces. Each hit has a citationUrl that pins the page ID and version and keeps working after renames and moves.',
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        pathPrefix: z
          .string()
          .optional()
          .describe('Optional folder prefix; when "space" is provided, pass a space-relative folder without repeating "<space>/"'),
        space: optionalSpace,
        limit: z.number().int().min(1).max(30).default(10),
      }),
    },
    async (args) =>
      run((onSpace) =>
        instrumentSearch(
          'mcp',
          () => search(principal, args.query, args.pathPrefix, args.space, args.limit, onSpace),
          (result) => result.hits.length,
        ),
      ),
  );
  mcp.registerTool(
    'create_doc',
    {
      description:
        'Create a page. Prefer passing only title, content and (for a child page) parentId; the server builds a free .mdx path and returns it with url, title and generatedPath. Pass path only to choose the file yourself; then it fails if a document already exists there, and without parentId a page named after its directory (guides.mdx for guides/x.mdx) becomes the parent if you can edit it. Fails if MCP writes are disabled.',
      inputSchema: z.object({
        path: path.optional(),
        space: optionalSpace,
        parentId: z.string().trim().min(1).optional().describe('docId of the parent page'),
        title: z.string().optional().describe('Required unless content starts with frontmatter'),
        description: z.string().optional(),
        content: z.string(),
      }),
    },
    async (args) =>
      run(async (onSpace) =>
        explainProposal(await docs.createDoc(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
      ),
  );
  mcp.registerTool(
    'patch_section',
    {
      description:
        'Change the text under one heading. The heading line is kept; subsections are part of the section. With a propose-mode key each call files one proposal; you may file several for different sections of the same page, even while earlier ones are pending, and each still merges after another is approved as long as its own section is unchanged.',
      inputSchema: z.object({
        path,
        space: optionalSpace,
        heading: z.string().describe('Heading id or exact title'),
        content: z.string(),
        mode: z.enum(['replace', 'append', 'prepend']).default('replace'),
        expectedVersion: version.describe('The version you read; the write is rejected if it has changed'),
      }),
    },
    async (args) =>
      run(async (onSpace) =>
        explainProposal(await docs.patchSection(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
      ),
  );
  mcp.registerTool(
    'replace_doc',
    {
      description: 'Replace a whole document, frontmatter included, at the version you read',
      inputSchema: z.object({
        path,
        space: optionalSpace,
        content: z.string(),
        expectedVersion: version,
        summary: z.string().optional(),
      }),
    },
    async (args) =>
      run(async (onSpace) =>
        explainProposal(await docs.replaceDoc(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
      ),
  );
  mcp.registerTool(
    'update_frontmatter',
    {
      description: 'Set frontmatter fields; a null value removes the field',
      inputSchema: z.object({
        path,
        space: optionalSpace,
        set: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())])),
        expectedVersion: optionalVersion,
      }),
    },
    async (args) =>
      run(async (onSpace) =>
        explainProposal(await docs.updateFrontmatter(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
      ),
  );
  const frontmatterValue = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.string()),
  ]);
  const batchCreateFields = {
    space: optionalSpace,
    path,
    title: z.string().optional().describe('Required unless content starts with frontmatter'),
    description: z.string().optional(),
    content: z.string(),
    summary: z.string().max(240).optional(),
  };
  const batchReplaceFields = {
    space: optionalSpace,
    path,
    content: z.string(),
    expectedVersion: version.describe('The version you read; required for atomic batch updates'),
    summary: z.string().max(240).optional(),
  };
  mcp.registerTool(
    'batch_write',
    {
      description:
        'Atomically apply 1 to 20 document content writes (create_doc/create, patch_section, replace_doc/replace, update_frontmatter) in a single database transaction. Any validation, permission, prefix, or expectedVersion failure rolls back the entire batch. With a propose-mode key a batch may target each document once; edit more sections of the same page with separate patch_section calls.',
      inputSchema: z.object({
        space: optionalSpace,
        atomic: z.literal(true).optional(),
        summary: z.string().max(240).optional(),
        operations: z
          .array(
            z.discriminatedUnion('action', [
              z.object({ action: z.literal('create_doc'), ...batchCreateFields }),
              z.object({ action: z.literal('create'), ...batchCreateFields }),
              z.object({
                action: z.literal('patch_section'),
                space: optionalSpace,
                path,
                heading: z.string().describe('Heading id or exact title'),
                content: z.string(),
                mode: z.enum(['replace', 'append', 'prepend']).optional().default('replace'),
                expectedVersion: version.describe('The version you read; required for atomic batch updates'),
                summary: z.string().max(240).optional(),
              }),
              z.object({ action: z.literal('replace_doc'), ...batchReplaceFields }),
              z.object({ action: z.literal('replace'), ...batchReplaceFields }),
              z.object({
                action: z.literal('update_frontmatter'),
                space: optionalSpace,
                path,
                set: z.record(z.string(), frontmatterValue).optional(),
                unset: z.array(z.string()).optional(),
                expectedVersion: version.describe('The version you read; required for atomic batch updates'),
                summary: z.string().max(240).optional(),
              }),
            ]),
          )
          .min(1)
          .max(docs.MAX_BATCH_WRITE_OPS),
      }),
    },
    async (args) =>
      run(async (onSpace) => {
        const result = await docs.batchWriteDocs(principal, args, {
          viaMcp: true,
          onAuthorizedSpace: onSpace,
        });
        if (result.mode === 'propose') {
          return explainProposal({
            mode: result.mode,
            count: result.count,
            proposalIds: result.proposalIds,
            results: result.results,
          });
        }
        return {
          mode: result.mode,
          count: result.count,
          results: result.results,
        };
      }),
  );
  mcp.registerTool(
    'request_direct_write',
    {
      description:
        'Ask the user to let this proposal-mode API key or app authorization write one folder or one page directly. Pass "space", then exactly one of "folder" (space-relative, not the whole space) or "path" (a page), and a short "reason" the user will read. The user approves it in the NextStian inbox or on /keys for 1, 7 or 30 days. Until then writes there stay proposals. Call again with the same folder or page to see its status: pending, approved (with expiresAt), or an error if it was rejected in the last 24 hours. Approval covers create_doc, replace_doc, patch_section, update_frontmatter and batch_write (every operation must be covered); moving, reordering, deleting and restoring still need a direct-write credential. It never widens what the credential may reach. Not available to apps authorized with write_mode=propose.',
      inputSchema: z.object({
        space: optionalSpace,
        folder: z
          .string()
          .optional()
          .describe('Folder relative to "space", e.g. "guides/api". Subfolders are included'),
        path: path.optional().describe('A page path; the approval follows the page if its link changes'),
        reason: z.string().min(1).max(500).describe('Why direct writes help here; shown to the user as plain text'),
      }),
    },
    async (args) => run(() => requestDirectWrite(principal, args)),
  );
  mcp.registerTool(
    'move_doc',
    {
      description:
        'Move a document or change its link within the same space. To change only the title, use update_frontmatter instead. Pass optional parentId for a parent-page move. Use null for the space root. With parentId, the destination path is generated from the parent page plus the moved page name and its subtree follows that directory. Legacy from/to path calls remain supported; self/descendant targets return 400 and missing or unauthorized pages return 404. Pass optional beforeId or afterId (the page ID of a sibling at the destination) to set the position in the same write; to only reorder a page among its siblings, pass to equal to from plus beforeId or afterId. Old page links redirect to the new ones. A move that would let more people or API keys read the page fails with "confirmation_required"; ask the user, and only after they agree retry with confirmWiderAccess: true.',
      inputSchema: z.object({
        from: path,
        to: path,
        parentId: z.string().trim().min(1).nullable().optional(),
        beforeId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Page ID of a sibling at the destination. The moved page is placed right before it'),
        afterId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Page ID of a sibling at the destination. The moved page is placed right after it'),
        space: optionalSpace,
        expectedVersion: optionalVersion,
        confirmWiderAccess: z
          .boolean()
          .optional()
          .describe('Set true only after the user confirmed that more people or API keys may read the page'),
      }),
    },
    async (args) =>
      run((onSpace) => docs.moveDoc(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
  );
  mcp.registerTool(
    'reorder_tree',
    {
      description: 'Set the order of a folder in its folder metadata',
      inputSchema: z.object({
        folder: z
          .string()
          .describe(
            'Folder path; when "space" is provided, pass a space-relative folder ("" for space root) without repeating "<space>/"',
          ),
        space: optionalSpace,
        pages: z.array(z.string()).describe('Child names in order; "..." stands for the rest'),
        expectedVersion: optionalFolderVersion,
      }),
    },
    async (args) =>
      run((onSpace) => docs.reorderTree(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
  );
  mcp.registerTool(
    'delete_doc',
    {
      description:
        'Soft delete a document; restore_revision brings it back. A page with child pages fails with "has_children"; move or delete the children first',
      inputSchema: z.object({ path, space: optionalSpace, expectedVersion: optionalVersion }),
    },
    async (args) =>
      run((onSpace) => docs.deleteDoc(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
  );
  mcp.registerTool(
    'list_revisions',
    {
      description: 'History of a document, newest first',
      inputSchema: z.object({ path, space: optionalSpace }),
    },
    async (args) =>
      run((onSpace) =>
        docs.listRevisions(principal, args.path, args.space, { onAuthorizedSpace: onSpace }),
      ),
  );
  mcp.registerTool(
    'list_proposals',
    {
      description:
        'List change proposals and their review status within the spaces and path prefixes this key may read',
      inputSchema: z.object({
        space: optionalSpace,
        status: z
          .enum(['all', 'pending', 'approved', 'rejected', 'stale'])
          .optional()
          .describe('Optional status filter (defaults to "all")'),
      }),
    },
    async (args) =>
      run(async (onSpace) => {
        if (principal.kind === 'api_key') {
          return proposals.listProposalsForApiKey(principal, {
            spaceSlug: args.space,
            status: args.status,
            onAuthorizedSpace: onSpace,
          });
        }
        if (principal.kind === 'user') {
          return proposals.listProposals(principal, {
            spaceSlug: args.space,
            status: args.status,
          });
        }
        throw new DocsError('unauthorized', 'Authentication required');
      }),
  );
  mcp.registerTool(
    'create_asset_upload',
    {
      description:
        'Issue a short-lived, single-use upload URL for an image (PNG, JPEG, WebP, GIF, or AVIF <= 10 MiB) or a video (MP4, WebM, or MOV, <= maxVideoBytes, 500 MiB by default) in the target space. The type is read from the file bytes, not the name. Send the file with PUT <uploadUrl> and the raw bytes as the body (set Content-Length), or POST multipart/form-data with a "file" field; the link is checked before any bytes are read, used up when the upload starts, and must be started before expiresAt. Requires write permission and respects allow_mcp_write. The upload response has the final markdownRef: an image gives ![alt](url), a video gives <Video src="url" title="..." />, which plays with controls in .mdx pages (not .md). Proposal-mode keys can upload too: images <= 5 MiB each with at most 20 images / 50 MiB waiting at once, videos <= maxVideoBytes each with at most 3 videos / 1 GiB waiting at once. The file is returned with pendingReview: true and only you and the reviewers can see it. Put its markdownRef in the content of your proposal; approving the proposal publishes the file with the page, rejecting it or leaving it unused for 24 hours deletes it. At most 2 video uploads per account (all its keys and grants) run at once, and 4 per server by default; over that the upload answers HTTP 429 upload_busy with Retry-After: 30 and the link stays unused, so retry after that many seconds. Waiting proposal videos include ones still uploading. MOV files must start with an ftyp box (current QuickTime and phone recordings do).',
      inputSchema: z.object({
        space: optionalSpace,
        filename: z
          .string()
          .min(1)
          .max(200)
          .describe('File name with its real extension, e.g. "architecture.png" or "demo.mp4"; the extension picks the markdownRef form returned here'),
        alt: z.string().max(160).optional().describe('Optional alt text (image) or title (video) for the returned markdownRef'),
        documentId: z.string().max(128).optional().describe('Optional page document ID to bind the asset to'),
        ttlSeconds: z
          .number()
          .int()
          .min(60)
          .max(600)
          .optional()
          .describe('Upload token TTL in seconds (60-600, default 300)'),
      }),
    },
    async (args) =>
      run(async (onSpace) => {
        assertNoNul(args.space, 'Space');
        assertNoNul(args.filename, 'Filename');
        assertNoNul(args.alt, 'Alt text');
        assertNoNul(args.documentId, 'Document ID');
        const targetSpace = args.space?.trim() || DEFAULT_SPACE_SLUG;
        const issued = await assets.issueAssetUploadToken(principal, targetSpace, {
          filename: args.filename,
          alt: args.alt,
          documentId: args.documentId,
          ttlSeconds: args.ttlSeconds,
          onAuthorizedSpace: onSpace,
        });
        return {
          uploadUrl: issued.uploadUrl,
          uploadToken: issued.uploadToken,
          assetId: issued.assetId,
          space: issued.spaceSlug,
          filename: issued.filename,
          maxBytes: issued.maxBytes,
          maxImageBytes: issued.maxImageBytes,
          maxVideoBytes: issued.maxVideoBytes,
          expiresAt: issued.expiresAt,
          markdownRef: issued.markdownRef,
          ...(issued.pendingReview ? { pendingReview: true } : {}),
        };
      }),
  );
  mcp.registerTool(
    'list_assets',
    {
      description: 'List uploaded image and video assets in the target space (PNG, JPEG, WebP, GIF, AVIF, MP4, WebM, MOV)',
      inputSchema: z.object({
        space: optionalSpace,
        documentId: z.string().max(128).optional().describe('Optional page document ID filter'),
      }),
    },
    async (args) =>
      run(async (onSpace) => {
        assertNoNul(args.space, 'Space');
        assertNoNul(args.documentId, 'Document ID');
        const targetSpace = args.space?.trim() || DEFAULT_SPACE_SLUG;
        const items = await assets.listAssets(principal, targetSpace, {
          documentId: args.documentId,
          onAuthorizedSpace: onSpace,
        });
        return {
          space: normalizeSpaceSlug(targetSpace),
          assets: items,
        };
      }),
  );
  mcp.registerTool(
    'restore_revision',
    {
      description: 'Restore the content of an older revision as a new version. Needs the admin scope.',
      inputSchema: z.object({ path, space: optionalSpace, version, expectedVersion: optionalVersion }),
    },
    async (args) =>
      run((onSpace) => docs.restoreRevision(principal, args, { viaMcp: true, onAuthorizedSpace: onSpace })),
  );

  return mcp;
}

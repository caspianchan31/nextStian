import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
import { and, asc, inArray, isNull } from 'drizzle-orm';
import { hasScope, isPathAllowedInSpace, type Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import {
  hasUnsafeControlOrBidiChars,
  normalizeDocPath,
  normalizeSpaceSlug,
} from '../docs/paths';
import { countToolCall } from '../docs/revisions';
import * as docs from '../docs/service';
import { canReadPageChain, listPagePermissionsForSpace } from '../docs/page-permissions';
import { DocsError } from '../errors';

export const RESOURCE_SCHEME = 'nextstian';
export const RESOURCE_TEMPLATE_URI = 'nextstian://{space}/{+path}';
export const MAX_LISTED_RESOURCES = 500;

const MAX_RESOURCE_URI_LENGTH = 512;
const DANGEROUS_ENCODED_PATTERN = /%(?:00|2e|2f|5c|3a|25)/i;

export function buildDocResourceUri(spaceSlug: string, relPath: string): string {
  const slug = normalizeSpaceSlug(spaceSlug);
  const encodedPath = relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${RESOURCE_SCHEME}://${slug}/${encodedPath}`;
}

/**
 * Strictly parses and validates a `nextstian://<spaceSlug>/<relPath>` URI BEFORE
 * `new URL()` normalization can collapse `..` segments or disguise invalid characters.
 */
export function parseDocResourceUri(rawUri: string): { spaceSlug: string; path: string } {
  if (typeof rawUri !== 'string' || rawUri.length === 0 || rawUri.length > MAX_RESOURCE_URI_LENGTH) {
    throw new DocsError('bad_request', 'Invalid resource URI');
  }
  if (
    rawUri.includes('\0') ||
    rawUri.includes('\\') ||
    rawUri.includes('?') ||
    rawUri.includes('#') ||
    rawUri.includes('@') ||
    /\s/.test(rawUri) ||
    hasUnsafeControlOrBidiChars(rawUri)
  ) {
    throw new DocsError('bad_request', 'Invalid characters in resource URI');
  }

  const prefix = `${RESOURCE_SCHEME}://`;
  if (!rawUri.startsWith(prefix)) {
    throw new DocsError('bad_request', `Resource URI must use the "${RESOURCE_SCHEME}://" scheme`);
  }

  const rest = rawUri.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) {
    throw new DocsError('bad_request', 'Resource URI must be formatted as nextstian://<space>/<path>');
  }

  const rawSpace = rest.slice(0, slash);
  if (rawSpace.includes(':') || rawSpace.includes('%')) {
    throw new DocsError('bad_request', 'Invalid space segment in resource URI');
  }
  const spaceSlug = normalizeSpaceSlug(rawSpace);

  const rawPath = rest.slice(slash + 1);
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('//')) {
    throw new DocsError('bad_request', 'Invalid path in resource URI');
  }

  const rawSegments = rawPath.split('/');
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg || rawSeg === '.' || rawSeg === '..') {
      throw new DocsError('bad_request', 'Invalid path segment in resource URI');
    }
    if (DANGEROUS_ENCODED_PATTERN.test(rawSeg)) {
      throw new DocsError('bad_request', 'Encoded traversal or control characters are not allowed in resource URI');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      throw new DocsError('bad_request', 'Malformed percent-encoding in resource URI');
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('%') ||
      decoded.includes(':') ||
      decoded.includes('\0') ||
      hasUnsafeControlOrBidiChars(decoded)
    ) {
      throw new DocsError('bad_request', 'Illegal decoded segment in resource URI');
    }
    decodedSegments.push(decoded);
  }

  const docPath = normalizeDocPath(decodedSegments.join('/'));
  return { spaceSlug, path: docPath };
}

/**
 * Registers `nextstian://<space>/<path>` MCP Resources (`resources/list`,
 * `resources/templates/list`, `resources/read`) on `mcp` with strict space + prefix
 * isolation and uniform side-channel-free errors.
 */
export function registerDocResources(mcp: McpServer, principal: Principal): void {
  const template = new ResourceTemplate(RESOURCE_TEMPLATE_URI, {
    list: async () => {
      if (!hasScope(principal, 'read')) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'This key lacks the "read" scope',
        );
      }

      const db = await ensureDbReady();
      const readableSpaces = await docs.listVisibleSpaces(principal, db);
      if (readableSpaces.length === 0) {
        return { resources: [] };
      }

      const orderedSpaces = [...readableSpaces].sort((a, b) => a.slug.localeCompare(b.slug));
      const spaceById = new Map(orderedSpaces.map((s) => [s.id, s]));
      const spaceIds = orderedSpaces.map((s) => s.id);

      const rows = await db
        .select({
          id: schema.documents.id,
          parentId: schema.documents.parentId,
          spaceId: schema.documents.spaceId,
          accessMode: schema.documents.accessMode,
          path: schema.documents.path,
          title: schema.documents.title,
          description: schema.documents.description,
        })
        .from(schema.documents)
        .where(and(inArray(schema.documents.spaceId, spaceIds), isNull(schema.documents.deletedAt)))
        .orderBy(asc(schema.documents.path));

      const grouped = new Map<string, typeof rows>();
      const documentsBySpace = new Map<string, Map<string, { id: string; spaceId: string; parentId: string | null; accessMode: typeof rows[number]['accessMode']; path: string }>>();
      for (const space of orderedSpaces) documentsBySpace.set(space.id, new Map());
      for (const row of rows) documentsBySpace.get(row.spaceId)?.set(row.id, { id: row.id, spaceId: row.spaceId, parentId: row.parentId, accessMode: row.accessMode, path: row.path });
      const permissionMaps = new Map<string, Awaited<ReturnType<typeof listPagePermissionsForSpace>>>();
      const memberRoles = new Map<string, Awaited<ReturnType<typeof docs.getPrincipalMemberRole>>>();
      await Promise.all(
        orderedSpaces.map(async (space) => {
          permissionMaps.set(space.id, await listPagePermissionsForSpace(db, space.id));
          memberRoles.set(space.id, await docs.getPrincipalMemberRole(db, principal, space.id));
        }),
      );
      for (const row of rows) {
        if (!isPathAllowedInSpace(principal, row.spaceId, row.path)) continue;
        const space = spaceById.get(row.spaceId);
        if (!space) continue;
        if (
          !canReadPageChain(
            principal,
            space,
            memberRoles.get(space.id) ?? null,
            documentsBySpace.get(space.id)?.get(row.id)!,
            permissionMaps.get(space.id) ?? new Map(),
            documentsBySpace.get(space.id) ?? new Map(),
            row.path,
          )
        ) {
          continue;
        }
        const list = grouped.get(row.spaceId);
        if (list) list.push(row);
        else grouped.set(row.spaceId, [row]);
      }

      const resources: Array<{
        uri: string;
        name: string;
        title?: string;
        description?: string;
        mimeType: string;
      }> = [];

      for (const space of orderedSpaces) {
        const spaceRows = grouped.get(space.id);
        if (!spaceRows) continue;
        for (const row of spaceRows) {
          if (resources.length >= MAX_LISTED_RESOURCES) break;
          const resolvedSpace = spaceById.get(row.spaceId)!;
          resources.push({
            uri: buildDocResourceUri(resolvedSpace.slug, row.path),
            name: `${resolvedSpace.slug}/${row.path}`,
            title: row.title || row.path,
            ...(row.description ? { description: row.description } : {}),
            mimeType: 'text/markdown',
          });
        }
        if (resources.length >= MAX_LISTED_RESOURCES) break;
      }

      // Only attribute call count when this principal reads a single space;
      // multi-space enumeration never pollutes `space_main`.
      if (orderedSpaces.length === 1) {
        await countToolCall(orderedSpaces[0].id);
      }

      return { resources };
    },
  });

  mcp.registerResource(
    'nextstian-doc',
    template,
    {
      title: 'NextStian Document',
      description: 'Read a Markdown/MDX document from an authorized NextStian space',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      if (!hasScope(principal, 'read')) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'This key lacks the "read" scope',
        );
      }

      let parsed: { spaceSlug: string; path: string };
      try {
        parsed = parseDocResourceUri(uri.toString());
      } catch (error) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          error instanceof DocsError ? error.message : 'Invalid resource URI',
        );
      }

      let targetSpaceId: string | null = null;
      try {
        const doc = await docs.readDoc(principal, parsed.path, parsed.spaceSlug, {
          onAuthorizedSpace: (spaceId) => {
            targetSpaceId = spaceId;
          },
        });
        if (targetSpaceId) {
          await countToolCall(targetSpaceId);
        }
        return {
          contents: [
            {
              uri: buildDocResourceUri(doc.spaceSlug, doc.path),
              mimeType: 'text/markdown',
              text: doc.content,
            },
          ],
        };
      } catch (error) {
        if (error instanceof DocsError) {
          // Uniform side-channel-free error for nonexistent, unauthorized private space,
          // or out-of-prefix documents so private spaces and restricted paths never leak.
          if (error.code === 'not_found' || error.code === 'forbidden') {
            throw new ProtocolError(ProtocolErrorCode.ResourceNotFound, docs.NOT_FOUND_MESSAGE);
          }
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'Failed to read resource');
      }
    },
  );

  // Pre-URL-normalization middleware: validate raw `params.uri` before `new URL()` collapses `..`.
  mcp.server.use('resources/read', async (request, ctx, next) => {
    if (!hasScope(principal, 'read')) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'This key lacks the "read" scope',
      );
    }
    const rawUri = (request.params as { uri?: unknown } | undefined)?.uri;
    if (typeof rawUri !== 'string') {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Resource URI must be a string');
    }
    try {
      parseDocResourceUri(rawUri);
    } catch (error) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        error instanceof DocsError ? error.message : 'Invalid resource URI',
      );
    }
    return next(request, ctx);
  });
}

export type PageTreeNode =
  | {
      type: 'page';
      id?: string;
      parentId?: string | null;
      canEdit?: boolean;
      name: string;
      url: string;
      path: string;
      version?: number;
      children?: PageTreeNode[];
    }
  | { type: 'folder'; name: string; indexUrl?: string; children: PageTreeNode[] };

/** Path without extension; a folder index stands for its folder. `index.mdx` -> `[]`. */
function linkSegments(path: string): string[] {
  const segments = path.replace(/\.(?:md|mdx)$/i, '').split('/').filter(Boolean);
  if (segments.at(-1)?.toLowerCase() === 'index') segments.pop();
  return segments;
}

export function pageLink(space: string, path: string, base: '/docs' | '/edit' = '/docs'): string {
  return [base, encodeURIComponent(space), ...linkSegments(path).map(encodeURIComponent)].join('/');
}

/** The editable last part of a page link. `null` for the space home page, whose link is fixed. */
export function splitPageLink(path: string): { folder: string; slug: string } | null {
  const segments = linkSegments(path);
  const slug = segments.pop();
  return slug === undefined ? null : { folder: segments.join('/'), slug };
}

/** Value of the "space root" entry in the move dialog. The empty string means nothing chosen. */
export const MOVE_TO_ROOT = 'root';

/**
 * The parent to send for a choice in the move dialog, or `null` when confirming must do nothing:
 * nothing chosen, or the page is already there.
 */
export function resolveMoveChoice(
  page: { path: string; parentId?: string | null },
  choice: string,
): { parentId: string | null } | null {
  if (!choice) return null;
  if (choice !== MOVE_TO_ROOT) return choice === page.parentId ? null : { parentId: choice };
  return !page.parentId && linkSegments(page.path).length <= 1 ? null : { parentId: null };
}

/**
 * Reparents page nodes by their stable parentId while keeping legacy folder nodes.
 * The input is cloned so the server-provided navigation tree stays immutable.
 */
export function nestPageChildren(nodes: PageTreeNode[]): PageTreeNode[] {
  const pageById = new Map<string, Extract<PageTreeNode, { type: 'page' }>>();

  const clone = (node: PageTreeNode): PageTreeNode => {
    if (node.type === 'page') {
      const next: Extract<PageTreeNode, { type: 'page' }> = {
        ...node,
        ...(node.children ? { children: node.children.map(clone) } : {}),
      };
      if (next.id) pageById.set(next.id, next);
      return next;
    }
    return { ...node, children: node.children.map(clone) };
  };

  const cloned = nodes.map(clone);
  const nestedPageIds = new Set<string>();

  for (const page of pageById.values()) {
    if (!page.parentId) continue;
    const parent = pageById.get(page.parentId);
    if (!parent || parent === page) continue;
    const children = parent.children ?? [];
    if (!children.some((child) => child.type === 'page' && child.id === page.id)) {
      parent.children = [...children, page];
    }
    nestedPageIds.add(page.id!);
  }

  const prune = (items: PageTreeNode[], preserveNestedPages = false): PageTreeNode[] => {
    const result: PageTreeNode[] = [];
    for (const node of items) {
      if (node.type === 'page') {
        if (!preserveNestedPages && node.id && nestedPageIds.has(node.id)) continue;
        // Children attached through parentId are already in their canonical location.
        // Keep them while pruning the old folder/path location.
        const children = node.children ? prune(node.children, true) : undefined;
        result.push(children ? { ...node, children } : node);
        continue;
      }
      const children = prune(node.children, false);
      if (children.length > 0) result.push({ ...node, children });
    }
    return result;
  };

  return prune(cloned);
}

export function collectPageNodes(nodes: PageTreeNode[]): Extract<PageTreeNode, { type: 'page' }>[] {
  const pages: Extract<PageTreeNode, { type: 'page' }>[] = [];
  for (const node of nodes) {
    if (node.type === 'page') {
      pages.push(node);
      if (node.children) pages.push(...collectPageNodes(node.children));
    } else {
      pages.push(...collectPageNodes(node.children));
    }
  }
  return pages;
}

function collectFolderIndexUrls(nodes: PageTreeNode[]): string[] {
  return nodes.flatMap((node) => [
    ...(node.type === 'folder' && node.indexUrl ? [node.indexUrl] : []),
    ...collectFolderIndexUrls(node.children ?? []),
  ]);
}

/**
 * Where to send a reader whose open page was just deleted: its parent page, else the page of an
 * enclosing directory, else the space home, else any other page. An empty space opens the editor.
 */
export function pageAfterDelete(
  nodes: PageTreeNode[],
  space: string,
  deleted: { path: string; url: string; parentId?: string | null },
): string {
  const pages = collectPageNodes(nodes).filter((page) => page.url !== deleted.url);
  const parent = deleted.parentId ? pages.find((page) => page.id === deleted.parentId) : undefined;
  if (parent) return parent.url;
  const urls = new Set([...pages.map((page) => page.url), ...collectFolderIndexUrls(nodes)]);
  const segments = linkSegments(deleted.path);
  while (segments.length > 0) {
    segments.pop();
    const url = pageLink(space, segments.join('/'));
    if (urls.has(url)) return url;
  }
  return pages[0]?.url ?? `/edit/${encodeURIComponent(space)}`;
}

export function findPageBreadcrumbs(
  nodes: PageTreeNode[],
  pathname: string,
  trail: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.type === 'page') {
      const editUrl = `/edit${node.url.replace(/^\/docs/, '')}`;
      if (pathname === node.url || pathname === editUrl) return [...trail, node.name];
      if (node.children) {
        const found = findPageBreadcrumbs(node.children, pathname, [...trail, node.name]);
        if (found.length > 0) return found;
      }
      continue;
    }
    const found = findPageBreadcrumbs(node.children, pathname, [...trail, node.name]);
    if (found.length > 0) return found;
  }
  return [];
}

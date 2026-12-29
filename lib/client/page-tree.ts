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

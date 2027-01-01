export type PageLeaf = {
  type: 'page';
  id?: string;
  parentId?: string | null;
  canEdit?: boolean;
  canManage?: boolean;
  name: string;
  url: string;
  path: string;
  version?: number;
  /** Emoji or lucide icon name from the frontmatter `icon` field. */
  icon?: string;
  children?: PageTreeNode[];
};

/**
 * `index` is the directory's home page. It is not repeated in `children`. `icon` comes from `meta.json`.
 * `path` is the space-relative directory, e.g. `guides/setup`.
 */
export type PageTreeNode =
  | PageLeaf
  | { type: 'folder'; name: string; path?: string; icon?: string; index?: PageLeaf; children: PageTreeNode[] };

export type PageFolderNode = Extract<PageTreeNode, { type: 'folder' }>;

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
      if (children.length > 0 || node.index) result.push({ ...node, children });
    }
    return result;
  };

  return prune(cloned);
}

export function collectPageNodes(nodes: PageTreeNode[]): PageLeaf[] {
  const pages: PageLeaf[] = [];
  for (const node of nodes) {
    if (node.type === 'page') {
      pages.push(node);
      if (node.children) pages.push(...collectPageNodes(node.children));
    } else {
      if (node.index) pages.push(node.index);
      pages.push(...collectPageNodes(node.children));
    }
  }
  return pages;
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
  const urls = new Set(pages.map((page) => page.url));
  const segments = linkSegments(deleted.path);
  while (segments.length > 0) {
    segments.pop();
    const url = pageLink(space, segments.join('/'));
    if (urls.has(url)) return url;
  }
  return pages[0]?.url ?? `/edit/${encodeURIComponent(space)}`;
}

/** Where the reader of `pathname` goes after `page` got a new link, or `null` to stay where they are. */
export function pathAfterLinkChange(
  pathname: string,
  page: { url: string },
  space: string,
  nextPath: string,
): string | null {
  const decoded = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const current = decoded(pathname);
  if (current === decoded(page.url)) return pageLink(space, nextPath);
  if (current === decoded(`/edit${page.url.replace(/^\/docs/, '')}`)) return pageLink(space, nextPath, '/edit');
  return null;
}

/**
 * Recent entries of `space` that are still in its visible tree, with their current name and link.
 * Entries with a page ID follow the page when it moves. `exclude` leaves out pages shown elsewhere, such as the open one.
 */
export function visibleRecentPages<
  T extends { space: string; path: string; name: string; url: string; id?: string },
  P extends { path: string; name: string; url: string; id?: string },
>(
  recent: readonly T[],
  space: string,
  pages: readonly P[],
  exclude: (page: P) => boolean = () => false,
): T[] {
  const byPath = new Map(pages.map((page) => [page.path, page]));
  const byId = new Map(pages.filter((page) => page.id).map((page) => [page.id!, page]));
  return recent.flatMap((item) => {
    if (item.space !== space) return [];
    const atPath = byPath.get(item.path);
    const page = (item.id && byId.get(item.id)) || (atPath && !(item.id && atPath.id) ? atPath : undefined);
    return page && !exclude(page) ? [{ ...item, path: page.path, name: page.name, url: page.url }] : [];
  });
}

/** Whether saving these page permissions would leave the person saving them unable to open the page. */
export function locksSelfOut(
  self: { subjectType: string; subjectId: string; needsGrant: boolean },
  accessMode: 'inherit' | 'restricted',
  grants: ReadonlyArray<{ subjectType: string; subjectId: string }>,
): boolean {
  return (
    accessMode === 'restricted' &&
    self.needsGrant &&
    !grants.some((grant) => grant.subjectType === self.subjectType && grant.subjectId === self.subjectId)
  );
}

export type PageMenuAction = 'permissions' | 'child' | 'rename' | 'link' | 'move' | 'delete';

/** Page menu entries the reader can carry out, with a note when some are left out. */
export function pageMenuAccess(page: { path: string; canEdit?: boolean; canManage?: boolean }): {
  actions: PageMenuAction[];
  note: string | null;
} {
  const edit = page.canEdit !== false;
  const manage = page.canManage !== false;
  const actions: PageMenuAction[] = ['permissions'];
  if (edit) actions.push('child', 'rename');
  if (manage) {
    if (splitPageLink(page.path)) actions.push('link');
    actions.push('move', 'delete');
  }
  const note = !edit ? '你对本页只有查看权限' : !manage ? '移动和删除需要本页的管理权限' : null;
  return { actions, note };
}

export function findPageBreadcrumbs(
  nodes: PageTreeNode[],
  pathname: string,
): string[] {
  return findPageCrumbs(nodes, pathname).map((crumb) => crumb.name);
}

export type PageCrumb = { name: string; icon?: string; url?: string; kind: 'page' | 'parent' | 'folder' };

/** The trail from the tree root to the page open at `pathname`, with each entry's icon and link. */
export function findPageCrumbs(nodes: PageTreeNode[], pathname: string, trail: PageCrumb[] = []): PageCrumb[] {
  const crumb = (node: PageTreeNode): PageCrumb => {
    const url = node.type === 'page' ? node.url : node.index?.url;
    const kind = node.type === 'folder' ? 'folder' : node.children?.length ? 'parent' : 'page';
    return { name: node.name, kind, ...(node.icon ? { icon: node.icon } : {}), ...(url ? { url } : {}) };
  };
  for (const node of nodes) {
    const isCurrent = (url: string) => pathname === url || pathname === `/edit${url.replace(/^\/docs/, '')}`;
    if (node.type === 'page') {
      if (isCurrent(node.url)) return [...trail, crumb(node)];
      if (node.children) {
        const found = findPageCrumbs(node.children, pathname, [...trail, crumb(node)]);
        if (found.length > 0) return found;
      }
      continue;
    }
    if (node.index && isCurrent(node.index.url)) return [...trail, crumb(node)];
    const found = findPageCrumbs(node.children, pathname, [...trail, crumb(node)]);
    if (found.length > 0) return found;
  }
  return [];
}

function decodedUrl(url: string): string {
  const base = url.split(/[?#]/)[0];
  try {
    return decodeURI(base);
  } catch {
    return base;
  }
}

/** Page icons keyed by page link, so search results can show the icon the tree shows. */
export function collectPageIcons(trees: Record<string, PageTreeNode[]>): Map<string, string> {
  const icons = new Map<string, string>();
  for (const nodes of Object.values(trees)) {
    for (const page of collectPageNodes(nodes)) {
      if (page.icon) icons.set(decodedUrl(page.url), page.icon);
    }
  }
  return icons;
}

export function pageIconFor(icons: ReadonlyMap<string, string>, url: string): string | undefined {
  return icons.get(decodedUrl(url));
}

/** The link of a directory. Without a home page it opens the directory overview. */
export function folderLink(space: string, folder: PageFolderNode): string | null {
  if (folder.index) return folder.index.url;
  return folder.path ? pageLink(space, folder.path) : null;
}

/** The directory at `segments`, searched by its path. Only directories without a home page have no page there. */
export function findFolderNode(nodes: PageTreeNode[], folderPath: string): PageFolderNode | null {
  for (const node of nodes) {
    if (node.type === 'folder' && node.path === folderPath) return node;
    if (node.children) {
      const found = findFolderNode(node.children, folderPath);
      if (found) return found;
    }
  }
  return null;
}

/** Key of a sidebar row, shared by the tree renderer and the drag-and-drop planner. */
export function treeRowKey(node: PageTreeNode): string {
  if (node.type === 'page') return `page:${node.id ?? node.url}`;
  return `folder:${node.path ?? node.name}`;
}

/**
 * Where a dropped page goes. `reorder` keeps the page under its current parent and only changes
 * its place; `move` also changes the parent and asks for confirmation because links change.
 */
export type TreePlacement = { beforeId: string } | { afterId: string };
export type TreeDropPlan =
  | ({ type: 'reorder' } & TreePlacement)
  | ({ type: 'move'; parentId: string | null } & Partial<{ beforeId: string; afterId: string }>);
export type TreeDropOperation = 'reorder-before' | 'reorder-after' | 'combine';

type TreeContainer = {
  key: string;
  /** The page whose children these rows are. `null` for the space root and for directories without a home page. */
  parent: PageLeaf | null;
  /** Directories without a home page have no page to move into. */
  droppable: boolean;
  owner: TreeRow | null;
  rows: TreeRow[];
};

type TreeRow = {
  key: string;
  /** The page that moves with this row: the page itself, or a directory's home page. */
  anchor?: PageLeaf;
  container: TreeContainer;
  childContainer?: TreeContainer;
};

const ROOT_CONTAINER = 'root';

function pageContainerKey(page: PageLeaf) {
  return `page:${page.id}`;
}

export type TreeIndex = {
  rows: Map<string, TreeRow>;
  byAnchor: Map<string, TreeRow>;
  root: TreeContainer;
};

export function indexTree(nodes: PageTreeNode[]): TreeIndex {
  const rows = new Map<string, TreeRow>();
  const byAnchor = new Map<string, TreeRow>();
  const root: TreeContainer = { key: ROOT_CONTAINER, parent: null, droppable: true, owner: null, rows: [] };
  const visit = (items: PageTreeNode[], container: TreeContainer) => {
    for (const node of items) {
      const anchor = node.type === 'page' ? node : node.index;
      const row: TreeRow = { key: treeRowKey(node), anchor: anchor?.id ? anchor : undefined, container };
      container.rows.push(row);
      rows.set(row.key, row);
      if (row.anchor) byAnchor.set(row.anchor.id!, row);
      const children = node.children ?? [];
      if (node.type === 'folder' || children.length > 0) {
        row.childContainer = {
          key: row.anchor ? pageContainerKey(row.anchor) : row.key,
          parent: row.anchor ?? null,
          droppable: Boolean(row.anchor),
          owner: row,
          rows: [],
        };
        visit(children, row.childContainer);
      }
    }
  };
  visit(nodes, root);
  return { rows, byAnchor, root };
}

function isInside(row: TreeRow, ancestor: TreeRow): boolean {
  let current: TreeRow | null = row;
  while (current) {
    if (current === ancestor) return true;
    current = current.container.owner;
  }
  return false;
}

const isSpaceHome = (page: PageLeaf) => /^index\.(?:md|mdx)$/i.test(page.path);

/** The page other pages are placed next to. The space home page always stays first, so it is none. */
function positionAnchor(row: TreeRow): PageLeaf | undefined {
  return row.anchor && !isSpaceHome(row.anchor) ? row.anchor : undefined;
}

function lastAnchor(rows: readonly TreeRow[], skip: TreeRow): PageLeaf | undefined {
  return rows.filter((row) => row !== skip && positionAnchor(row)).at(-1)?.anchor;
}

function placementNextTo(
  container: TreeContainer,
  target: TreeRow,
  source: TreeRow,
  side: 'before' | 'after',
): TreePlacement | null {
  const rows = container.rows.filter((row) => row !== source);
  const at = rows.indexOf(target);
  if (container === source.container) {
    const sourceAt = container.rows.indexOf(source);
    const targetAt = container.rows.indexOf(target);
    if (side === 'before' ? sourceAt === targetAt - 1 : sourceAt === targetAt + 1) return null;
  }
  if (side === 'before' && target.anchor && isSpaceHome(target.anchor)) return null;
  const anchor = positionAnchor(target);
  if (anchor) return side === 'before' ? { beforeId: anchor.id! } : { afterId: anchor.id! };
  const neighbour =
    side === 'before'
      ? rows.slice(0, at).reverse().find(positionAnchor)
      : rows.slice(at + 1).find(positionAnchor);
  const neighbourAnchor = neighbour && positionAnchor(neighbour);
  if (!neighbourAnchor) return null;
  return side === 'before' ? { afterId: neighbourAnchor.id! } : { beforeId: neighbourAnchor.id! };
}

function canMoveFrom(source: TreeRow | undefined): source is TreeRow & { anchor: PageLeaf } {
  return Boolean(source?.anchor && canDragTreePage(source.anchor));
}

/** Pages the reader may pick up in the sidebar. The space home page stays where it is. */
export function canDragTreePage(page: PageLeaf): boolean {
  return Boolean(page.id) && page.canManage !== false && !isSpaceHome(page);
}

/** Pages only move into a directory that has a page to hang them under; reordering in place is always possible. */
function canPlaceIn(container: TreeContainer, source: TreeRow): boolean {
  if (container.parent?.canEdit === false) return false;
  return container.droppable || container === source.container;
}

/** What dropping the page `sourceId` on the row `targetKey` would do, or `null` when it is not allowed or changes nothing. */
export function planTreeDrop(
  index: TreeIndex,
  sourceId: string,
  targetKey: string,
  operation: TreeDropOperation,
): TreeDropPlan | null {
  const source = index.byAnchor.get(sourceId);
  const target = index.rows.get(targetKey);
  if (!canMoveFrom(source) || !target || isInside(target, source)) return null;
  if (operation === 'combine') {
    const parent = target.anchor;
    if (!parent || parent.canEdit === false || pageContainerKey(parent) === source.container.key) return null;
    const after = target.childContainer && lastAnchor(target.childContainer.rows, source);
    return { type: 'move', parentId: parent.id!, ...(after ? { afterId: after.id! } : {}) };
  }
  const container = target.container;
  if (!canPlaceIn(container, source)) return null;
  const placement = placementNextTo(container, target, source, operation === 'reorder-before' ? 'before' : 'after');
  if (!placement) return null;
  if (container === source.container) return { type: 'reorder', ...placement };
  return { type: 'move', parentId: container.parent?.id ?? null, ...placement };
}

/** Dropping on the "页面" heading: the end of the space root. */
export function planRootDrop(index: TreeIndex, sourceId: string): TreeDropPlan | null {
  const source = index.byAnchor.get(sourceId);
  if (!canMoveFrom(source) || source.container === index.root) return null;
  const after = lastAnchor(index.root.rows, source);
  return { type: 'move', parentId: null, ...(after ? { afterId: after.id! } : {}) };
}

/** Menu and keyboard alternative to dragging: one step up or down among the page's siblings. */
export function treeStepPlans(index: TreeIndex, pageId: string): { up?: TreePlacement; down?: TreePlacement } {
  const source = index.byAnchor.get(pageId);
  if (!canMoveFrom(source)) return {};
  const container = source.container;
  if (!canPlaceIn(container, source)) return {};
  const at = container.rows.indexOf(source);
  const previous = container.rows[at - 1];
  const next = container.rows[at + 1];
  const up = previous && placementNextTo(container, previous, source, 'before');
  const down = next && placementNextTo(container, next, source, 'after');
  return {
    ...(up ? { up } : {}),
    ...(down ? { down } : {}),
  };
}

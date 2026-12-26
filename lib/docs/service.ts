import path from 'node:path';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { parseDocument, stringify } from 'yaml';
import { DocsError } from '../errors';
import { readTextIfExists, withLock, writeFileAtomic } from '../fs-utils';
import { docsDir, docUrl, isWithinPrefixes, normalizeDocPath, normalizeFolderPath, resolveInDocs } from './paths';
import { hasScope, type Principal, type Scope } from './principal';
import {
  findLiveDoc,
  hashContent,
  listRevisionMeta,
  loadManifest,
  newDocId,
  readRevision,
  record,
  type Manifest,
  type RevisionMeta,
} from './revisions';
import { findSection, listSections, patchSectionBody, type PatchMode } from './sections';
import { readFrontmatter, splitFrontmatter, validateDocument } from './validate';

const external = { type: 'human', name: '本地文件编辑' } as const;
const initial = { type: 'human', name: '初始内容' } as const;

const formatOf = (docPath: string): 'md' | 'mdx' => (docPath.endsWith('.md') ? 'md' : 'mdx');

/** Every write holds this, so version checks and file writes cannot interleave. */
const exclusive = <T>(task: () => Promise<T>) => withLock('docs', task);

function requireScope(principal: Principal, scope: Scope) {
  if (!hasScope(principal, scope)) {
    throw new DocsError('forbidden', `This key lacks the "${scope}" scope`, { requiredScope: scope });
  }
}

function requirePath(principal: Principal, relativePath: string) {
  if (!isWithinPrefixes(relativePath, principal.pathPrefixes)) {
    throw new DocsError('forbidden', `Path is outside the allowed prefixes of this key: ${relativePath || 'content/docs'}`);
  }
}

/** Normalise, then authorise. Scope and prefix are checked before the file system is touched. */
function authorize(principal: Principal, scope: Scope, input: string): string {
  requireScope(principal, scope);
  const docPath = normalizeDocPath(input);
  requirePath(principal, docPath);
  return docPath;
}

async function readSource(docPath: string): Promise<string | null> {
  return readTextIfExists(await resolveInDocs(docPath));
}

/**
 * Bring the manifest in line with the file on disk. Files added or edited
 * outside this app get a snapshot, which also moves their version forward.
 */
async function syncLocked(manifest: Manifest, docPath: string, source: string): Promise<string> {
  const found = findLiveDoc(manifest, docPath);
  if (found && found[1].hash === hashContent(source)) return found[0];
  const docId = found?.[0] ?? newDocId();
  await record(manifest, docId, {
    path: docPath,
    content: source,
    action: found ? 'external_edit' : 'baseline',
    actor: found ? external : initial,
    summary: found ? '检测到应用外的文件修改' : '纳入版本管理',
  });
  return docId;
}

async function loadLocked(docPath: string) {
  const source = await readSource(docPath);
  if (source === null) throw new DocsError('not_found', `Document not found: ${docPath}`);
  const manifest = await loadManifest();
  const docId = await syncLocked(manifest, docPath, source);
  return { manifest, docId, source, version: manifest[docId].version };
}

function checkVersion(expected: number | undefined, actual: number, docPath: string, source: string) {
  if (expected === undefined || expected === actual) return;
  const { body } = splitFrontmatter(source);
  let outline: { id: string; title: string; depth: number }[] = [];
  try {
    outline = listSections(body, formatOf(docPath)).map(({ id, title, depth }) => ({ id, title, depth }));
  } catch {
    outline = [];
  }
  throw new DocsError(
    'version_conflict',
    `Version conflict on ${docPath}: expected v${expected}, current is v${actual}. Read the document again before writing.`,
    { expectedVersion: expected, currentVersion: actual, outline },
  );
}

export interface WriteResult {
  path: string;
  url: string;
  version: number;
  docId: string;
}

const written = (docPath: string, revision: RevisionMeta): WriteResult => ({
  path: docPath,
  url: docUrl(docPath),
  version: revision.version,
  docId: revision.docId,
});

export interface DocSummary {
  path: string;
  url: string;
  title: string;
  description?: string;
  /** first heading of the body, a ready made target for section tools */
  heading?: string;
  version: number;
  docId: string;
  updatedAt: string;
  lastActor: { type: 'human' | 'agent'; name: string; keyId?: string };
  lastAction: string;
}

interface Walked {
  files: string[];
  folders: string[];
}

async function walk(folder = ''): Promise<Walked> {
  const out: Walked = { files: [], folders: [] };
  const entries = await readdir(path.join(/* turbopackIgnore: true */ docsDir(), folder), { withFileTypes: true });
  for (const entry of entries) {
    const relative = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const inner = await walk(relative);
      out.folders.push(relative, ...inner.folders);
      out.files.push(...inner.files);
    } else if (entry.isFile() && /\.(md|mdx)$/.test(entry.name)) {
      out.files.push(relative);
    }
  }
  out.files.sort();
  return out;
}

function summarize(manifest: Manifest, docId: string, docPath: string, source: string): DocSummary {
  let data: Record<string, unknown> = {};
  const { yaml, body } = splitFrontmatter(source);
  try {
    data = readFrontmatter(yaml);
  } catch {
    data = {};
  }
  const entry = manifest[docId];
  return {
    path: docPath,
    url: docUrl(docPath),
    title: typeof data.title === 'string' ? data.title : path.posix.basename(docPath).replace(/\.mdx?$/, ''),
    description: typeof data.description === 'string' ? data.description : undefined,
    heading: /^#{2,6}[ \t]+(.+?)[ \t]*$/m.exec(body)?.[1],
    version: entry.version,
    docId,
    updatedAt: entry.updatedAt,
    lastActor: entry.lastActor,
    lastAction: entry.lastAction,
  };
}

async function summariesLocked(files: string[]): Promise<DocSummary[]> {
  const manifest = await loadManifest();
  const out: DocSummary[] = [];
  for (const file of files) {
    const source = await readSource(file);
    if (source === null) continue;
    out.push(summarize(manifest, await syncLocked(manifest, file, source), file, source));
  }
  return out;
}

/** Snapshot anything changed outside the app. Called before pages are served. */
export function summaries(principal: Principal, folder = ''): Promise<DocSummary[]> {
  requireScope(principal, 'read');
  return exclusive(async () => {
    const { files } = await walk();
    const wanted = folder ? normalizeFolderPath(folder) : '';
    return summariesLocked(
      files.filter(
        (file) => isWithinPrefixes(file, principal.pathPrefixes) && (!wanted || file.startsWith(`${wanted}/`)),
      ),
    );
  });
}

export interface DocContent extends DocSummary {
  content: string;
}

export function readDoc(principal: Principal, input: string): Promise<DocContent> {
  const docPath = authorize(principal, 'read', input);
  return exclusive(async () => {
    const { manifest, docId, source } = await loadLocked(docPath);
    return { ...summarize(manifest, docId, docPath, source), content: source };
  });
}

export async function getOutline(principal: Principal, input: string) {
  const doc = await readDoc(principal, input);
  const { body } = splitFrontmatter(doc.content);
  const sections = listSections(body, formatOf(doc.path));
  return {
    path: doc.path,
    title: doc.title,
    version: doc.version,
    outline: sections.map(({ id, title, depth }) => ({ id, title, depth })),
  };
}

export async function readSection(principal: Principal, input: string, heading: string) {
  const doc = await readDoc(principal, input);
  const { body } = splitFrontmatter(doc.content);
  const section = findSection(listSections(body, formatOf(doc.path)), heading);
  return {
    path: doc.path,
    version: doc.version,
    heading: section.title,
    id: section.id,
    depth: section.depth,
    content: body.slice(section.contentStart, section.end).trim(),
  };
}

async function commit(
  manifest: Manifest,
  docId: string,
  docPath: string,
  source: string,
  revision: Omit<Parameters<typeof record>[2], 'path' | 'content'>,
) {
  await writeFileAtomic(await resolveInDocs(docPath), source);
  return written(docPath, await record(manifest, docId, { ...revision, path: docPath, content: source }));
}

/**
 * meta.json writes get the same snapshots as documents: the previous content the
 * first time, then every change with the actor who made it.
 */
async function writeMeta(folder: string, meta: Record<string, unknown>, actor: Principal['actor'], summary: string) {
  const metaFile = folder ? `${folder}/meta.json` : 'meta.json';
  const absolute = await resolveInDocs(metaFile);
  const current = await readTextIfExists(absolute);
  const manifest = await loadManifest();
  const docId =
    current === null
      ? (findLiveDoc(manifest, metaFile)?.[0] ?? newDocId())
      : await syncLocked(manifest, metaFile, current);
  const next = `${JSON.stringify(meta, null, 2)}\n`;
  await writeFileAtomic(absolute, next);
  await record(manifest, docId, { path: metaFile, content: next, action: 'reorder', actor, summary });
}

/**
 * Fumadocs leaves a page out of the tree when its folder's meta.json lists
 * `pages` without it and without "...". New and moved documents are appended so
 * they show up in the sidebar and llms.txt.
 */
async function ensureListed(docPath: string, actor: Principal['actor']) {
  const segments = docPath.replace(/\.mdx?$/, '').split('/');
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const folder = segments.slice(0, depth).join('/');
    const metaPath = await resolveInDocs(folder ? `${folder}/meta.json` : 'meta.json');
    const current = await readTextIfExists(metaPath);
    if (!current) continue;
    let meta: { pages?: unknown };
    try {
      meta = JSON.parse(current);
    } catch {
      continue;
    }
    const pages = meta.pages;
    const name = segments[depth];
    if (!Array.isArray(pages) || pages.some((page) => page === name || page === '...' || page === 'z...a')) continue;
    await writeMeta(folder, { ...meta, pages: [...pages, name] }, actor, `目录加入 ${name}`);
  }
}

export interface CreateInput {
  path: string;
  title?: string;
  description?: string;
  /** Markdown body, or a full file starting with frontmatter */
  content: string;
}

export function createDoc(principal: Principal, input: CreateInput): Promise<WriteResult> {
  const docPath = authorize(principal, 'write', input.path);
  const source = input.content.startsWith('---')
    ? input.content
    : `---\n${stringify({ title: input.title, ...(input.description ? { description: input.description } : {}) })}---\n\n${input.content.trim()}\n`;
  validateDocument(source, formatOf(docPath));
  return exclusive(async () => {
    const { files } = await walk();
    const stem = docPath.replace(/\.mdx?$/, '').toLowerCase();
    if (files.some((file) => file.replace(/\.mdx?$/, '').toLowerCase() === stem)) {
      throw new DocsError('already_exists', `A document already exists at ${docPath}`);
    }
    const manifest = await loadManifest();
    /* A file removed outside the app leaves its entry behind; its history continues here. */
    const docId = findLiveDoc(manifest, docPath)?.[0] ?? newDocId();
    const result = await commit(manifest, docId, docPath, source, {
      action: 'create',
      actor: principal.actor,
      summary: '新建文档',
    });
    await ensureListed(docPath, principal.actor);
    return result;
  });
}

export interface PatchInput {
  path: string;
  heading: string;
  content: string;
  mode?: PatchMode;
  expectedVersion: number;
}

export function patchSection(principal: Principal, input: PatchInput): Promise<WriteResult> {
  const docPath = authorize(principal, 'write', input.path);
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'patch_section requires an integer expectedVersion');
  }
  return exclusive(async () => {
    const { manifest, docId, source, version } = await loadLocked(docPath);
    checkVersion(input.expectedVersion, version, docPath, source);
    const { body } = splitFrontmatter(source);
    const sections = listSections(body, formatOf(docPath));
    const section = findSection(sections, input.heading);
    const nextBody = patchSectionBody(body, section, input.content, input.mode ?? 'replace');
    const next = source.slice(0, source.length - body.length) + nextBody;
    validateDocument(next, formatOf(docPath));
    const following = sections.filter((other) => other.start >= section.end).map((other) => other.title);
    const remaining = listSections(nextBody, formatOf(docPath)).map((other) => other.title);
    const tail = remaining.slice(remaining.length - following.length);
    if (following.length > 0 && following.some((title, index) => tail[index] !== title)) {
      throw new DocsError(
        'invalid_content',
        'The new content would swallow the following sections, check for an unclosed code fence or comment',
      );
    }
    return commit(manifest, docId, docPath, next, {
      action: 'patch_section',
      actor: principal.actor,
      summary: `章节「${section.title}」· ${input.mode ?? 'replace'}`,
    });
  });
}

export function replaceDoc(
  principal: Principal,
  input: { path: string; content: string; expectedVersion: number; summary?: string },
): Promise<WriteResult> {
  const docPath = authorize(principal, 'write', input.path);
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'replace_doc requires an integer expectedVersion');
  }
  validateDocument(input.content, formatOf(docPath));
  return exclusive(async () => {
    const { manifest, docId, source, version } = await loadLocked(docPath);
    checkVersion(input.expectedVersion, version, docPath, source);
    return commit(manifest, docId, docPath, input.content, {
      action: 'replace',
      actor: principal.actor,
      summary: input.summary?.slice(0, 120) || '整篇替换',
    });
  });
}

export function updateFrontmatter(
  principal: Principal,
  input: { path: string; set: Record<string, unknown>; expectedVersion?: number },
): Promise<WriteResult> {
  const docPath = authorize(principal, 'write', input.path);
  return exclusive(async () => {
    const { manifest, docId, source, version } = await loadLocked(docPath);
    checkVersion(input.expectedVersion, version, docPath, source);
    const { yaml, body } = splitFrontmatter(source);
    const document = parseDocument(yaml);
    for (const [key, value] of Object.entries(input.set)) {
      if (value === null) document.delete(key);
      else document.set(key, value);
    }
    const next = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
    validateDocument(next, formatOf(docPath));
    return commit(manifest, docId, docPath, next, {
      action: 'update_frontmatter',
      actor: principal.actor,
      summary: `更新 frontmatter: ${Object.keys(input.set).join(', ')}`,
    });
  });
}

async function ensureFree(docPath: string) {
  const { files } = await walk();
  const stem = docPath.replace(/\.mdx?$/, '').toLowerCase();
  if (files.some((file) => file.replace(/\.mdx?$/, '').toLowerCase() === stem)) {
    throw new DocsError('already_exists', `A document already exists at ${docPath}`);
  }
}

export function moveDoc(
  principal: Principal,
  input: { from: string; to: string; expectedVersion?: number },
): Promise<WriteResult> {
  const from = authorize(principal, 'tree', input.from);
  const to = authorize(principal, 'tree', input.to);
  if (formatOf(from) !== formatOf(to)) throw new DocsError('bad_request', 'move_doc cannot change the file extension');
  return exclusive(async () => {
    const { manifest, docId, source, version } = await loadLocked(from);
    checkVersion(input.expectedVersion, version, from, source);
    await ensureFree(to);
    const target = await resolveInDocs(to);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(await resolveInDocs(from), target);
    const stale = findLiveDoc(manifest, to);
    if (stale && stale[0] !== docId) stale[1].deleted = true;
    const result = written(
      to,
      await record(manifest, docId, {
        path: to,
        content: source,
        action: 'move',
        actor: principal.actor,
        summary: `移动 ${from} → ${to}`,
      }),
    );
    await ensureListed(to, principal.actor);
    return result;
  });
}

/** Sets the `pages` order of a folder's meta.json. */
export function reorderTree(principal: Principal, input: { folder: string; pages: string[] }) {
  requireScope(principal, 'tree');
  const folder = normalizeFolderPath(input.folder);
  requirePath(principal, folder);
  const item = /^(\.\.\.|z\.\.\.a|---[^\n]{0,60}---|[\p{L}\p{N}_][\p{L}\p{N}_.-]*)$/u;
  if (input.pages.length > 200 || input.pages.some((page) => !item.test(page) || page.includes('..') && page !== '...' && page !== 'z...a')) {
    throw new DocsError('bad_request', 'pages may hold child names, "...", "z...a" or "---Separator---" entries');
  }
  return exclusive(async () => {
    const directory = await resolveInDocs(folder);
    const names = await readdir(directory).catch(() => null);
    if (!names) throw new DocsError('not_found', `Folder not found: ${folder}`);
    const children = new Set(names.map((name) => name.replace(/\.mdx?$/, '')));
    const missing = input.pages.filter((page) => !page.startsWith('---') && page !== '...' && page !== 'z...a' && !children.has(page));
    if (missing.length > 0) throw new DocsError('not_found', `Not in this folder: ${missing.join(', ')}`);
    const metaPath = await resolveInDocs(folder ? `${folder}/meta.json` : 'meta.json');
    const current = await readTextIfExists(metaPath);
    const meta = current ? (JSON.parse(current) as Record<string, unknown>) : {};
    const pages = input.pages.some((page) => page === '...' || page === 'z...a') ? input.pages : [...input.pages, '...'];
    await writeMeta(folder, { ...meta, pages }, principal.actor, '调整目录顺序');
    return { folder: folder || '.', pages };
  });
}

/** Soft delete: the file leaves content/docs, its snapshots stay restorable. */
export function deleteDoc(principal: Principal, input: { path: string; expectedVersion?: number }) {
  const docPath = authorize(principal, 'delete', input.path);
  return exclusive(async () => {
    const { manifest, docId, source, version } = await loadLocked(docPath);
    checkVersion(input.expectedVersion, version, docPath, source);
    const revision = await record(manifest, docId, {
      path: docPath,
      content: source,
      action: 'delete',
      actor: principal.actor,
      summary: '软删除',
      deleted: true,
    });
    await rm(await resolveInDocs(docPath));
    return { ...written(docPath, revision), deleted: true };
  });
}

/** Live document at a path, or else the most recently deleted one that lived there. */
function locate(manifest: Manifest, docPath: string) {
  const live = findLiveDoc(manifest, docPath);
  if (live) return live;
  return Object.entries(manifest)
    .filter(([, entry]) => entry.path.toLowerCase() === docPath.toLowerCase())
    .sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt))[0];
}

export function listRevisions(principal: Principal, input: string) {
  const docPath = authorize(principal, 'read', input);
  return exclusive(async () => {
    const manifest = await loadManifest();
    const source = await readSource(docPath);
    if (source !== null) await syncLocked(manifest, docPath, source);
    const found = locate(manifest, docPath);
    if (!found) throw new DocsError('not_found', `No history for ${docPath}`);
    return {
      path: docPath,
      currentVersion: found[1].version,
      deleted: found[1].deleted,
      revisions: await listRevisionMeta(found[0], principal.pathPrefixes),
    };
  });
}

export function getRevision(principal: Principal, input: string, version: number) {
  const docPath = authorize(principal, 'read', input);
  return exclusive(async () => {
    const found = locate(await loadManifest(), docPath);
    if (!found) throw new DocsError('not_found', `No history for ${docPath}`);
    const revision = await readRevision(found[0], version);
    requirePath(principal, revision.path);
    return revision;
  });
}

/** Restores content as a new version; the path stays where the document is now. */
export function restoreRevision(
  principal: Principal,
  input: { path: string; version: number; expectedVersion?: number },
): Promise<WriteResult> {
  const docPath = authorize(principal, 'admin', input.path);
  return exclusive(async () => {
    const manifest = await loadManifest();
    const current = await readSource(docPath);
    if (current !== null) await syncLocked(manifest, docPath, current);
    const found = locate(manifest, docPath);
    if (!found) throw new DocsError('not_found', `No history for ${docPath}`);
    const [docId, entry] = found;
    if (current !== null) checkVersion(input.expectedVersion, entry.version, docPath, current);
    const revision = await readRevision(docId, input.version);
    requirePath(principal, revision.path);
    if (entry.deleted) {
      await ensureFree(docPath);
      if (input.expectedVersion !== undefined && input.expectedVersion !== entry.version) {
        throw new DocsError('version_conflict', `Expected v${input.expectedVersion}, current is v${entry.version}`, {
          currentVersion: entry.version,
        });
      }
    }
    validateDocument(revision.content, formatOf(docPath));
    return commit(manifest, docId, docPath, revision.content, {
      action: 'restore',
      actor: principal.actor,
      summary: `恢复自 v${input.version}`,
      restoredFrom: input.version,
    });
  });
}

export async function listDeleted(principal: Principal) {
  requireScope(principal, 'read');
  const manifest = await loadManifest();
  const paths = new Set(
    Object.values(manifest)
      .filter((entry) => entry.deleted && !findLiveDoc(manifest, entry.path))
      .filter((entry) => isWithinPrefixes(entry.path, principal.pathPrefixes))
      .map((entry) => entry.path),
  );
  return [...paths].map((docPath) => {
    const { version, updatedAt, lastActor } = locate(manifest, docPath)[1];
    return { path: docPath, version, updatedAt, lastActor };
  });
}

export interface TreeNode {
  type: 'folder' | 'page';
  name: string;
  path: string;
  title: string;
  version?: number;
  url?: string;
  children?: TreeNode[];
}

async function readMetaFile(folder: string): Promise<{ title?: string; pages?: string[] }> {
  try {
    return JSON.parse(await readFile(path.join(/* turbopackIgnore: true */ docsDir(), folder, 'meta.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** The content/docs tree, ordered by meta.json and pruned to the key's prefixes. */
export async function getTree(principal: Principal, folder = ''): Promise<TreeNode[]> {
  requireScope(principal, 'read');
  const start = folder ? normalizeFolderPath(folder) : '';
  const pages = await summaries(principal, start);
  const { folders } = await walk();

  async function build(parent: string): Promise<TreeNode[]> {
    const nodes: TreeNode[] = pages
      .filter((page) => path.posix.dirname(page.path) === (parent || '.'))
      .map((page) => ({
        type: 'page',
        name: path.posix.basename(page.path).replace(/\.mdx?$/, ''),
        path: page.path,
        title: page.title,
        version: page.version,
        url: page.url,
      }));
    for (const child of folders.filter((entry) => path.posix.dirname(entry) === (parent || '.'))) {
      const children = await build(child);
      if (children.length === 0) continue;
      const meta = await readMetaFile(child);
      const name = path.posix.basename(child);
      nodes.push({ type: 'folder', name, path: child, title: meta.title ?? name, children });
    }
    const order = (await readMetaFile(parent)).pages ?? [];
    const rank = (node: TreeNode) => {
      const index = order.indexOf(node.name);
      if (index >= 0) return index;
      const rest = order.indexOf('...');
      return rest >= 0 ? rest : order.length;
    };
    return nodes.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  return build(start);
}

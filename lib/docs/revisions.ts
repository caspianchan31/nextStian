import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { dataDir, isWithinPrefixes } from './paths';
import { readJson, withLock, writeJsonAtomic } from '../fs-utils';
import { DocsError } from '../errors';

export interface Actor {
  type: 'human' | 'agent';
  name: string;
  /** set for agent actors */
  keyId?: string;
}

export type RevisionAction =
  | 'baseline'
  | 'external_edit'
  | 'create'
  | 'patch_section'
  | 'replace'
  | 'update_frontmatter'
  | 'move'
  | 'reorder'
  | 'delete'
  | 'restore';

export interface RevisionMeta {
  id: string;
  docId: string;
  /** path of the document at the time of this revision */
  path: string;
  version: number;
  action: RevisionAction;
  actor: Actor;
  timestamp: string;
  summary: string;
  restoredFrom?: number;
}

export interface Revision extends RevisionMeta {
  content: string;
}

export interface ManifestEntry {
  path: string;
  version: number;
  hash: string;
  deleted: boolean;
  updatedAt: string;
  lastActor: Actor;
  lastAction: RevisionAction;
}

export type Manifest = Record<string, ManifestEntry>;

const revisionsDir = () => path.join(/* turbopackIgnore: true */ dataDir(), 'revisions');
const manifestFile = () => path.join(/* turbopackIgnore: true */ revisionsDir(), 'manifest.json');

export const hashContent = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

export const loadManifest = () => readJson<Manifest>(manifestFile(), {});

export const saveManifest = (manifest: Manifest) => writeJsonAtomic(manifestFile(), manifest);

export function findLiveDoc(manifest: Manifest, docPath: string): [string, ManifestEntry] | undefined {
  const wanted = docPath.toLowerCase();
  return Object.entries(manifest).find(([, entry]) => !entry.deleted && entry.path.toLowerCase() === wanted);
}

export const newDocId = () => `d_${randomBytes(8).toString('hex')}`;

const docIdPattern = /^d_[0-9a-f]{16}$/;

function revisionFile(docId: string, version: number): string {
  if (!docIdPattern.test(docId) || !Number.isSafeInteger(version) || version < 1) {
    throw new DocsError('bad_request', 'Invalid revision reference');
  }
  return path.join(/* turbopackIgnore: true */ revisionsDir(), docId, `${String(version).padStart(6, '0')}.json`);
}

/** Appends a snapshot and updates the manifest entry in place. */
export async function record(
  manifest: Manifest,
  docId: string,
  input: {
    path: string;
    content: string;
    action: RevisionAction;
    actor: Actor;
    summary: string;
    restoredFrom?: number;
    deleted?: boolean;
  },
): Promise<RevisionMeta> {
  const version = (manifest[docId]?.version ?? 0) + 1;
  const timestamp = new Date().toISOString();
  const meta: RevisionMeta = {
    id: `${docId}@${version}`,
    docId,
    path: input.path,
    version,
    action: input.action,
    actor: input.actor,
    timestamp,
    summary: input.summary,
    ...(input.restoredFrom === undefined ? {} : { restoredFrom: input.restoredFrom }),
  };
  await writeJsonAtomic(revisionFile(docId, version), { ...meta, content: input.content } satisfies Revision);
  manifest[docId] = {
    path: input.path,
    version,
    hash: hashContent(input.content),
    deleted: input.deleted ?? false,
    updatedAt: timestamp,
    lastActor: input.actor,
    lastAction: input.action,
  };
  await saveManifest(manifest);
  return meta;
}

export async function readRevision(docId: string, version: number): Promise<Revision> {
  const revision = await readJson<Revision | null>(revisionFile(docId, version), null);
  if (!revision) throw new DocsError('not_found', `Revision v${version} does not exist`);
  return revision;
}

/** Newest first. Snapshots taken at paths outside `prefixes` are hidden. */
export async function listRevisionMeta(docId: string, prefixes: string[]): Promise<RevisionMeta[]> {
  if (!docIdPattern.test(docId)) throw new DocsError('bad_request', 'Invalid document id');
  const dir = path.join(/* turbopackIgnore: true */ revisionsDir(), docId);
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: RevisionMeta[] = [];
  for (const name of names.filter((entry) => /^\d+\.json$/.test(entry)).sort().reverse()) {
    const revision = await readRevision(docId, Number.parseInt(name, 10));
    if (!isWithinPrefixes(revision.path, prefixes)) continue;
    const { content: _content, ...meta } = revision;
    out.push(meta);
  }
  return out;
}

export async function countRevisions(): Promise<number> {
  const manifest = await loadManifest();
  return Object.values(manifest).reduce((total, entry) => total + entry.version, 0);
}

const counterFile = () => path.join(/* turbopackIgnore: true */ dataDir(), 'stats.json');

export const readCallCount = async () => (await readJson<{ mcpToolCalls: number }>(counterFile(), { mcpToolCalls: 0 })).mcpToolCalls;

export async function countToolCall() {
  await withLock('stats', async () => writeJsonAtomic(counterFile(), { mcpToolCalls: (await readCallCount()) + 1 }));
}

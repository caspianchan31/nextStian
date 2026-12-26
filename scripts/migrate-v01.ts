import { createHash, randomBytes } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { isValidScope, type ActorType, type Scope } from '../lib/auth/types';
import { closeDb, DEFAULT_SPACE_SLUG, ensureDbReady, schema, type AppDb } from '../lib/db';
import {
  containsNulByte,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_FILES,
  MAX_IMPORT_TOTAL_BYTES,
  validateFolderMeta,
} from '../lib/docs/import-export';
import { docsDir, normalizeDocPath, normalizeFolderPath, normalizePathPrefix, normalizeSpaceSlug } from '../lib/docs/paths';
import { contentSignature } from '../lib/docs/signature';
import { readFrontmatter, splitFrontmatter, validateDocument, type Frontmatter } from '../lib/docs/validate';
import { DocsError } from '../lib/errors';

const MAX_META_BYTES = 256 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface MigrateCliArgs {
  fromDir: string;
  ownerEmail?: string;
  spaceSlug: string;
  dryRun: boolean;
  help: boolean;
}

export interface MigrateV01Options {
  fromDir: string;
  ownerEmail?: string;
  spaceSlug?: string;
  dryRun?: boolean;
  db?: AppDb;
}

export interface MigrateV01Result {
  dryRun: boolean;
  fromDir: string;
  spaceSlug: string;
  ownerId: string;
  ownerEmail: string;
  importedDocs: number;
  updatedDocs: number;
  skippedDocs: number;
  importedDeletedDocs: number;
  importedMeta: number;
  skippedMeta: number;
  importedRevisions: number;
  skippedRevisions: number;
  importedKeys: number;
  skippedKeys: number;
  mcpCallCount: number;
}

interface V01Actor {
  type?: string;
  name?: string;
  keyId?: string;
}

interface V01ManifestEntry {
  path: string;
  version: number;
  hash?: string;
  deleted?: boolean;
  updatedAt?: string;
  lastActor?: V01Actor;
  lastAction?: string;
}

interface V01RevisionSnapshot {
  id?: string;
  docId: string;
  path: string;
  version: number;
  action: string;
  actor?: V01Actor;
  timestamp?: string;
  summary?: string;
  restoredFrom?: number;
  content: string;
}

interface V01StoredKey {
  id: string;
  name: string;
  hash: string;
  hint: string;
  scopes: string[];
  pathPrefixes: string[];
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

interface ParsedDoc {
  path: string;
  title: string;
  description: string;
  content: string;
  frontmatter: Frontmatter;
  contentHash: string;
}

interface ParsedMeta {
  folder: string;
  meta: Record<string, unknown>;
}

interface ParsedRevision {
  docId: string;
  path: string;
  version: number;
  action: string;
  summary: string;
  actorType: ActorType;
  actorId: string | null;
  actorName: string;
  restoredFrom: string | null;
  createdAt: Date;
  content: string;
  title: string;
  description: string;
  frontmatter: Record<string, unknown>;
  contentHash: string;
}

interface ParsedManifestGroup {
  docId: string;
  path: string;
  deleted: boolean;
  updatedAt: Date;
  revisions: ParsedRevision[];
}

interface ParsedApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: Scope[];
  pathPrefixes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function newDocId(): string {
  return `d_${randomBytes(8).toString('hex')}`;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeForStarterHash(text: string): string {
  return stripBom(text).replace(/\r\n?/g, '\n');
}

function hashNormalizedStarterContent(text: string): string {
  return hashContent(normalizeForStarterHash(text));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function docStemLower(docPath: string): string {
  return docPath.replace(/\.(mdx|md)$/i, '').toLowerCase();
}

function formatOf(docPath: string): 'md' | 'mdx' {
  return docPath.endsWith('.md') ? 'md' : 'mdx';
}

function parseTimestamp(raw: unknown, fallback: Date): Date {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function mapV01Actor(
  actor: V01Actor | undefined,
  owner: { id: string; name: string },
): { actorType: ActorType; actorId: string | null; actorName: string } {
  const rawName = typeof actor?.name === 'string' && actor.name.trim() ? actor.name.trim() : '';
  if (actor?.type === 'agent' || (typeof actor?.keyId === 'string' && actor.keyId.trim() !== '')) {
    const keyId =
      typeof actor?.keyId === 'string' && actor.keyId.trim() && !actor.keyId.includes('\0')
        ? actor.keyId.trim()
        : null;
    return {
      actorType: 'api_key',
      actorId: keyId,
      actorName: rawName && !rawName.includes('\0') ? rawName : 'Agent',
    };
  }
  if (actor?.type === 'human') {
    return {
      actorType: 'user',
      actorId: owner.id,
      actorName: rawName && !rawName.includes('\0') ? rawName : owner.name,
    };
  }
  return {
    actorType: 'system',
    actorId: null,
    actorName: rawName && !rawName.includes('\0') ? rawName : 'system',
  };
}

function extractRevisionMetadata(content: string, docPath: string): {
  title: string;
  description: string;
  frontmatter: Record<string, unknown>;
} {
  const fallbackTitle = path.posix.basename(docPath).replace(/\.mdx?$/i, '') || 'Untitled';
  try {
    const { yaml } = splitFrontmatter(content);
    const data = readFrontmatter(yaml);
    if (containsNulByte(data)) {
      return { title: fallbackTitle, description: '', frontmatter: { title: fallbackTitle } };
    }
    const title =
      typeof data.title === 'string' && data.title.trim() ? data.title.trim() : fallbackTitle;
    const description = typeof data.description === 'string' ? data.description : '';
    return { title, description, frontmatter: data };
  } catch {
    return { title: fallbackTitle, description: '', frontmatter: { title: fallbackTitle } };
  }
}

export function parseMigrateArgs(argv: readonly string[]): MigrateCliArgs {
  const args: MigrateCliArgs = {
    fromDir: process.cwd(),
    spaceSlug: DEFAULT_SPACE_SLUG,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      args.help = true;
      continue;
    }
    if (raw === '--dry-run') {
      args.dryRun = true;
      continue;
    }

    const eqIndex = raw.indexOf('=');
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    const nextValue = (): string => {
      if (eqIndex !== -1) return raw.slice(eqIndex + 1);
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return value;
    };

    switch (flag) {
      case '--from':
        args.fromDir = nextValue();
        break;
      case '--owner-email':
        args.ownerEmail = nextValue();
        break;
      case '--space':
        args.spaceSlug = nextValue();
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  return args;
}

function printUsage(): void {
  console.log(`NextStian v0.1 -> v0.2 One-Time Data Migration CLI

Usage:
  npm run migrate:v01 -- [options]

Options:
  --from <v01-root-dir>   Path to the v0.1 project root (default: current directory)
  --owner-email <email>   Owner email to bind migrated v0.1 API keys (default: first owner in DB)
  --space <slug>          Target space slug (default: main)
  --dry-run               Validate and preview migration counts without writing to the database
  -h, --help              Show this help message
`);
}

async function scanV01ContentDocs(contentDocsDir: string): Promise<{
  docs: ParsedDoc[];
  metas: ParsedMeta[];
  errors: Array<{ path: string; message: string }>;
}> {
  const docs: ParsedDoc[] = [];
  const metas: ParsedMeta[] = [];
  const errors: Array<{ path: string; message: string }> = [];

  const rootStat = await lstat(contentDocsDir).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    return { docs, metas, errors };
  }

  const realRoot = await realpath(contentDocsDir);
  const rawEntries: Array<{ relPath: string; content: string }> = [];
  let totalBytes = 0;

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      if (entry.name.startsWith('.') || entry.name === '__MACOSX' || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) continue;

      const realTarget = await realpath(fullPath);
      const fromRoot = path.relative(realRoot, realTarget);
      if (fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) continue;

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (info.isDirectory()) {
        await walk(fullPath, relPath);
        continue;
      }
      if (!info.isFile()) continue;

      const isDoc = /\.(md|mdx)$/i.test(entry.name);
      const isMeta = entry.name.toLowerCase() === 'meta.json';
      if (!isDoc && !isMeta) continue;

      if (rawEntries.length >= MAX_IMPORT_FILES) {
        throw new DocsError('bad_request', `v0.1 content/docs exceeds maximum file count (${MAX_IMPORT_FILES})`);
      }
      if (info.size > MAX_IMPORT_FILE_BYTES) {
        throw new DocsError('bad_request', `File "${relPath}" exceeds maximum file size`);
      }
      totalBytes += info.size;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        throw new DocsError('bad_request', 'v0.1 content/docs exceeds maximum total size');
      }

      const bytes = await readFile(fullPath);
      let content: string;
      try {
        content = utf8Decoder.decode(bytes);
      } catch {
        errors.push({ path: relPath, message: 'File is not valid UTF-8 text' });
        continue;
      }
      rawEntries.push({ relPath, content });
    }
  }

  await walk(realRoot, '');
  rawEntries.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const seenPaths = new Map<string, string>();
  const seenStems = new Map<string, string>();
  const seenMetaFolders = new Set<string>();

  for (const entry of rawEntries) {
    const posixPath = entry.relPath.replace(/^\/+/, '');
    const parts = posixPath.split('/');
    const baseName = parts[parts.length - 1] ?? '';

    if (baseName.toLowerCase() === 'meta.json') {
      let folder: string;
      try {
        folder = normalizeFolderPath(parts.slice(0, -1).join('/'));
      } catch (error) {
        errors.push({ path: posixPath, message: (error as Error).message });
        continue;
      }
      if (Buffer.byteLength(entry.content, 'utf8') > MAX_META_BYTES) {
        errors.push({ path: posixPath, message: `meta.json exceeds ${MAX_META_BYTES / 1024} KiB limit` });
        continue;
      }
      if (entry.content.includes('\0')) {
        errors.push({ path: posixPath, message: 'meta.json contains NUL bytes' });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(stripBom(entry.content));
      } catch (error) {
        errors.push({ path: posixPath, message: `Invalid JSON: ${(error as Error).message}` });
        continue;
      }
      let validated: Record<string, unknown>;
      try {
        validated = validateFolderMeta(parsed);
      } catch (error) {
        errors.push({ path: posixPath, message: (error as Error).message });
        continue;
      }
      if (seenMetaFolders.has(folder)) {
        errors.push({ path: posixPath, message: `Duplicate meta.json for folder "${folder || '/'}"` });
        continue;
      }
      seenMetaFolders.add(folder);
      metas.push({ folder, meta: validated });
      continue;
    }

    let canonicalPath: string;
    try {
      canonicalPath = normalizeDocPath(posixPath);
    } catch (error) {
      errors.push({ path: posixPath, message: (error as Error).message });
      continue;
    }

    const lowerPath = canonicalPath.toLowerCase();
    const dupPath = seenPaths.get(lowerPath);
    if (dupPath) {
      errors.push({ path: posixPath, message: `Duplicate document path (conflicts with "${dupPath}")` });
      continue;
    }
    const lowerStem = docStemLower(canonicalPath);
    const dupStem = seenStems.get(lowerStem);
    if (dupStem) {
      errors.push({ path: posixPath, message: `Duplicate document stem (conflicts with "${dupStem}")` });
      continue;
    }
    seenPaths.set(lowerPath, canonicalPath);
    seenStems.set(lowerStem, canonicalPath);

    const content = stripBom(entry.content);
    if (content.includes('\0')) {
      errors.push({ path: canonicalPath, message: 'Document contains NUL bytes' });
      continue;
    }

    try {
      const { data } = validateDocument(content, formatOf(canonicalPath));
      if (containsNulByte(data)) {
        errors.push({ path: canonicalPath, message: 'Document frontmatter contains NUL bytes' });
        continue;
      }
      docs.push({
        path: canonicalPath,
        title: data.title.trim(),
        description: typeof data.description === 'string' ? data.description : '',
        content,
        frontmatter: data,
        contentHash: hashContent(content),
      });
    } catch (error) {
      errors.push({ path: canonicalPath, message: (error as Error).message });
    }
  }

  return { docs, metas, errors };
}

async function scanV01Revisions(
  v01DataDir: string,
  owner: { id: string; name: string },
  fallbackNow: Date,
): Promise<ParsedManifestGroup[]> {
  const revisionsRoot = path.join(v01DataDir, 'revisions');
  const manifestPath = path.join(revisionsRoot, 'manifest.json');
  const rawManifest = await readFile(manifestPath, 'utf8').catch(() => null);
  if (!rawManifest) return [];

  let manifest: Record<string, V01ManifestEntry>;
  try {
    const parsed = JSON.parse(stripBom(rawManifest));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('manifest.json must be a JSON object');
    }
    manifest = parsed as Record<string, V01ManifestEntry>;
  } catch (error) {
    throw new DocsError(
      'bad_request',
      `Failed to parse v0.1 revisions manifest.json: ${(error as Error).message}`,
    );
  }

  const groups: ParsedManifestGroup[] = [];
  for (const docId of Object.keys(manifest).sort()) {
    if (!SAFE_DOC_ID_RE.test(docId)) {
      throw new DocsError('bad_request', `Unsafe document id "${docId}" in v0.1 manifest.json`);
    }
    const entry = manifest[docId];
    if (!entry || typeof entry.path !== 'string') continue;

    const canonicalPath = normalizeDocPath(entry.path);
    const updatedAt = parseTimestamp(entry.updatedAt, fallbackNow);

    const docRevDir = path.join(revisionsRoot, docId);
    const snapshotNames = (await readdir(docRevDir).catch(() => [] as string[]))
      .filter((name) => /^\d+\.json$/.test(name))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));

    const parsedRevisions: ParsedRevision[] = [];
    for (const fileName of snapshotNames) {
      const snapRaw = await readFile(path.join(docRevDir, fileName), 'utf8');
      let snap: V01RevisionSnapshot;
      try {
        snap = JSON.parse(stripBom(snapRaw)) as V01RevisionSnapshot;
      } catch (error) {
        throw new DocsError(
          'bad_request',
          `Invalid v0.1 revision snapshot "${docId}/${fileName}": ${(error as Error).message}`,
        );
      }

      const version = Number.isSafeInteger(snap.version) && snap.version >= 1
        ? snap.version
        : Number.parseInt(fileName, 10);
      if (!Number.isSafeInteger(version) || version < 1) continue;

      const revContent = typeof snap.content === 'string' ? stripBom(snap.content) : '';
      if (revContent.includes('\0')) {
        throw new DocsError(
          'bad_request',
          `v0.1 revision snapshot "${docId}/${fileName}" contains NUL bytes`,
        );
      }

      const revPath = typeof snap.path === 'string' && snap.path.trim()
        ? normalizeDocPath(snap.path)
        : canonicalPath;
      const { title, description, frontmatter } = extractRevisionMetadata(revContent, revPath);
      const actor = mapV01Actor(snap.actor ?? entry.lastActor, owner);
      const action =
        typeof snap.action === 'string' && snap.action.trim() && !snap.action.includes('\0')
          ? snap.action.trim()
          : 'baseline';
      const summary =
        typeof snap.summary === 'string' && !snap.summary.includes('\0')
          ? snap.summary
          : 'Migrated from v0.1';
      const restoredFrom =
        snap.restoredFrom !== undefined && snap.restoredFrom !== null
          ? String(snap.restoredFrom)
          : null;

      parsedRevisions.push({
        docId,
        path: revPath,
        version,
        action,
        summary,
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorName: actor.actorName,
        restoredFrom,
        createdAt: parseTimestamp(snap.timestamp, updatedAt),
        content: revContent,
        title,
        description,
        frontmatter,
        contentHash: hashContent(revContent),
      });
    }

    groups.push({
      docId,
      path: canonicalPath,
      deleted: Boolean(entry.deleted),
      updatedAt,
      revisions: parsedRevisions,
    });
  }

  return groups;
}

async function scanV01ApiKeys(
  v01DataDir: string,
  spaceSlug: string,
  fallbackNow: Date,
): Promise<ParsedApiKey[]> {
  const keysPath = path.join(v01DataDir, 'api-keys.json');
  const rawKeys = await readFile(keysPath, 'utf8').catch(() => null);
  if (!rawKeys) return [];

  let parsed: { keys?: unknown };
  try {
    parsed = JSON.parse(stripBom(rawKeys)) as { keys?: unknown };
  } catch (error) {
    throw new DocsError(
      'bad_request',
      `Failed to parse v0.1 api-keys.json: ${(error as Error).message}`,
    );
  }

  const list = Array.isArray(parsed?.keys) ? (parsed.keys as V01StoredKey[]) : [];
  const out: ParsedApiKey[] = [];
  const seenHashes = new Set<string>();
  const seenIds = new Set<string>();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const hash = typeof entry.hash === 'string' ? entry.hash.trim().toLowerCase() : '';
    const hint = typeof entry.hint === 'string' ? entry.hint.trim() : '';

    if (!id || id.includes('\0') || !name || name.includes('\0') || !SHA256_HEX_RE.test(hash)) {
      throw new DocsError('bad_request', `Invalid API key entry in v0.1 api-keys.json (id="${id || 'unknown'}")`);
    }
    if (seenIds.has(id) || seenHashes.has(hash)) continue;
    seenIds.add(id);
    seenHashes.add(hash);

    const scopes = Array.isArray(entry.scopes)
      ? Array.from(new Set(entry.scopes.filter((s): s is Scope => typeof s === 'string' && isValidScope(s))))
      : [];
    if (scopes.length === 0) {
      throw new DocsError('bad_request', `API key "${id}" in v0.1 api-keys.json has no valid scopes`);
    }

    const rawPrefixes = Array.isArray(entry.pathPrefixes) ? entry.pathPrefixes : [''];
    const pathPrefixes = rawPrefixes.map((rawPrefix) => {
      const normalized = normalizePathPrefix(typeof rawPrefix === 'string' ? rawPrefix : '');
      if (normalized === '' || spaceSlug === DEFAULT_SPACE_SLUG) {
        return normalized;
      }
      if (normalized === spaceSlug || normalized.startsWith(`${spaceSlug}/`)) {
        return normalized;
      }
      return `${spaceSlug}/${normalized}`;
    });

    out.push({
      id,
      name,
      keyPrefix: hint && !hint.includes('\0') ? hint : 'sk_doc_mig',
      keyHash: hash,
      scopes,
      pathPrefixes: pathPrefixes.length > 0 ? pathPrefixes : [''],
      createdAt: parseTimestamp(entry.createdAt, fallbackNow),
      lastUsedAt: entry.lastUsedAt ? parseTimestamp(entry.lastUsedAt, fallbackNow) : null,
      revokedAt: entry.revokedAt ? parseTimestamp(entry.revokedAt, fallbackNow) : null,
    });
  }

  return out;
}

async function scanV01Stats(v01DataDir: string): Promise<number> {
  const statsPath = path.join(v01DataDir, 'stats.json');
  const raw = await readFile(statsPath, 'utf8').catch(() => null);
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(stripBom(raw)) as { mcpToolCalls?: unknown };
    if (typeof parsed?.mcpToolCalls === 'number' && Number.isSafeInteger(parsed.mcpToolCalls) && parsed.mcpToolCalls >= 0) {
      return parsed.mcpToolCalls;
    }
  } catch {
    // Ignore malformed optional stats.json.
  }
  return 0;
}

export async function migrateV01(options: MigrateV01Options): Promise<MigrateV01Result> {
  const fromDir = path.resolve(options.fromDir);
  const rootStat = await lstat(fromDir).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new DocsError('not_found', `v0.1 source directory not found: ${fromDir}`);
  }

  const spaceSlug = normalizeSpaceSlug(options.spaceSlug ?? DEFAULT_SPACE_SLUG);
  const dryRun = Boolean(options.dryRun);
  const db = options.db ?? (await ensureDbReady());

  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, spaceSlug))
    .limit(1);
  if (!space) {
    throw new DocsError('not_found', `Target space not found: ${spaceSlug}`);
  }

  // Resolve Owner user to bind migrated API keys and human revision actors.
  let owner: { id: string; email: string; name: string; disabledAt: Date | null } | undefined;
  if (options.ownerEmail?.trim()) {
    const wantedEmail = options.ownerEmail.trim();
    const [found] = await db
      .select({
        id: schema.user.id,
        email: schema.user.email,
        name: schema.user.name,
        disabledAt: schema.user.disabledAt,
      })
      .from(schema.user)
      .where(sql`lower(${schema.user.email}) = lower(${wantedEmail})`)
      .limit(1);
    if (!found) {
      throw new DocsError(
        'not_found',
        `User "${wantedEmail}" not found in database. Run "npm run setup" first to create the initial Owner account.`,
      );
    }
    if (found.disabledAt) {
      throw new DocsError('bad_request', `Target owner user "${wantedEmail}" is disabled.`);
    }
    owner = found;
  } else {
    const owners = await db
      .select({
        id: schema.user.id,
        email: schema.user.email,
        name: schema.user.name,
        disabledAt: schema.user.disabledAt,
      })
      .from(schema.user)
      .where(and(eq(schema.user.role, 'owner'), isNull(schema.user.disabledAt)))
      .orderBy(asc(schema.user.createdAt));
    if (owners.length === 0) {
      throw new DocsError(
        'bad_request',
        'No active owner user found in the database. Run "npm run setup" first to create the initial Owner account, then re-run migrate:v01.',
      );
    }
    owner = owners[0];
  }

  const now = new Date();
  const contentDocsDir = path.join(fromDir, 'content', 'docs');
  const v01DataDir = path.join(fromDir, '.nextstian');

  const { docs, metas, errors } = await scanV01ContentDocs(contentDocsDir);
  if (errors.length > 0) {
    const summary = errors.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new DocsError('bad_request', `v0.1 content/docs validation failed: ${summary}`, { errors });
  }

  // Compute exact SHA-256 hashes of the repository's built-in starter content/docs/ files
  // so we can strictly verify whether an existing v0.2 document is an unmodified starter seed.
  const starterContentHashes = new Map<string, string>();
  const builtInStarterDir = docsDir();
  const starterInfo = await lstat(builtInStarterDir).catch(() => null);
  if (starterInfo?.isDirectory()) {
    const walkStarter = async (relFolder = ''): Promise<void> => {
      const fullDir = relFolder ? path.join(builtInStarterDir, relFolder) : builtInStarterDir;
      const entries = await readdir(fullDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const rel = relFolder ? `${relFolder}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walkStarter(rel);
        } else if (entry.isFile() && /\.(mdx|md)$/i.test(entry.name)) {
          try {
            const normPath = normalizeDocPath(rel);
            const raw = await readFile(path.join(builtInStarterDir, rel), 'utf8');
            starterContentHashes.set(
              normPath.toLowerCase(),
              hashNormalizedStarterContent(raw),
            );
          } catch {
            // Ignore unreadable or non-canonical files in starter directory.
          }
        }
      }
    };
    await walkStarter();
  }

  const manifestGroups = await scanV01Revisions(v01DataDir, owner, now);
  const v01Keys = await scanV01ApiKeys(v01DataDir, spaceSlug, now);
  const v01McpCalls = await scanV01Stats(v01DataDir);

  // Index manifest groups by lower path for live docs, and separate soft-deleted groups.
  const liveManifestByLowerPath = new Map<string, ParsedManifestGroup>();
  const deletedManifestGroups: ParsedManifestGroup[] = [];
  for (const group of manifestGroups) {
    if (group.deleted) {
      deletedManifestGroups.push(group);
    } else {
      liveManifestByLowerPath.set(group.path.toLowerCase(), group);
    }
  }

  let importedDocs = 0;
  let updatedDocs = 0;
  let skippedDocs = 0;
  let importedDeletedDocs = 0;
  let importedMeta = 0;
  let skippedMeta = 0;
  let importedRevisions = 0;
  let skippedRevisions = 0;
  let importedKeys = 0;
  let skippedKeys = 0;
  let finalMcpCalls = v01McpCalls;

  const executePlan = async (tx: Pick<AppDb, 'select' | 'insert' | 'update' | 'delete'>) => {
    const allExistingDocs = await tx
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, space.id))
      .orderBy(asc(schema.documents.path));

    const existingDocById = new Map(allExistingDocs.map((row) => [row.id, row]));
    const existingLiveByLowerPath = new Map(
      allExistingDocs.filter((row) => row.deletedAt === null).map((row) => [row.path.toLowerCase(), row]),
    );
    const existingLiveByLowerStem = new Map(
      allExistingDocs.filter((row) => row.deletedAt === null).map((row) => [docStemLower(row.path), row]),
    );

    // Check stem collisions with existing live documents before making any mutations.
    for (const doc of docs) {
      const stemConflict = existingLiveByLowerStem.get(docStemLower(doc.path));
      if (stemConflict && stemConflict.path.toLowerCase() !== doc.path.toLowerCase()) {
        throw new DocsError(
          'already_exists',
          `Document stem conflict: "${doc.path}" conflicts with existing "${stemConflict.path}"`,
        );
      }
    }

    const existingRevisionRows = await tx
      .select({
        id: schema.revisions.id,
        documentId: schema.revisions.documentId,
        version: schema.revisions.version,
        action: schema.revisions.action,
        actorType: schema.revisions.actorType,
        actorName: schema.revisions.actorName,
        contentHash: schema.revisions.contentHash,
        createdAt: schema.revisions.createdAt,
      })
      .from(schema.revisions)
      .where(eq(schema.revisions.spaceId, space.id));
    const existingRevIds = new Set(existingRevisionRows.map((row) => row.id));
    const existingRevsByDocId = new Map<string, typeof existingRevisionRows>();
    for (const rev of existingRevisionRows) {
      const list = existingRevsByDocId.get(rev.documentId);
      if (list) list.push(rev);
      else existingRevsByDocId.set(rev.documentId, [rev]);
    }

    // Strict 3-condition check matching bootstrap.ts SYSTEM_ACTOR so documents imported via
    // `docs:import` (actorName='CLI Import') or edited by users are NEVER treated as starter seeds.
    const isUntouchedStarterDoc = (existingLive: (typeof allExistingDocs)[number]): boolean => {
      if (
        existingLive.version !== 1 ||
        existingLive.updatedByType !== 'system' ||
        existingLive.updatedByName !== 'system'
      ) {
        return false;
      }
      const revs = existingRevsByDocId.get(existingLive.id) ?? [];
      if (
        revs.length !== 1 ||
        revs[0].version !== 1 ||
        revs[0].action !== 'import' ||
        revs[0].actorType !== 'system' ||
        revs[0].actorName !== 'system'
      ) {
        return false;
      }
      const expectedStarterHash = starterContentHashes.get(existingLive.path.toLowerCase());
      return (
        expectedStarterHash !== undefined &&
        hashNormalizedStarterContent(existingLive.content) === expectedStarterHash
      );
    };

    // Pre-flight conflict check: if a live document in v0.2 was modified by a human/API key
    // (not merely an untouched starter seed) and diverges from the v0.1 source file, abort
    // cleanly with a non-zero exit rather than silently skipping history or overwriting edits.
    const conflicts: Array<{
      path: string;
      existingPath: string;
      existingVersion: number;
      updatedByType: ActorType;
      updatedByName: string;
    }> = [];
    for (const doc of docs) {
      const existingLive = existingLiveByLowerPath.get(doc.path.toLowerCase());
      if (!existingLive) continue;
      if (isUntouchedStarterDoc(existingLive)) continue;
      if (existingLive.contentHash === doc.contentHash) continue;
      conflicts.push({
        path: doc.path,
        existingPath: existingLive.path,
        existingVersion: existingLive.version,
        updatedByType: existingLive.updatedByType,
        updatedByName: existingLive.updatedByName,
      });
    }
    if (conflicts.length > 0) {
      const detailLines = conflicts
        .map(
          (c) =>
            `  - ${c.path} (v0.2 v${c.existingVersion}, last edited by ${c.updatedByType}:${c.updatedByName})`,
        )
        .join('\n');
      throw new DocsError(
        'version_conflict',
        `Migration aborted: ${conflicts.length} document(s) already modified in v0.2 conflict with v0.1 source:\n${detailLines}\n` +
          'Back up or resolve these conflicting documents before re-running migrate:v01 (for a clean upgrade, run migrate:v01 before starting v0.2).',
        { conflicts },
      );
    }

    const existingMetaRows = await tx
      .select()
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.spaceId, space.id));
    const existingMetaByFolder = new Map(existingMetaRows.map((row) => [row.folder, row]));

    const existingKeyRows = await tx
      .select({ id: schema.apiKeys.id, keyHash: schema.apiKeys.keyHash })
      .from(schema.apiKeys);
    const existingKeyIds = new Set(existingKeyRows.map((row) => row.id));
    const existingKeyHashes = new Set(existingKeyRows.map((row) => row.keyHash.toLowerCase()));

    const [existingStats] = await tx
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, space.id))
      .limit(1);
    finalMcpCalls = Math.max(existingStats?.mcpCallCount ?? 0, v01McpCalls);

    let mutated = false;

    const insertMissingRevisions = async (documentId: string, revs: ParsedRevision[]) => {
      for (const rev of revs) {
        const revId = `${documentId}@${rev.version}`;
        if (existingRevIds.has(revId)) {
          skippedRevisions += 1;
          continue;
        }
        if (!dryRun) {
          await tx
            .insert(schema.revisions)
            .values({
              id: revId,
              spaceId: space.id,
              documentId,
              path: rev.path,
              title: rev.title,
              description: rev.description,
              content: rev.content,
              frontmatter: rev.frontmatter,
              contentHash: rev.contentHash,
              version: rev.version,
              action: rev.action,
              summary: rev.summary,
              actorType: rev.actorType,
              actorId: rev.actorId,
              actorName: rev.actorName,
              restoredFrom: rev.restoredFrom,
              createdAt: rev.createdAt,
            })
            .onConflictDoNothing();
        }
        existingRevIds.add(revId);
        importedRevisions += 1;
        mutated = true;
      }
    };

    const insertV01LiveDocument = async (
      doc: ParsedDoc,
      manifestGroup: ParsedManifestGroup | undefined,
      history: ParsedRevision[],
      isReplacement: boolean,
    ) => {
      const latestHistory = history.length > 0 ? history[history.length - 1] : undefined;
      const firstHistory = history.length > 0 ? history[0] : undefined;
      const candidateId =
        manifestGroup && !existingDocById.has(manifestGroup.docId)
          ? manifestGroup.docId
          : newDocId();
      const historyMatchesDisk = Boolean(
        latestHistory && latestHistory.contentHash === doc.contentHash,
      );
      const docVersion = historyMatchesDisk
        ? latestHistory!.version
        : (latestHistory?.version ?? 0) + 1;

      const docCreatedAt = firstHistory?.createdAt ?? now;
      const docUpdatedAt = historyMatchesDisk ? latestHistory!.createdAt : now;
      const updatedByType: ActorType = historyMatchesDisk ? latestHistory!.actorType : 'system';
      const updatedById = historyMatchesDisk ? latestHistory!.actorId : null;
      const updatedByName = historyMatchesDisk ? latestHistory!.actorName : 'v0.1 Migration';

      if (!dryRun) {
        await tx.insert(schema.documents).values({
          id: candidateId,
          spaceId: space.id,
          path: doc.path,
          title: doc.title,
          description: doc.description,
          content: doc.content,
          frontmatter: doc.frontmatter,
          contentHash: doc.contentHash,
          version: docVersion,
          updatedByType,
          updatedById,
          updatedByName,
          createdAt: docCreatedAt,
          updatedAt: docUpdatedAt,
          deletedAt: null,
        });
      }
      if (isReplacement) updatedDocs += 1;
      else importedDocs += 1;
      mutated = true;

      if (history.length > 0) {
        await insertMissingRevisions(candidateId, history);
      }

      if (!historyMatchesDisk) {
        const revId = `${candidateId}@${docVersion}`;
        if (!existingRevIds.has(revId)) {
          if (!dryRun) {
            await tx
              .insert(schema.revisions)
              .values({
                id: revId,
                spaceId: space.id,
                documentId: candidateId,
                path: doc.path,
                title: doc.title,
                description: doc.description,
                content: doc.content,
                frontmatter: doc.frontmatter,
                contentHash: doc.contentHash,
                version: docVersion,
                action: 'import',
                summary: 'Migrated from v0.1 content/docs',
                actorType: 'system',
                actorId: null,
                actorName: 'v0.1 Migration',
                createdAt: now,
              })
              .onConflictDoNothing();
          }
          existingRevIds.add(revId);
          importedRevisions += 1;
        }
      }
    };

    // 1. Live documents from content/docs/ + matching v0.1 revision histories.
    for (const doc of docs) {
      const lowerPath = doc.path.toLowerCase();
      const manifestGroup = liveManifestByLowerPath.get(lowerPath);
      const history = manifestGroup?.revisions ?? [];

      const existingLive = existingLiveByLowerPath.get(lowerPath);
      if (existingLive) {
        const untouchedStarter = isUntouchedStarterDoc(existingLive);
        const existingRevs = existingRevsByDocId.get(existingLive.id) ?? [];

        if (untouchedStarter) {
          // Untouched v0.2 starter doc: if content matches and there is no v0.1 history to backfill, skip.
          if (history.length === 0 && existingLive.contentHash === doc.contentHash) {
            skippedDocs += 1;
            continue;
          }
          // Replace untouched starter doc + dummy starter revision cleanly with the v0.1 doc & full history.
          if (!dryRun) {
            await tx.delete(schema.documents).where(eq(schema.documents.id, existingLive.id));
          }
          for (const rev of existingRevs) {
            existingRevIds.delete(rev.id);
          }
          existingRevsByDocId.delete(existingLive.id);
          existingDocById.delete(existingLive.id);
          existingLiveByLowerPath.delete(lowerPath);

          await insertV01LiveDocument(doc, manifestGroup, history, true);
          continue;
        }

        // Non-starter existing doc with identical contentHash (conflicts were already rejected pre-flight).
        if (history.length === 0) {
          skippedDocs += 1;
          continue;
        }

        if (manifestGroup && existingLive.id === manifestGroup.docId) {
          await insertMissingRevisions(existingLive.id, history);
          skippedDocs += 1;
          continue;
        }

        // Same contentHash under a different docId (e.g. manually imported identical file before migrate:v01):
        // backfill full v0.1 history without dropping any existing revisions.
        const alreadyBackfilled = history.every((h) =>
          existingRevs.some(
            (r) =>
              r.action === h.action &&
              r.contentHash === h.contentHash &&
              r.createdAt.getTime() === h.createdAt.getTime(),
          ),
        );
        if (alreadyBackfilled) {
          skippedRevisions += history.length;
          skippedDocs += 1;
          continue;
        }

        const isSingleRedundantSnapshot =
          existingLive.version === 1 &&
          existingRevs.length === 1 &&
          existingRevs[0].contentHash === doc.contentHash;
        if (isSingleRedundantSnapshot && manifestGroup && !existingDocById.has(manifestGroup.docId)) {
          if (!dryRun) {
            await tx.delete(schema.documents).where(eq(schema.documents.id, existingLive.id));
          }
          for (const rev of existingRevs) {
            existingRevIds.delete(rev.id);
          }
          existingRevsByDocId.delete(existingLive.id);
          existingDocById.delete(existingLive.id);
          existingLiveByLowerPath.delete(lowerPath);

          await insertV01LiveDocument(doc, manifestGroup, history, true);
          continue;
        }

        const maxV01Version = history.reduce((max, rev) => Math.max(max, rev.version), 0);
        if (!dryRun) {
          const sortedDesc = [...existingRevs].sort((a, b) => b.version - a.version);
          for (const rev of sortedDesc) {
            const shiftedVersion = rev.version + maxV01Version;
            const shiftedId = `${existingLive.id}@${shiftedVersion}`;
            await tx
              .update(schema.revisions)
              .set({ id: shiftedId, version: shiftedVersion })
              .where(eq(schema.revisions.id, rev.id));
            existingRevIds.delete(rev.id);
            existingRevIds.add(shiftedId);
          }
          await tx
            .update(schema.documents)
            .set({ version: existingLive.version + maxV01Version, updatedAt: now })
            .where(eq(schema.documents.id, existingLive.id));
        } else {
          for (const rev of existingRevs) {
            existingRevIds.delete(rev.id);
            existingRevIds.add(`${existingLive.id}@${rev.version + maxV01Version}`);
          }
        }
        await insertMissingRevisions(existingLive.id, history);
        skippedDocs += 1;
        continue;
      }

      await insertV01LiveDocument(doc, manifestGroup, history, false);
    }

    // 2. Soft-deleted documents from v0.1 manifest + their historical revisions.
    for (const group of deletedManifestGroups) {
      if (group.revisions.length === 0) continue;
      const latest = group.revisions[group.revisions.length - 1];
      const first = group.revisions[0];

      if (!existingDocById.has(group.docId)) {
        if (!dryRun) {
          await tx.insert(schema.documents).values({
            id: group.docId,
            spaceId: space.id,
            path: group.path,
            title: latest.title,
            description: latest.description,
            content: latest.content,
            frontmatter: latest.frontmatter,
            contentHash: latest.contentHash,
            version: latest.version,
            updatedByType: latest.actorType,
            updatedById: latest.actorId,
            updatedByName: latest.actorName,
            createdAt: first.createdAt,
            updatedAt: group.updatedAt,
            deletedAt: group.updatedAt,
          });
        }
        importedDeletedDocs += 1;
        mutated = true;
      }

      await insertMissingRevisions(group.docId, group.revisions);
    }

    // 3. Folder meta.json rows in strict ascending folder order.
    const sortedMetas = [...metas].sort((a, b) => a.folder.localeCompare(b.folder));
    for (const metaEntry of sortedMetas) {
      const existing = existingMetaByFolder.get(metaEntry.folder);
      if (existing) {
        if (canonicalJson(existing.meta) === canonicalJson(metaEntry.meta)) {
          skippedMeta += 1;
          continue;
        }
        if (!dryRun) {
          await tx
            .update(schema.folderMeta)
            .set({
              meta: metaEntry.meta,
              version: existing.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.folderMeta.spaceId, space.id),
                eq(schema.folderMeta.folder, metaEntry.folder),
              ),
            );
        }
        importedMeta += 1;
        mutated = true;
      } else {
        if (!dryRun) {
          await tx.insert(schema.folderMeta).values({
            spaceId: space.id,
            folder: metaEntry.folder,
            meta: metaEntry.meta,
            version: 1,
            updatedAt: now,
          });
        }
        importedMeta += 1;
        mutated = true;
      }
    }

    // 4. API keys from .nextstian/api-keys.json bound to the resolved Owner user.
    for (const key of v01Keys) {
      if (existingKeyIds.has(key.id) || existingKeyHashes.has(key.keyHash)) {
        skippedKeys += 1;
        continue;
      }
      if (!dryRun) {
        await tx
          .insert(schema.apiKeys)
          .values({
            id: key.id,
            userId: owner.id,
            name: key.name,
            keyPrefix: key.keyPrefix,
            keyHash: key.keyHash,
            scopes: key.scopes,
            pathPrefixes: key.pathPrefixes,
            lastUsedAt: key.lastUsedAt,
            createdAt: key.createdAt,
            revokedAt: key.revokedAt,
          })
          .onConflictDoNothing();
      }
      existingKeyIds.add(key.id);
      existingKeyHashes.add(key.keyHash);
      importedKeys += 1;
      mutated = true;
    }

    // 5. Mark space seededAt and synchronize space_stats.
    if (!dryRun) {
      const needsSeededStamp = space.seededAt === null;
      const shouldBumpVersion = mutated;
      let newSpaceVersion = space.version;

      if (shouldBumpVersion || needsSeededStamp) {
        const [updatedSpace] = await tx
          .update(schema.spaces)
          .set({
            version: shouldBumpVersion
              ? sql`${schema.spaces.version} + 1`
              : sql`${schema.spaces.version}`,
            seededAt: space.seededAt ?? now,
            updatedAt: now,
          })
          .where(eq(schema.spaces.id, space.id))
          .returning({ version: schema.spaces.version });
        newSpaceVersion = updatedSpace?.version ?? space.version;
      }

      const liveDocs = await tx
        .select({
          path: schema.documents.path,
          version: schema.documents.version,
          title: schema.documents.title,
        })
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));

      const [revCountRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.revisions)
        .where(eq(schema.revisions.spaceId, space.id));

      const revisionCount = revCountRow?.count ?? 0;
      const sig = contentSignature(liveDocs);

      await tx
        .insert(schema.spaceStats)
        .values({
          spaceId: space.id,
          version: newSpaceVersion,
          docCount: liveDocs.length,
          revisionCount,
          mcpCallCount: finalMcpCalls,
          contentSignature: sig,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.spaceStats.spaceId,
          set: {
            version: newSpaceVersion,
            docCount: liveDocs.length,
            revisionCount,
            mcpCallCount: finalMcpCalls,
            contentSignature: sig,
            updatedAt: now,
          },
        });
    }
  };

  if (dryRun) {
    await executePlan(db);
  } else {
    await db.transaction(async (tx) => {
      await executePlan(tx);
    });
  }

  return {
    dryRun,
    fromDir,
    spaceSlug,
    ownerId: owner.id,
    ownerEmail: owner.email,
    importedDocs,
    updatedDocs,
    skippedDocs,
    importedDeletedDocs,
    importedMeta,
    skippedMeta,
    importedRevisions,
    skippedRevisions,
    importedKeys,
    skippedKeys,
    mcpCallCount: finalMcpCalls,
  };
}

function loadLocalEnvIfPresent(): void {
  const loader = (process as typeof process & { loadEnvFile?: (filePath?: string) => void }).loadEnvFile;
  if (typeof loader !== 'function') return;
  for (const candidate of ['.env.local', '.env']) {
    try {
      loader(path.resolve(candidate));
    } catch {
      // Ignore missing or unreadable optional env files.
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnvIfPresent();
  const args = parseMigrateArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  try {
    const report = await migrateV01({
      fromDir: args.fromDir,
      ownerEmail: args.ownerEmail,
      spaceSlug: args.spaceSlug,
      dryRun: args.dryRun,
    });

    const prefix = report.dryRun ? '[migrate:v01][dry-run]' : '[migrate:v01]';
    console.log(`${prefix} Source: ${report.fromDir}`);
    console.log(`${prefix} Target space: ${report.spaceSlug} | Owner: ${report.ownerEmail}`);
    console.log(
      `${prefix} Documents: ${report.importedDocs} imported, ${report.updatedDocs} updated, ` +
        `${report.skippedDocs} skipped, ${report.importedDeletedDocs} historical deleted preserved`,
    );
    console.log(
      `${prefix} Folder meta: ${report.importedMeta} imported/updated, ${report.skippedMeta} skipped`,
    );
    console.log(
      `${prefix} Revisions: ${report.importedRevisions} imported, ${report.skippedRevisions} skipped`,
    );
    console.log(
      `${prefix} API keys: ${report.importedKeys} migrated (bound to owner), ${report.skippedKeys} skipped`,
    );
    console.log(`${prefix} MCP call count synced: ${report.mcpCallCount}`);
    if (report.dryRun) {
      console.log(`${prefix} Dry run complete — no database writes were performed.`);
    }
  } finally {
    await closeDb();
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((error) => {
    console.error('[migrate:v01] Failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

/**
 * Prototype of the realtime room for PR 1 of docs/planning/2027-01-01-realtime-collab-plan.md.
 * It lives with the tests and is not imported by the app. PR 2 moves it into `lib/` behind the
 * global switch. The room never owns content: it starts from the latest saved version and every
 * save goes through `replaceDoc` with the room's base version.
 */
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { Server, type Connection, type Document } from '@hocuspocus/server';
import { prosemirrorToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { and, eq, isNull } from 'drizzle-orm';
import * as Y from 'yjs';
import type { UserPrincipal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import type { DocumentRow } from '@/lib/db/schema';
import { assertPageAccess } from '@/lib/docs/page-permissions';
import { getPrincipalMemberRole, replaceDoc } from '@/lib/docs/service';
import { openBlockDocument, verifyBlockDocument, type BlockDocument } from '@/lib/editor/document';
import { DocsError } from '@/lib/errors';

export const FIELD = 'default';
export const CLOSE_REVOKED = 'permission-revoked';
export const CLOSE_REBUILT = 'room-rebuilt';
export const DENY_STALE = 'stale-generation';
/** Sent after the server writes a new version into a room; the client echoes it once applied. */
export const INJECTED = 'injected';
export const INJECTED_ACK = 'injected-ack';

export interface RealtimeOptions {
  /** Session lookup; stands in for the signed-in cookie in PR 2. */
  resolveSession: (token: string) => UserPrincipal | null;
  port?: number;
  /** Full recheck of every connection. */
  sweepMs?: number;
  /** How long one connection's permission check is trusted for incoming messages. */
  authTtlMs?: number;
  saveDebounceMs?: number;
  saveMaxDebounceMs?: number;
  /** How long an external write waits for the room to save first. */
  flushTimeoutMs?: number;
}

interface Context {
  principal: UserPrincipal;
  token: string;
  pageId: string;
  checkedAt: number;
  revoked: boolean;
  /** The last injection this client confirmed it had applied. */
  acked: number;
  /** Set by the client's sync step 1, so the reply can be followed by the current injection. */
  syncing: boolean;
}

interface Base {
  source: string;
  version: number;
  block: BlockDocument;
}

interface Room {
  pageId: string;
  spaceId: string;
  generation: string;
  doc?: Document;
  base?: Base;
  /** The server's own clock after each version it wrote into the room. */
  injections: number[];
  lastEditor?: Context;
  lock: Promise<unknown>;
  /** Set when nobody with edit rights is left to save the room's changes. */
  conflict?: string;
}

const LOCAL = { source: 'local', skipStoreHooks: true } as const;

async function loadRow(pageId: string): Promise<DocumentRow | undefined> {
  const db = await ensureDbReady();
  const [row] = await db
    .select()
    .from(schema.documents)
    .where(and(eq(schema.documents.id, pageId), isNull(schema.documents.deletedAt)))
    .limit(1);
  return row;
}

/** The same rule as a block editor save: edit access to the page and every ancestor readable. */
export async function canEditPage(principal: UserPrincipal, pageId: string): Promise<boolean> {
  const db = await ensureDbReady();
  const row = await loadRow(pageId);
  if (!row) return false;
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, row.spaceId)).limit(1);
  if (!space?.blockEditor) return false;
  try {
    const role = await getPrincipalMemberRole(db, principal, space.id);
    await assertPageAccess(db, principal, space, role, row, 'edit', row.path);
    return true;
  } catch {
    return false;
  }
}

function openBase(row: DocumentRow): Base | null {
  const opened = openBlockDocument(row.content, row.path.endsWith('.md') ? 'md' : 'mdx');
  return opened.ok ? { source: row.content, version: row.version, block: opened.document } : null;
}

function roomSource(room: Room): string | null {
  if (!room.doc || !room.base) return null;
  const node = yXmlFragmentToProseMirrorRootNode(room.doc.getXmlFragment(FIELD), room.base.block.schema);
  const checked = verifyBlockDocument(room.base.block, node);
  return checked.ok ? checked.source : null;
}

const rejection = (code: number, reason: string) => Object.assign(new Error(reason), { code, reason });

export interface Realtime {
  url: string;
  port: number;
  /** The room name a page load hands to the browser. */
  join(pageId: string): Promise<string>;
  /** Called after a permission, membership or session change in a space commits. */
  accessChanged(spaceId?: string): Promise<void>;
  /** Saves the room now, under the room lock. */
  flush(pageId: string): Promise<void>;
  /** MCP, REST, source saves, restores: save the room, write, then update or rebuild the room. */
  externalWrite<T>(pageId: string, write: () => Promise<T>): Promise<T>;
  conflictOf(pageId: string): string | undefined;
  /** The page's current room name, without creating one. */
  roomName(pageId: string): string | undefined;
  /** How many versions the server has written into the page's current room. */
  injectionsOf(pageId: string): number;
  stop(options?: { crash?: boolean }): Promise<void>;
}

export async function startRealtime(options: RealtimeOptions): Promise<Realtime> {
  const boot = randomUUID().slice(0, 8);
  let counter = 0;
  const nextGeneration = () => `${boot}.${++counter}`;
  const rooms = new Map<string, Room>();
  const authTtlMs = options.authTtlMs ?? 5_000;
  let crashing = false;

  const roomOf = (documentName: string) => {
    const [pageId, generation] = documentName.split(':');
    const room = rooms.get(pageId);
    return room && room.generation === generation ? room : undefined;
  };

  function withLock<T>(room: Room, task: () => Promise<T>): Promise<T> {
    const run = room.lock.then(task, task);
    room.lock = run.catch(() => undefined);
    return run;
  }

  const stillAllowed = async (context: Context) =>
    !context.revoked && !!options.resolveSession(context.token) && (await canEditPage(context.principal, context.pageId));

  /** The last person who changed the content, or anyone still in the room who may edit. */
  async function saver(room: Room): Promise<UserPrincipal | undefined> {
    const candidates = [room.lastEditor, ...(room.doc?.getConnections() ?? []).map((c) => c.context as Context)];
    for (const context of candidates) {
      if (context && (await stillAllowed(context))) return context.principal;
    }
    return undefined;
  }

  /** Must run under the room lock. */
  async function saveNow(room: Room): Promise<void> {
    const { doc, base } = room;
    if (crashing || !doc || !base) return;
    const source = roomSource(room);
    if (source === null) {
      room.conflict = 'unsavable';
      return;
    }
    if (source === base.source) return;
    const principal = await saver(room);
    if (!principal) {
      room.conflict = 'no-editor';
      return;
    }
    const row = await loadRow(room.pageId);
    if (!row) return;
    const [space] = await (await ensureDbReady())
      .select({ slug: schema.spaces.slug })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, row.spaceId));
    const saved = await replaceDoc(principal, {
      space: space.slug,
      path: row.path,
      content: source,
      expectedVersion: base.version,
      editor: 'blocks',
      autosave: true,
    });
    /* Rebuilt meanwhile: the new room starts from the latest version by itself. */
    if (room.doc !== doc) return;
    const opened = openBlockDocument(source, base.block.format);
    if (!opened.ok) throw new Error(opened.reason);
    room.base = { source, version: saved.version, block: opened.document };
    room.conflict = undefined;
  }

  const server = new Server<Context>({
    port: options.port ?? 0,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    debounce: options.saveDebounceMs ?? 2_000,
    maxDebounce: options.saveMaxDebounceMs ?? 10_000,
    unloadImmediately: true,

    async onAuthenticate({ token, documentName }) {
      const [pageId, generation] = documentName.split(':');
      const room = rooms.get(pageId);
      if (!room || room.generation !== generation) throw rejection(4409, DENY_STALE);
      const principal = options.resolveSession(token);
      if (!principal) throw rejection(4401, 'unauthenticated');
      if (!(await canEditPage(principal, pageId))) throw rejection(4403, 'forbidden');
      return { principal, token, pageId, checkedAt: Date.now(), revoked: false, acked: 0, syncing: false } satisfies Context;
    },

    /* The server builds the room from the latest saved version, once; clients never seed it. */
    async onLoadDocument({ document, documentName }) {
      const room = roomOf(documentName);
      if (!room) throw rejection(4409, DENY_STALE);
      const row = await loadRow(room.pageId);
      const base = row && openBase(row);
      if (!base) throw rejection(4422, 'source-mode-only');
      prosemirrorToYXmlFragment(base.block.schema.nodeFromJSON(base.block.content), document.getXmlFragment(FIELD));
      room.doc = document;
      room.base = base;
      room.injections = [];
      return document;
    },

    /* A client that reconnects says what it has; edits it made before an injection are suspect. */
    async beforeSync({ connection, documentName, type, payload }) {
      const room = roomOf(documentName);
      if (!room?.doc || type !== 0) return;
      const context = connection.context as Context;
      const seen = Y.decodeStateVector(payload).get(room.doc.clientID) ?? 0;
      context.acked = room.injections.filter((clock) => clock <= seen).length;
      context.syncing = true;
    },

    /* Sent after the sync reply, so the echo proves the client has applied every injection. */
    async afterHandleMessage({ connection, documentName }) {
      const room = roomOf(documentName);
      const context = connection.context as Context;
      if (!room || !context.syncing) return;
      context.syncing = false;
      connection.sendStateless(`${INJECTED}:${room.injections.length}`);
    },

    async beforeHandleMessage({ context }) {
      const current = context as Context;
      if (current.revoked) throw rejection(4403, CLOSE_REVOKED);
      if (Date.now() - current.checkedAt > authTtlMs) {
        if (!(await stillAllowed(current))) {
          current.revoked = true;
          throw rejection(4403, CLOSE_REVOKED);
        }
        current.checkedAt = Date.now();
      }
    },

    /* Names in the presence list come from the session, never from the browser. */
    async beforeHandleAwareness({ states, context }) {
      const principal = (context as Context | undefined)?.principal;
      for (const state of states.values()) {
        state.user = principal ? { id: principal.userId, name: principal.name } : undefined;
      }
    },

    async onChange({ documentName, connection, transactionOrigin }) {
      const room = roomOf(documentName);
      if (!room || !connection || transactionOrigin === LOCAL) return;
      const context = connection.context as Context;
      /* Typed before this client saw the new version, so the merge may drop it: hand it back. */
      if (context.acked < room.injections.length) {
        rebuild(room);
        return;
      }
      room.lastEditor = context;
    },

    async onStateless({ connection, documentName, payload }) {
      const room = roomOf(documentName);
      const [kind, id] = payload.split(':');
      const context = connection.context as Context;
      if (room && kind === INJECTED_ACK && Number(id) <= room.injections.length) context.acked = Math.max(context.acked, Number(id));
    },

    async onStoreDocument({ documentName }) {
      const room = roomOf(documentName);
      /* A room from an older generation is never saved: its content was handed back instead. */
      if (room) await withLock(room, () => saveNow(room));
    },

    async afterUnloadDocument({ documentName }) {
      const room = roomOf(documentName);
      if (!room) return;
      /* A new Yjs document is built next time, so old client state must never merge into it. */
      room.doc = undefined;
      room.base = undefined;
      room.generation = nextGeneration();
    },
  });

  await server.listen();
  const port = server.address.port;
  /* A stopped process takes its sockets with it; an in-process stop has to drop them itself. */
  const sockets = new Set<Duplex>();
  server.httpServer.on('upgrade', (_request, socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  function closeAll(document: Document | undefined, reason: string, filter: (context: Context) => boolean = () => true) {
    for (const connection of document?.getConnections() ?? []) {
      const context = connection.context as Context;
      if (!filter(context)) continue;
      context.revoked ||= reason === CLOSE_REVOKED;
      (connection as Connection).close({ code: 4000, reason } as CloseEvent);
    }
  }

  function rebuild(room: Room) {
    const old = room.doc;
    room.generation = nextGeneration();
    room.doc = undefined;
    room.base = undefined;
    closeAll(old, CLOSE_REBUILT);
  }

  async function recheck(room: Room) {
    const connections = room.doc?.getConnections() ?? [];
    await Promise.all(
      connections.map(async (connection) => {
        const context = connection.context as Context;
        if (await stillAllowed(context)) context.checkedAt = Date.now();
        else closeAll(room.doc, CLOSE_REVOKED, (other) => other === context);
      }),
    );
  }

  async function accessChanged(spaceId?: string) {
    await Promise.all([...rooms.values()].filter((room) => !spaceId || room.spaceId === spaceId).map(recheck));
  }

  const sweep = setInterval(() => void accessChanged().catch(() => undefined), options.sweepMs ?? 30_000);
  sweep.unref();

  return {
    url: `ws://127.0.0.1:${port}`,
    port,

    async join(pageId) {
      let room = rooms.get(pageId);
      if (!room) {
        const row = await loadRow(pageId);
        if (!row) throw new DocsError('not_found', 'Document or space not found');
        room = {
          pageId,
          spaceId: row.spaceId,
          generation: nextGeneration(),
          injections: [],
          lock: Promise.resolve(),
        };
        rooms.set(pageId, room);
      }
      return `${pageId}:${room.generation}`;
    },

    accessChanged,

    async flush(pageId) {
      const room = rooms.get(pageId);
      if (room) await withLock(room, () => saveNow(room));
    },

    async externalWrite(pageId, write) {
      const room = rooms.get(pageId);
      if (!room) return write();
      return withLock(room, async () => {
        if (room.doc) {
          let timer: NodeJS.Timeout | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new DocsError('version_conflict', 'The page is being edited; try again')),
              options.flushTimeoutMs ?? 2_000,
            );
          });
          try {
            await Promise.race([saveNow(room), timeout]);
          } finally {
            clearTimeout(timer);
          }
          if (room.conflict) throw new DocsError('version_conflict', 'The page has unsaved changes; try again');
        }
        const result = await write();
        const row = await loadRow(pageId);
        if (!room.doc) return result;
        const base = row && openBase(row);
        if (!base) {
          rebuild(room);
          return result;
        }
        /* Same content under a new version, such as restoring an identical revision. */
        if (room.base && row.content === room.base.source) {
          room.base = { ...room.base, version: row.version };
          return result;
        }
        /*
         * The room holds exactly the version the write replaced, so nothing unsaved is in it:
         * apply the new version as a minimal change. Edits still on their way are caught by the
         * injection acknowledgement.
         */
        if (room.base && roomSource(room) === room.base.source) {
          const next = base.block.schema.nodeFromJSON(base.block.content);
          const doc = room.doc;
          doc.transact(() => updateYFragment(doc, doc.getXmlFragment(FIELD), next, { mapping: new Map(), isOMark: new Map() }), LOCAL);
          room.base = base;
          if (roomSource(room) === base.source) {
            room.injections.push(Y.getState(doc.store, doc.clientID));
            doc.broadcastStateless(`${INJECTED}:${room.injections.length}`);
            return result;
          }
        }
        /* The room has unsaved typing, or the update did not land exactly: rebuild and hand it back. */
        rebuild(room);
        return result;
      });
    },

    conflictOf: (pageId) => rooms.get(pageId)?.conflict,
    roomName: (pageId) => {
      const room = rooms.get(pageId);
      return room && `${pageId}:${room.generation}`;
    },
    injectionsOf: (pageId) => rooms.get(pageId)?.injections.length ?? 0,

    async stop(stopOptions) {
      clearInterval(sweep);
      crashing = stopOptions?.crash === true;
      await server.destroy();
      for (const socket of sockets) socket.destroy();
    },
  };
}

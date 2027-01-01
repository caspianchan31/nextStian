/**
 * Realtime rooms, moved here from the PR 1 prototype. The room never owns content: it starts from
 * the latest saved version and every save goes through `replaceDoc` with the room's base version.
 * Sockets come in through `accept`, which only lib/realtime/entry.ts calls after its checks.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  Hocuspocus,
  type Connection,
  type DirectConnection,
  type Document,
  type WebSocketLike,
} from '@hocuspocus/server';
import { prosemirrorToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { and, eq, isNull } from 'drizzle-orm';
import type { RawData, WebSocket } from 'ws';
import * as Y from 'yjs';
import { resolvePrincipal } from '@/lib/auth/principal';
import type { UserPrincipal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import type { DocumentRow } from '@/lib/db/schema';
import { assertPageAccess } from '@/lib/docs/page-permissions';
import { getPrincipalMemberRole, replaceDoc } from '@/lib/docs/service';
import { openBlockDocument, verifyBlockDocument, type BlockDocument } from '@/lib/editor/document';
import { DocsError } from '@/lib/errors';
import { DEFAULT_REALTIME_LIMITS, type RealtimeLimits } from './config';
import { heldPages, holdingPages, registerRealtimeHooks, unregisterRealtimeHooks, type RealtimeHooks } from './hooks';
import {
  CLOSE_DELETED,
  CLOSE_REBUILT,
  CLOSE_REVOKED,
  DENY_FORBIDDEN,
  DENY_FULL,
  DENY_SOURCE_ONLY,
  DENY_STALE,
  DENY_UNAUTHENTICATED,
  FIELD,
  INJECTED,
  INJECTED_ACK,
  INJECTION_FIELD,
  REALTIME_PATH,
} from './protocol';

export interface RealtimeOptions {
  /** Full recheck of every connection. */
  sweepMs?: number;
  /** How long one connection's permission check is trusted for incoming messages. */
  authTtlMs?: number;
  saveDebounceMs?: number;
  saveMaxDebounceMs?: number;
  /** How long an external write waits for the room to save first. */
  flushTimeoutMs?: number;
  limits?: Partial<RealtimeLimits>;
}

/** Who opened a socket, as the entry found it from the sign-in cookie. */
export interface Identity {
  principal: UserPrincipal;
  /** Cookie and host headers, kept to look the session up again. */
  session: Headers;
}

interface Context extends Identity {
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

/** Someone who changed the room's content since it last saved. */
interface Change {
  context: Context;
  /** The room's change counter at this person's latest change. */
  seq: number;
}

interface Room {
  pageId: string;
  spaceId: string;
  /** The page's path when the room last looked; a change means it moved and access is rechecked. */
  path: string;
  generation: string;
  /** Last time a page load or a connection asked for this room. */
  touchedAt: number;
  doc?: Document;
  base?: Base;
  /** Bytes of updates the current document has taken in, counted against `maxRoomBytes`. */
  bytes: number;
  overflowing: boolean;
  /** Keeps an empty room in memory for `roomIdleMs`. */
  hold?: { connection: DirectConnection; timer: NodeJS.Timeout };
  /** The server's own clock after each version it wrote into the room. */
  injections: number[];
  /** Who changed the content since the last save, the most recent last. */
  changes: Map<string, Change>;
  changeSeq: number;
  /** The version this generation saved last, so its next save folds into the same revision. */
  run?: { generation: string; version: number };
  lock: Promise<unknown>;
  /** A save an external write stopped waiting for; the lock is held until it ends. */
  draining?: Promise<unknown>;
  /**
   * Why the room's changes are not saved: `no-editor` when nobody left may edit, `unsavable`
   * when the content does not convert back. A room whose page moved on without it (a save that
   * hits a version conflict) is never kept: it is rebuilt at once and its changes handed back.
   */
  conflict?: string;
  /** A background catch up with the latest version is queued under the lock. */
  catchingUp?: boolean;
}

export interface RealtimeStatus {
  rooms: number;
  connections: number;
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

/** The signed-in user behind a cookie; API keys and anonymous requests never count. */
export async function sessionUser(headers: Headers): Promise<UserPrincipal | null> {
  const principal = await resolvePrincipal(headers);
  return principal.kind === 'user' ? principal : null;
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

/* Clients read `reason`; an empty message keeps Hocuspocus from logging every expected refusal. */
const rejection = (code: number, reason: string) => Object.assign(new Error(), { code, reason });

function bytesOf(data: RawData): Uint8Array {
  const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

export interface Realtime extends RealtimeHooks {
  readonly limits: RealtimeLimits;
  /** Takes over a socket the entry has authenticated. */
  accept(socket: WebSocket, request: IncomingMessage, identity: Identity): void;
  /**
   * The room name a page load hands to the browser, or null when this user may not edit the
   * page live or no room is free; the editor then stays in single-user mode.
   */
  join(principal: UserPrincipal, pageId: string): Promise<string | null>;
  /** Called after a permission, membership or session change in a space commits. */
  accessChanged(spaceId?: string): Promise<void>;
  /** Saves the room now, under the room lock. */
  flush(pageId: string): Promise<void>;
  /**
   * MCP, REST, source saves, restores, proposals, imports, moves, deletes: save the rooms, write,
   * then update or rebuild the rooms.
   */
  externalWrite<T>(pageIds: string | readonly string[], write: () => Promise<T>): Promise<T>;
  conflictOf(pageId: string): string | undefined;
  /** The page's current room name, without creating one. */
  roomName(pageId: string): string | undefined;
  /** How many versions the server has written into the page's current room. */
  injectionsOf(pageId: string): number;
  /** Whether the page's document is in memory. */
  isLoaded(pageId: string): boolean;
  status(): RealtimeStatus;
  /** Saves and closes every room; `crash` drops unsaved changes the way a killed process does. */
  stop(options?: { crash?: boolean }): Promise<void>;
}

export async function startRealtime(options: RealtimeOptions = {}): Promise<Realtime> {
  const limits: RealtimeLimits = { ...DEFAULT_REALTIME_LIMITS, ...options.limits };
  const boot = randomUUID().slice(0, 8);
  let counter = 0;
  const nextGeneration = () => `${boot}.${++counter}`;
  const rooms = new Map<string, Room>();
  const sockets = new Set<WebSocket>();
  const authTtlMs = options.authTtlMs ?? 5_000;
  let crashing = false;
  let stopping = false;

  const roomOf = (documentName: string) => {
    const [pageId, generation] = documentName.split(':');
    const room = rooms.get(pageId);
    return room && room.generation === generation ? room : undefined;
  };

  function withLock<T>(room: Room, task: () => Promise<T>): Promise<T> {
    const run = room.lock.then(task, task);
    room.lock = run.catch(() => undefined).then(() => room.draining);
    return run;
  }

  /** The session must still be live and belong to the same user, who must still be able to edit. */
  async function stillAllowed(context: Context): Promise<boolean> {
    if (context.revoked) return false;
    const user = await sessionUser(context.session);
    if (!user || user.userId !== context.principal.userId) return false;
    context.principal = user;
    return canEditPage(user, context.pageId);
  }

  function connectionsOf(userId: string): number {
    let total = 0;
    for (const room of rooms.values()) {
      for (const connection of room.doc?.getConnections() ?? []) {
        if ((connection.context as Context).principal.userId === userId) total += 1;
      }
    }
    return total;
  }

  /**
   * Who a save is written as, checked right before it: the last person who changed the content,
   * then the others who changed it, newest first, then anyone still in the room who may edit.
   */
  async function* savers(room: Room): AsyncGenerator<UserPrincipal> {
    const tried = new Set<Context>();
    const changed = [...room.changes.values()].reverse().map((change) => change.context);
    const present = (room.doc?.getConnections() ?? []).map((connection) => connection.context as Context);
    for (const context of [...changed, ...present]) {
      if (!context.principal || tried.has(context)) continue;
      tried.add(context);
      if (await stillAllowed(context)) yield context.principal;
    }
  }

  function participantsOf(room: Room): string[] {
    return [...new Set([...room.changes.values()].map((change) => change.context.principal.userId))];
  }

  /** Must run under the room lock. */
  async function saveNow(room: Room): Promise<void> {
    const { doc, base } = room;
    if (crashing || !doc || !base) return;
    const upTo = room.changeSeq;
    const saved = () => {
      for (const [userId, change] of room.changes) {
        if (change.seq <= upTo) room.changes.delete(userId);
      }
    };
    const source = roomSource(room);
    if (source === null) {
      room.conflict = 'unsavable';
      return;
    }
    if (source === base.source) {
      saved();
      return;
    }
    const row = await loadRow(room.pageId);
    if (!row) return;
    const [space] = await (await ensureDbReady())
      .select({ slug: schema.spaces.slug })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, row.spaceId));
    const generation = room.generation;
    const participants = participantsOf(room);
    let written: { version: number } | undefined;
    for await (const principal of savers(room)) {
      try {
        written = await holdingPages([room.pageId], () =>
          replaceDoc(
            principal,
            { space: space.slug, path: row.path, content: source, expectedVersion: base.version, editor: 'blocks', autosave: true },
            { room: { participants, runVersion: room.run?.generation === generation ? room.run.version : undefined } },
          ),
        );
        break;
      } catch (error) {
        /* Lost access between the check and the write: the next person in line may still save. */
        if (error instanceof DocsError && (error.code === 'forbidden' || error.code === 'not_found')) continue;
        if (error instanceof DocsError && error.code === 'version_conflict') {
          /* The page moved on without the room: freeze it, start over, hand the changes back. */
          if (room.doc === doc) rebuild(room);
          return;
        }
        throw error;
      }
    }
    if (!written) {
      room.conflict = 'no-editor';
      return;
    }
    /* Rebuilt meanwhile: the new room starts from the latest version by itself. */
    if (room.doc !== doc) return;
    const opened = openBlockDocument(source, base.block.format);
    if (!opened.ok) throw new Error(opened.reason);
    room.base = { source, version: written.version, block: opened.document };
    room.run = { generation, version: written.version };
    saved();
    room.conflict = undefined;
  }

  async function release(room: Room): Promise<void> {
    const hold = room.hold;
    if (!hold) return;
    room.hold = undefined;
    clearTimeout(hold.timer);
    await hold.connection.disconnect();
  }

  /* Holding a server-side connection keeps Hocuspocus from unloading the document. */
  async function holdEmpty(room: Room, document: Document): Promise<void> {
    if (stopping || limits.roomIdleMs <= 0 || room.doc !== document) return;
    if (room.hold) {
      room.hold.timer.refresh();
      return;
    }
    const connection = await hocuspocus.openDirectConnection(document.name, {} as Context);
    if (room.hold || room.doc !== document || stopping) {
      await connection.disconnect();
      return;
    }
    const timer = setTimeout(() => void release(room).catch(() => undefined), limits.roomIdleMs);
    timer.unref();
    room.hold = { connection, timer };
  }

  const hocuspocus = new Hocuspocus<Context>({
    quiet: true,
    debounce: options.saveDebounceMs ?? 2_000,
    maxDebounce: options.saveMaxDebounceMs ?? 10_000,
    unloadImmediately: true,
    timeout: limits.idleTimeoutMs,
    authenticationTimeout: limits.authenticationTimeoutMs,
    maxUnauthenticatedQueueSize: limits.maxMessageBytes,
    maxPendingDocuments: limits.maxConnectionsPerUser,

    async onAuthenticate({ documentName, context }) {
      const identity = context as Partial<Identity> | undefined;
      const [pageId, generation] = documentName.split(':');
      const room = rooms.get(pageId);
      if (!room || room.generation !== generation) throw rejection(4409, DENY_STALE);
      if (!identity?.principal || !identity.session) throw rejection(4401, DENY_UNAUTHENTICATED);
      if (!(await canEditPage(identity.principal, pageId))) throw rejection(4403, DENY_FORBIDDEN);
      const inRoom = room.doc?.getConnections().length ?? 0;
      if (inRoom >= limits.maxConnectionsPerPage || connectionsOf(identity.principal.userId) >= limits.maxConnectionsPerUser) {
        throw rejection(4429, DENY_FULL);
      }
      room.touchedAt = Date.now();
      return {
        principal: identity.principal,
        session: identity.session,
        pageId,
        checkedAt: Date.now(),
        revoked: false,
        acked: 0,
        syncing: false,
      } satisfies Context;
    },

    /* The server builds the room from the latest saved version, once; clients never seed it. */
    async onLoadDocument({ document, documentName }) {
      const room = roomOf(documentName);
      if (!room) throw rejection(4409, DENY_STALE);
      const row = await loadRow(room.pageId);
      const base = row && openBase(row);
      if (!base) throw rejection(4422, DENY_SOURCE_ONLY);
      prosemirrorToYXmlFragment(base.block.schema.nodeFromJSON(base.block.content), document.getXmlFragment(FIELD));
      room.doc = document;
      room.base = base;
      room.path = row.path;
      room.spaceId = row.spaceId;
      room.injections = [];
      room.changes.clear();
      room.run = undefined;
      room.conflict = undefined;
      room.bytes = Y.encodeStateAsUpdate(document).byteLength;
      room.overflowing = false;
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

    async onChange({ documentName, document, connection, transactionOrigin, update }) {
      const room = roomOf(documentName);
      if (!room || room.doc !== document) return;
      room.bytes += update.byteLength;
      /* Save what fits, then start over from the saved version; anything unsaved is handed back. */
      if (room.bytes > limits.maxRoomBytes && !room.overflowing) {
        room.overflowing = true;
        void withLock(room, async () => {
          await saveNow(room).catch(() => undefined);
          if (room.doc === document) rebuild(room);
        }).catch(() => undefined);
      }
      if (!connection || transactionOrigin === LOCAL) return;
      const context = connection.context as Context;
      /* Typed before this client saw the new version, so the merge may drop it: hand it back. */
      if (context.acked < room.injections.length) {
        rebuild(room);
        return;
      }
      room.changes.delete(context.principal.userId);
      room.changes.set(context.principal.userId, { context, seq: ++room.changeSeq });
    },

    /* Changes nobody could save wait for the next editor who comes in. */
    async connected({ documentName, context }) {
      const room = roomOf(documentName);
      if (room?.conflict === 'no-editor' && (context as Partial<Context> | undefined)?.principal) {
        void withLock(room, () => saveNow(room)).catch(() => undefined);
      }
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

    async onDisconnect({ documentName, document, context }) {
      /* Releasing the hold itself disconnects too; only the last browser leaving starts one. */
      if (!(context as Partial<Context> | undefined)?.principal) return;
      const room = roomOf(documentName);
      if (room && document.getConnections().length === 0) await holdEmpty(room, document);
    },

    async afterUnloadDocument({ documentName }) {
      const room = roomOf(documentName);
      /* A new Yjs document is built next time, so old client state must never merge into it. */
      if (room) rooms.delete(room.pageId);
    },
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
    void release(room).catch(() => undefined);
    room.generation = nextGeneration();
    room.touchedAt = Date.now();
    room.doc = undefined;
    room.base = undefined;
    room.changes.clear();
    room.run = undefined;
    room.conflict = undefined;
    closeAll(old, CLOSE_REBUILT);
  }

  /** The page is gone: close the room for good; its name stops working. */
  function remove(room: Room, reason: string) {
    if (rooms.get(room.pageId) === room) rooms.delete(room.pageId);
    void release(room).catch(() => undefined);
    const old = room.doc;
    room.doc = undefined;
    room.base = undefined;
    room.changes.clear();
    closeAll(old, reason);
  }

  /** Must run under the room lock, after a version the room did not write. */
  function ingest(room: Room, row: DocumentRow) {
    const doc = room.doc;
    if (!doc || !room.base) return;
    const base = openBase(row);
    if (!base) {
      rebuild(room);
      return;
    }
    /* Same content under a new version, such as restoring an identical revision. */
    if (row.content === room.base.source) {
      room.base = { ...room.base, version: row.version };
      return;
    }
    /*
     * The room holds exactly the version the write replaced, so nothing unsaved is in it: apply
     * the new version as a minimal change. Edits still on their way are caught by the injection
     * acknowledgement.
     */
    if (roomSource(room) === room.base.source) {
      const next = base.block.schema.nodeFromJSON(base.block.content);
      doc.transact(() => {
        updateYFragment(doc, doc.getXmlFragment(FIELD), next, { mapping: new Map(), isOMark: new Map() });
        /* A version that only deletes would leave the clock where it was; this moves it. */
        doc.getMap(INJECTION_FIELD).set('count', room.injections.length + 1);
      }, LOCAL);
      room.base = base;
      if (roomSource(room) === base.source) {
        room.injections.push(Y.getState(doc.store, doc.clientID));
        /* Hocuspocus batches document updates but sends stateless messages at once. */
        doc.flush();
        doc.broadcastStateless(`${INJECTED}:${room.injections.length}`);
        return;
      }
    }
    /* The room has unsaved typing, or the update did not land exactly: rebuild and hand it back. */
    rebuild(room);
  }

  /**
   * Must run under the room lock. Brings the room to the page's latest saved state after a write
   * it did not make: a new version is written in or the room is rebuilt, a deleted page closes
   * the room, and a moved page has its connections checked again.
   */
  async function adopt(room: Room): Promise<void> {
    const row = await loadRow(room.pageId);
    if (!row) {
      remove(room, CLOSE_DELETED);
      return;
    }
    const moved = row.path !== room.path || row.spaceId !== room.spaceId;
    room.path = row.path;
    room.spaceId = row.spaceId;
    if (room.doc && room.base && row.version !== room.base.version) ingest(room, row);
    if (moved && room.doc) await recheck(room);
  }

  /** Saves the room first so the write sees its content. Must run under the room lock. */
  async function prepare(room: Room): Promise<void> {
    if (!room.doc) return;
    const save = saveNow(room);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), options.flushTimeoutMs ?? 2_000);
    });
    let saved: boolean;
    try {
      saved = await Promise.race([save.then(() => true), timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (!saved) {
      /* The caller gets a conflict now, but nothing else runs in the room until this save ends. */
      room.draining = save
        .catch(() => undefined)
        .finally(() => {
          room.draining = undefined;
        });
      throw new DocsError('version_conflict', 'The page is being edited; try again');
    }
    /*
     * Changes nobody can save (`no-editor`, `unsavable`) do not hold the write up: they stay in
     * the room, so the write's new version rebuilds it and hands them back to whoever is there.
     */
  }

  async function externalWrite<T>(pageIds: string | readonly string[], write: () => Promise<T>): Promise<T> {
    const held = heldPages();
    const ids = [...new Set(typeof pageIds === 'string' ? [pageIds] : pageIds)].filter((id) => !held.has(id)).sort();
    const targets = ids.map((id) => rooms.get(id)).filter((room): room is Room => room !== undefined);
    if (targets.length === 0) return write();
    const run = async () => {
      for (const room of targets) await prepare(room);
      try {
        return await write();
      } finally {
        for (const room of targets) {
          await adopt(room).catch(() => {
            if (room.doc) rebuild(room);
          });
        }
      }
    };
    /* Locks are taken in page ID order, so two writes to overlapping pages cannot deadlock. */
    const locked = (index: number): Promise<T> =>
      index === targets.length ? run() : withLock(targets[index], () => locked(index + 1));
    return holdingPages(ids, () => locked(0));
  }

  function pagesChanged(spaceId: string) {
    const held = heldPages();
    for (const room of rooms.values()) {
      if (room.spaceId !== spaceId || !room.doc || room.catchingUp || held.has(room.pageId)) continue;
      room.catchingUp = true;
      void withLock(room, async () => {
        room.catchingUp = false;
        await adopt(room);
      }).catch(() => {
        room.catchingUp = false;
        if (room.doc) rebuild(room);
      });
    }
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

  /* A room handed to a page load that nobody opened is forgotten again. */
  function pruneUnopened() {
    const cutoff = Date.now() - limits.joinTtlMs;
    for (const [pageId, room] of rooms) {
      if (!room.doc && room.touchedAt < cutoff) rooms.delete(pageId);
    }
  }

  const sweep = setInterval(() => {
    pruneUnopened();
    void accessChanged().catch(() => undefined);
  }, options.sweepMs ?? 30_000);
  sweep.unref();

  const realtime: Realtime = {
    limits,

    accept(socket, request, identity) {
      if (stopping) {
        socket.close(1001, 'shutting-down');
        return;
      }
      /* Hooks see the request without its credentials; the context carries the identity. */
      const headers = new Headers();
      for (const name of ['host', 'origin', 'user-agent']) {
        const value = request.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const hookRequest = new Request(`http://realtime.invalid${request.url ?? REALTIME_PATH}`, { headers });
      const connection = hocuspocus.handleConnection(socket as unknown as WebSocketLike, hookRequest, identity as Context);
      sockets.add(socket);
      /* Pings keep proxies from dropping a quiet socket; the pong counts as activity. */
      /* `ping` throws on a socket that is already closing. */
      const ping = setInterval(() => {
        if (socket.readyState === socket.OPEN) socket.ping();
      }, Math.max(1_000, Math.floor(limits.idleTimeoutMs / 3)));
      ping.unref();
      socket.on('message', (data) => connection.handleMessage(bytesOf(data)));
      socket.on('pong', () => connection.touch());
      socket.on('error', () => socket.terminate());
      socket.once('close', (code, reason) => {
        clearInterval(ping);
        sockets.delete(socket);
        connection.handleClose({ code, reason: reason.toString() } as CloseEvent);
      });
    },

    async join(principal, pageId) {
      if (stopping || !(await canEditPage(principal, pageId))) return null;
      const row = await loadRow(pageId);
      if (!row) return null;
      let room = rooms.get(pageId);
      if (!room) {
        if (rooms.size >= limits.maxRooms) pruneUnopened();
        if (rooms.size >= limits.maxRooms) return null;
        room = {
          pageId,
          spaceId: row.spaceId,
          path: row.path,
          generation: nextGeneration(),
          touchedAt: Date.now(),
          bytes: 0,
          overflowing: false,
          injections: [],
          changes: new Map(),
          changeSeq: 0,
          lock: Promise.resolve(),
        };
        rooms.set(pageId, room);
      }
      room.touchedAt = Date.now();
      return `${pageId}:${room.generation}`;
    },

    accessChanged,

    async flush(pageId) {
      const room = rooms.get(pageId);
      if (room) await withLock(room, () => saveNow(room));
    },

    externalWrite,
    pagesChanged,
    livePages: () => [...rooms.keys()],

    async flushPages(pageIds) {
      const held = heldPages();
      for (const pageId of pageIds) {
        const room = rooms.get(pageId);
        if (room && !held.has(pageId)) await withLock(room, () => saveNow(room));
      }
    },

    conflictOf: (pageId) => rooms.get(pageId)?.conflict,
    roomName: (pageId) => {
      const room = rooms.get(pageId);
      return room && `${pageId}:${room.generation}`;
    },
    injectionsOf: (pageId) => rooms.get(pageId)?.injections.length ?? 0,
    isLoaded: (pageId) => !!rooms.get(pageId)?.doc,

    status: () => ({
      rooms: [...rooms.values()].filter((room) => room.doc).length,
      connections: sockets.size,
    }),

    async stop(stopOptions) {
      stopping = true;
      unregisterRealtimeHooks(realtime);
      clearInterval(sweep);
      crashing = stopOptions?.crash === true;
      await Promise.all([...rooms.values()].map((room) => release(room).catch(() => undefined)));
      await hocuspocus.destroy();
      for (const socket of sockets) socket.terminate();
    },
  };
  /* Writes elsewhere in the process reach the rooms through lib/realtime/hooks.ts. */
  registerRealtimeHooks(realtime);
  return realtime;
}

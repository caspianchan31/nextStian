'use client';

import { useEffect, useRef, useState } from 'react';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type * as Y from 'yjs';
import { colorSlot } from '@/lib/client/person-color';
import {
  CLOSE_DELETED,
  CLOSE_REBUILT,
  CLOSE_REVOKED,
  DENY_FORBIDDEN,
  DENY_UNAUTHENTICATED,
  INJECTED,
  INJECTED_ACK,
} from '@/lib/realtime/protocol';

/**
 * `joining` and `connecting` come before the room is ready, `live` while it syncs, `offline` while
 * the connection is down and the provider retries. Typing offline waits in the local document.
 */
export type RoomPhase = 'off' | 'joining' | 'connecting' | 'live' | 'offline';

/** Why a live room ended without the writer leaving it: `rebuilt` hands back what was not saved. */
export type RoomEnd = 'rebuilt' | 'revoked' | 'deleted';

export interface RoomUser {
  id: string;
  name: string;
}

export interface RoomSession {
  documentId: string;
  room: string;
  provider: HocuspocusProvider;
  ydoc: Y.Doc;
  /** The signed-in user, as the server named them. */
  self: RoomUser;
}

export interface RoomPerson extends RoomUser {
  /** Another tab of the same account. */
  self: boolean;
}

/** A room that is not ready in this time is given up, and the page stays in single-user mode. */
const CONNECT_TIMEOUT_MS = 10_000;
const JOIN_TIMEOUT_MS = 5_000;

interface Options {
  /** The realtime switch as the page was rendered with it. */
  enabled: boolean;
  documentId: string | undefined;
  /** The block editor is open on a page this user may edit. Going false leaves the room. */
  wanted: boolean;
  /** Nothing unsaved is held outside the room, so the editor may switch to it. */
  canStart: boolean;
  /** A live room ended under the writer; the editor decides what to show. */
  onEnd: (documentId: string, reason: RoomEnd) => void;
  /** The writer left a live room, such as by switching to source. */
  onLeave: (documentId: string, state: { unsynced: boolean; others: boolean }) => void;
  /** The server wrote a new version into the room. */
  onInjected: () => void;
}

export interface RealtimeRoom {
  phase: RoomPhase;
  session: RoomSession | null;
  /** Local changes the room has not confirmed yet. */
  unsynced: boolean;
  /** Everyone else in the room, one entry per person. */
  people: RoomPerson[];
}

interface Held {
  documentId: string;
  session: RoomSession | null;
  live: boolean;
  stop: () => void;
}

function peopleOf(session: RoomSession): RoomPerson[] {
  const awareness = session.provider.awareness;
  if (!awareness) return [];
  const seen = new Map<string, RoomPerson>();
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === session.ydoc.clientID) continue;
    const user = (state as { user?: Partial<RoomUser> }).user;
    if (typeof user?.id !== 'string' || seen.has(user.id)) continue;
    seen.set(user.id, { id: user.id, name: typeof user.name === 'string' && user.name ? user.name : '协作者', self: user.id === session.self.id });
  }
  return [...seen.values()];
}

/**
 * Joins the page's realtime room while the block editor is open and the switch is on. Anything that
 * goes wrong before the room is ready leaves the page in single-user mode for this visit.
 */
export function useRealtimeRoom(options: Options): RealtimeRoom {
  const { enabled, documentId, wanted, canStart } = options;
  const [phase, setPhase] = useState<RoomPhase>('off');
  const [session, setSession] = useState<RoomSession | null>(null);
  const [unsynced, setUnsynced] = useState(false);
  const [people, setPeople] = useState<RoomPerson[]>([]);
  const callbacks = useRef(options);
  callbacks.current = options;
  /* Pages whose room could not be used this visit. */
  const unavailable = useRef(new Set<string>());
  const current = useRef<Held | null>(null);

  const active = enabled && !!documentId && wanted;

  useEffect(() => {
    const held = current.current;
    if (held && (!active || held.documentId !== documentId)) {
      const left = held.session;
      const state = { unsynced: !!left?.provider.hasUnsyncedChanges, others: left ? peopleOf(left).length > 0 : false };
      held.stop();
      if (left && held.live && held.documentId === documentId) callbacks.current.onLeave(held.documentId, state);
    }
  }, [active, documentId]);

  useEffect(() => {
    if (!active || !canStart || !documentId || current.current || unavailable.current.has(documentId)) return;
    const pageId = documentId;
    let stopped = false;
    let live = false;
    let provider: HocuspocusProvider | undefined;
    let ydoc: Y.Doc | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const held: Held = {
      documentId: pageId,
      session: null,
      live: false,
      stop: () => {
        if (stopped) return;
        stopped = true;
        controller.abort();
        clearTimeout(connectTimer);
        provider?.destroy();
        ydoc?.destroy();
        if (current.current === held) current.current = null;
        setSession(null);
        setPhase('off');
        setUnsynced(false);
        setPeople([]);
      },
    };
    current.current = held;
    setPhase('joining');

    /* Before the room was ready nothing was typed in it: single-user mode takes over. */
    const giveUp = () => {
      unavailable.current.add(pageId);
      held.stop();
    };
    const end = (reason: RoomEnd) => {
      const wasLive = live;
      held.stop();
      if (wasLive) callbacks.current.onEnd(pageId, reason);
      else unavailable.current.add(pageId);
    };

    void (async () => {
      const timer = setTimeout(() => controller.abort(), JOIN_TIMEOUT_MS);
      let answer: { room?: string | null; path?: string; user?: RoomUser };
      try {
        const response = await fetch('/api/admin/doc/realtime', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ documentId: pageId }),
          cache: 'no-store',
          signal: controller.signal,
        });
        answer = response.ok ? await response.json() : {};
      } catch {
        answer = {};
      } finally {
        clearTimeout(timer);
      }
      if (stopped) return;
      if (!answer.room || !answer.path || !answer.user) return giveUp();

      const [{ HocuspocusProvider: Provider }, Yjs] = await Promise.all([import('@hocuspocus/provider'), import('yjs')]);
      if (stopped) return;
      const doc = new Yjs.Doc();
      ydoc = doc;
      let synced = false;
      let injected = false;
      const ready = () => {
        if (stopped || !synced || !injected) return;
        live = held.live = true;
        clearTimeout(connectTimer);
        setPhase('live');
      };
      const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const created = new Provider({
        url: `${scheme}://${window.location.host}${answer.path}`,
        name: answer.room,
        document: doc,
        onSynced: ({ state }) => {
          synced = state;
          ready();
        },
        /* The first one after each sync says the room is ready; later ones carry new versions. */
        onStateless: ({ payload }) => {
          const [kind, id] = payload.split(':');
          if (kind !== INJECTED) return;
          created.sendStateless(`${INJECTED_ACK}:${id}`);
          const first = !injected;
          injected = true;
          ready();
          if (!first && live) callbacks.current.onInjected();
        },
        /* Refused on a reconnect: the room moved on (stale, full) or this user may no longer edit. */
        onAuthenticationFailed: ({ reason }) =>
          end(reason === DENY_FORBIDDEN || reason === DENY_UNAUTHENTICATED ? 'revoked' : 'rebuilt'),
        onClose: ({ event }) => {
          if (event.reason === CLOSE_REBUILT) return end('rebuilt');
          if (event.reason === CLOSE_REVOKED) return end('revoked');
          if (event.reason === CLOSE_DELETED) return end('deleted');
          /* Other closes, such as a restart or a network drop, are retried by the provider. */
          synced = injected = false;
          if (live && !stopped) setPhase('offline');
        },
        onUnsyncedChanges: ({ number }) => !stopped && setUnsynced(number > 0),
        onAwarenessChange: () => {
          if (!stopped && held.session) setPeople(peopleOf(held.session));
        },
      });
      provider = created;
      held.session = { documentId: pageId, room: answer.room, provider: created, ydoc: doc, self: answer.user };
      setSession(held.session);
      setPhase('connecting');
      connectTimer = setTimeout(() => {
        if (!live) giveUp();
      }, CONNECT_TIMEOUT_MS);
    })();
  }, [active, canStart, documentId]);

  useEffect(() => () => current.current?.stop(), []);

  /* Said before the effect starts joining, so single-user editing does not open for a moment. */
  const starting = phase === 'off' && active && canStart && !!documentId && !current.current && !unavailable.current.has(documentId);
  return { phase: starting ? 'joining' : phase, session, unsynced, people };
}

const initialOf = (name: string) => [...name.trim()][0]?.toUpperCase() ?? '?';

/** Where the block editor shows who else is here and whether the room is reachable. */
export function RealtimeBar({ phase, people, unsynced }: { phase: RoomPhase; people: RoomPerson[]; unsynced: boolean }) {
  const label =
    phase === 'offline'
      ? unsynced
        ? '连接中断，改动会在恢复后同步'
        : '连接中断，正在重连…'
      : phase === 'live'
        ? '多人编辑'
        : '正在连接多人编辑…';
  const others = people.filter((person) => !person.self);
  return (
    <div className="ns-realtime-bar">
      <span role="status" aria-label="多人编辑状态" data-state={phase} className="ns-realtime-state">
        <span className="ns-realtime-dot" aria-hidden />
        {label}
      </span>
      <ul className="ns-realtime-people" aria-label="正在编辑的人">
        {people.map((person) => (
          <li
            key={person.id}
            className="ns-realtime-person"
            data-color={colorSlot(person.id)}
            title={person.self ? `${person.name}（你的另一个窗口）` : person.name}
          >
            <span aria-hidden>{initialOf(person.name)}</span>
            <span className="sr-only">{person.self ? `${person.name}（你的另一个窗口）` : person.name}</span>
          </li>
        ))}
      </ul>
      {phase === 'live' && others.length === 0 && <span className="ns-realtime-alone">只有你在编辑</span>}
    </div>
  );
}

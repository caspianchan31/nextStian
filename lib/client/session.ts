'use client';

import { useEffect, useSyncExternalStore } from 'react';
import type { UserRole } from '@/lib/auth/types';
import { api } from './api';
import { clearEditorDrafts } from './editor-drafts';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface SessionSnapshot {
  needsSetup: boolean;
  setupTokenConfigured: boolean;
  oauthProviders: Array<'github' | 'google' | 'oidc'>;
  signedIn: boolean;
  user: SessionUser | null;
}

let currentSession: SessionSnapshot | null = null;
let inflight: Promise<SessionSnapshot | null> | null = null;
const listeners = new Set<() => void>();
const deviceListeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

/** Tells the device list that sessions were ended elsewhere on the page, as by a password change. */
export function notifySessionDevicesChanged(): void {
  deviceListeners.forEach((listener) => listener());
}

export function subscribeSessionDevicesChanged(listener: () => void): () => void {
  deviceListeners.add(listener);
  return () => {
    deviceListeners.delete(listener);
  };
}

export function setSessionSnapshot(next: SessionSnapshot | null) {
  currentSession = next;
  notify();
}

let loadFailed = false;

export async function refreshSession(): Promise<SessionSnapshot | null> {
  if (inflight) return inflight;
  loadFailed = false;
  notify();
  inflight = fetch('/api/admin/session', { cache: 'no-store' })
    .then(async (response) => {
      if (!response.ok) return null;
      const data = (await response.json()) as SessionSnapshot;
      currentSession = data;
      notify();
      return data;
    })
    .catch(() => null)
    .then((data) => {
      loadFailed = data === null;
      notify();
      return data;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * True when the last session request got no usable answer. Without it a view that has no
 * snapshot yet cannot tell a failed request from one still on its way.
 */
export function useSessionLoadFailed() {
  return useSyncExternalStore(
    subscribe,
    () => loadFailed,
    () => false,
  );
}

/**
 * Ends the session, then loads the sign-in page in full so nothing fetched for the old session stays
 * on screen. Throws when the server did not sign the user out.
 */
export async function signOut(): Promise<void> {
  await api('/api/admin/session', 'DELETE');
  clearEditorDrafts();
  window.location.assign('/login');
}

export function useSessionState(initialUser?: SessionUser | null) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => currentSession,
    () =>
      initialUser
        ? {
            needsSetup: false,
            setupTokenConfigured: false,
            oauthProviders: [],
            signedIn: true,
            user: initialUser,
          }
        : null,
  );

  useEffect(() => {
    if (!currentSession) {
      void refreshSession();
    }
  }, []);

  return snapshot;
}

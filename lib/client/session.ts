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

function notify() {
  listeners.forEach((listener) => listener());
}

export function setSessionSnapshot(next: SessionSnapshot | null) {
  currentSession = next;
  notify();
}

export async function refreshSession(): Promise<SessionSnapshot | null> {
  if (inflight) return inflight;
  inflight = fetch('/api/admin/session', { cache: 'no-store' })
    .then(async (response) => {
      if (!response.ok) return null;
      const data = (await response.json()) as SessionSnapshot;
      currentSession = data;
      notify();
      return data;
    })
    .catch(() => null)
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

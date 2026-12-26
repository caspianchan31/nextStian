/**
 * Legacy single-password admin session helpers (v0.1) have been replaced in v0.2
 * by Better Auth sessions (`@/lib/auth/better-auth`), `principal.ts`, and `setup.ts`.
 *
 * This module is retained only as a thin compatibility shim for callers inspecting
 * setup/session status.
 */
import { needsInitialSetup } from './setup';

export async function isAuthInitialized(): Promise<boolean> {
  return !(await needsInitialSetup());
}

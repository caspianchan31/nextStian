import type { Actor } from './revisions';

export const SCOPES = ['read', 'write', 'tree', 'delete', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  actor: Actor;
  scopes: readonly Scope[];
  /** normalised prefixes relative to content/docs, `""` grants everything */
  pathPrefixes: string[];
}

/** `admin` implies every other scope. Path prefixes still apply. */
export const hasScope = (principal: Principal, scope: Scope) =>
  principal.scopes.includes(scope) || principal.scopes.includes('admin');

export const webAdmin: Principal = {
  actor: { type: 'human', name: 'Web 管理员' },
  scopes: ['admin'],
  pathPrefixes: [''],
};

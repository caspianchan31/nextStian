import { describe, expect, it } from 'vitest';
import { loginHref, returnPathFromSearch, safeReturnPath } from '@/lib/auth/return-to';

describe('sign-in return path', () => {
  it('keeps same-site paths with their query and hash', () => {
    expect(safeReturnPath('/docs/team/plan')).toBe('/docs/team/plan');
    expect(safeReturnPath('/docs/team/plan?thread=t1#intro')).toBe('/docs/team/plan?thread=t1#intro');
    expect(safeReturnPath('/')).toBe('/');
    expect(safeReturnPath('/docs/a/../b')).toBe('/docs/b');
    expect(safeReturnPath('/docs/%E4%B8%AD%E6%96%87')).toBe('/docs/%E4%B8%AD%E6%96%87');
  });

  it.each([
    'https://evil.example/',
    'http:/evil.example',
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/.//evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'javascript:alert(1)',
    'docs/relative',
    '',
    `/${'a'.repeat(2048)}`,
  ])('rejects %j', (raw) => {
    expect(safeReturnPath(raw)).toBeNull();
  });

  it('rejects non-strings and pages that would loop back to sign-in', () => {
    expect(safeReturnPath(undefined)).toBeNull();
    expect(safeReturnPath(['/docs'])).toBeNull();
    for (const path of ['/login', '/login?return_to=/docs', '/setup', '/invite/abc', '/api/admin/session', '/api']) {
      expect(safeReturnPath(path)).toBeNull();
    }
    expect(safeReturnPath('/loginhelp')).toBe('/loginhelp');
  });

  it('builds the sign-in link and reads it back', () => {
    expect(loginHref('/docs/team/plan?x=1')).toBe('/login?return_to=%2Fdocs%2Fteam%2Fplan%3Fx%3D1');
    expect(loginHref('https://evil.example/')).toBe('/login');
    expect(loginHref(null)).toBe('/login');
    expect(returnPathFromSearch('?return_to=%2Fdocs%2Fteam%2Fplan%3Fx%3D1')).toBe('/docs/team/plan?x=1');
    expect(returnPathFromSearch('?return_to=%2F%2Fevil.example')).toBeNull();
    expect(returnPathFromSearch('')).toBeNull();
  });
});

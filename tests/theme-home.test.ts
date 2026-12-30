import { describe, expect, it, vi } from 'vitest';
import Page from '@/app/page';
import { SKY_THEME, SKY_THEME_COOKIE } from '@/lib/client/theme';

const cookie = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (cookie.value && name === 'nextstian-theme' ? { name, value: cookie.value } : undefined),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock('@/lib/auth/principal', () => ({ resolvePrincipal: async () => ({ kind: 'anonymous' }) }));

describe('home route', () => {
  it('keeps redirecting to the docs unless the sky theme is selected', async () => {
    for (const value of [undefined, 'light', 'dark']) {
      cookie.value = value;
      await expect(Page()).rejects.toThrow('redirect:/docs/main');
    }
  });

  it('renders the home page for the sky theme', async () => {
    expect(SKY_THEME_COOKIE).toBe('nextstian-theme');
    cookie.value = SKY_THEME;
    await expect(Page()).resolves.toMatchObject({ props: { signedIn: false } });
  });
});

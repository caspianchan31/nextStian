'use client';

import { createContext, Suspense, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { useTheme } from 'fumadocs-ui/provider/base';
import { Toaster } from 'sonner';
import { SKY_THEME, SKY_THEME_COOKIE, THEMES } from '@/lib/client/theme';
import { CommandPalette } from './command-palette';
import { NavigationProgress } from './navigation-progress';

interface ShellContextValue {
  /** Opens ⌘K, optionally searching for `query` right away. */
  openSearch: (query?: string) => void;
}

const ShellContext = createContext<ShellContextValue>({
  openSearch: () => undefined,
});

export const useShell = () => useContext(ShellContext);

function Chrome({ children }: { children: ReactNode }) {
  const [searching, setSearching] = useState(false);
  const [seed, setSeed] = useState<{ query: string }>();
  const { resolvedTheme } = useTheme();
  const openSearch = useCallback((query?: string) => {
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (trimmed) setSeed({ query: trimmed });
    setSearching(true);
  }, []);

  useEffect(() => {
    if (!resolvedTheme) return;
    const maxAge = resolvedTheme === SKY_THEME ? 31_536_000 : 0;
    document.cookie = `${SKY_THEME_COOKIE}=${SKY_THEME}; path=/; max-age=${maxAge}; samesite=lax`;
  }, [resolvedTheme]);

  return (
    <ShellContext value={{ openSearch }}>
      <Suspense fallback={null}>
        <NavigationProgress />
      </Suspense>
      {children}
      <CommandPalette open={searching} onOpenChange={setSearching} seed={seed} />
      <Toaster
        position="bottom-right"
        theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
        visibleToasts={3}
        offset={20}
      />
    </ShellContext>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <RootProvider search={{ enabled: false }} theme={{ defaultTheme: 'light', enableSystem: false, themes: THEMES }}>
      <Chrome>{children}</Chrome>
    </RootProvider>
  );
}

'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { useTheme } from 'fumadocs-ui/provider/base';
import { Toaster } from 'sonner';
import { SKY_THEME, SKY_THEME_COOKIE, THEMES } from '@/lib/client/theme';
import { AskAI } from './ask-ai';
import { CommandPalette } from './command-palette';

interface ShellContextValue {
  askAI: (query?: string) => void;
  toggleAI: () => void;
  aiOpen: boolean;
  openSearch: () => void;
}

const ShellContext = createContext<ShellContextValue>({
  askAI: () => undefined,
  toggleAI: () => undefined,
  aiOpen: false,
  openSearch: () => undefined,
});

export const useShell = () => useContext(ShellContext);

function Chrome({ children }: { children: ReactNode }) {
  const [searching, setSearching] = useState(false);
  const [asking, setAsking] = useState(false);
  const [askSeed, setAskSeed] = useState<{ query: string }>();
  const { resolvedTheme } = useTheme();
  const askAI = useCallback((query?: string) => {
    setAskSeed(query?.trim() ? { query } : undefined);
    setAsking(true);
  }, []);
  const toggleAI = useCallback(() => setAsking((value) => !value), []);
  const closeAI = useCallback(() => {
    setAskSeed(undefined);
    setAsking(false);
  }, []);
  const openSearch = useCallback(() => setSearching(true), []);

  useEffect(() => {
    if (!resolvedTheme) return;
    const maxAge = resolvedTheme === SKY_THEME ? 31_536_000 : 0;
    document.cookie = `${SKY_THEME_COOKIE}=${SKY_THEME}; path=/; max-age=${maxAge}; samesite=lax`;
  }, [resolvedTheme]);

  return (
    <ShellContext value={{ askAI, toggleAI, aiOpen: asking, openSearch }}>
      {children}
      <CommandPalette open={searching} onOpenChange={setSearching} onAskAI={askAI} />
      <AskAI open={asking} onClose={closeAI} seed={askSeed} />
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

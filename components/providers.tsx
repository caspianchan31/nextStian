'use client';

import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { useTheme } from 'fumadocs-ui/provider/base';
import { Toaster } from 'sonner';
import { AskAI } from './ask-ai';
import { CommandPalette } from './command-palette';

interface ShellContextValue {
  askAI: () => void;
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
  const { resolvedTheme } = useTheme();
  const askAI = useCallback(() => setAsking(true), []);
  const toggleAI = useCallback(() => setAsking((value) => !value), []);
  const closeAI = useCallback(() => setAsking(false), []);
  const openSearch = useCallback(() => setSearching(true), []);

  return (
    <ShellContext value={{ askAI, toggleAI, aiOpen: asking, openSearch }}>
      {children}
      <CommandPalette open={searching} onOpenChange={setSearching} onAskAI={askAI} />
      <AskAI open={asking} onClose={closeAI} />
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
    <RootProvider search={{ enabled: false }} theme={{ defaultTheme: 'light', enableSystem: false }}>
      <Chrome>{children}</Chrome>
    </RootProvider>
  );
}

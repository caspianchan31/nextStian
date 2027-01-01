'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';

/**
 * The address on screen with its query and hash, for returning here after signing in. It is null
 * during server rendering, so links built from it fall back to the plain sign-in page.
 */
export function useCurrentPath(): string | null {
  const pathname = usePathname();
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    setPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  }, [pathname]);
  return path;
}

'use client';

import { useEffect, useState } from 'react';

/** Apple keyboards label the chord key ⌘; everywhere else it is Ctrl. */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    '';
  return /mac|iphone|ipad|ipod/i.test(platform || navigator.userAgent);
}

/** `⌘` on Apple devices, `Ctrl+` elsewhere. Starts as `Ctrl+` so the server and first render agree. */
export function useModifierLabel(): string {
  const [label, setLabel] = useState('Ctrl+');
  useEffect(() => setLabel(isApplePlatform() ? '⌘' : 'Ctrl+'), []);
  return label;
}

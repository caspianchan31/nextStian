'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';

/** Re-renders server content when the active space changes, whoever changed it. */
export function LiveSync({
  rendered,
  spaceSlug = DEFAULT_SPACE_SLUG,
}: {
  rendered: string;
  spaceSlug?: string;
}) {
  const stats = useStats(spaceSlug);
  const router = useRouter();
  const pathname = usePathname();
  const seen = useRef<string | null>(null);
  const lastSpace = useRef<string>(spaceSlug);
  const latest = stats?.signature;

  useEffect(() => {
    if (lastSpace.current !== spaceSlug) {
      lastSpace.current = spaceSlug;
      seen.current = null;
    }
    if (!latest) return;
    const changed = seen.current !== null && seen.current !== latest;
    seen.current = latest;
    if (latest === rendered) return;
    router.refresh();
    if (changed && pathname.startsWith('/docs')) {
      toast.info('文档已更新', { description: `已载入 ${spaceSlug} 最新内容` });
    }
  }, [latest, rendered, router, pathname, spaceSlug]);

  return null;
}

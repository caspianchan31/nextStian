'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { useStats } from '@/lib/client/stats';

/** Re-renders server content when content/docs changes, whoever changed it. */
export function LiveSync({ rendered }: { rendered: string }) {
  const stats = useStats();
  const router = useRouter();
  const pathname = usePathname();
  const seen = useRef<string | null>(null);
  const latest = stats?.signature;

  useEffect(() => {
    if (!latest) return;
    const changed = seen.current !== null && seen.current !== latest;
    seen.current = latest;
    if (latest === rendered) return;
    router.refresh();
    if (changed && pathname.startsWith('/docs')) toast.info('文档已更新', { description: '已载入最新内容' });
  }, [latest, rendered, router, pathname]);

  return null;
}

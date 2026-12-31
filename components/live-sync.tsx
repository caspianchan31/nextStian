'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { onlyOwnChanges } from '@/lib/client/edit-in-place';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats, type Stats } from '@/lib/client/stats';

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
  const seenDocs = useRef<Stats['docs'] | null>(null);
  const lastSpace = useRef<string>(spaceSlug);
  const latest = stats?.signature;
  const docs = stats?.docs;

  useEffect(() => {
    if (lastSpace.current !== spaceSlug) {
      lastSpace.current = spaceSlug;
      seen.current = null;
      seenDocs.current = null;
    }
    if (!latest || !docs) return;
    const changed = seen.current !== null && seen.current !== latest;
    /* Saves from this tab, and pages being edited in place, are not news to the writer. */
    const own = changed && seenDocs.current !== null && onlyOwnChanges(spaceSlug, seenDocs.current, docs);
    seen.current = latest;
    seenDocs.current = docs;
    if (latest === rendered) return;
    router.refresh();
    if (changed && !own && pathname.startsWith('/docs')) {
      toast.info('文档已更新', { description: `已载入 ${spaceSlug} 最新内容` });
    }
  }, [docs, latest, rendered, router, pathname, spaceSlug]);

  return null;
}

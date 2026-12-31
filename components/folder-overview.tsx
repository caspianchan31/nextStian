'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { FilePlus2, FolderPlus } from 'lucide-react';
import { toast } from 'sonner';
import { createFolderHome } from '@/lib/client/folder-home';
import { folderLink, type PageFolderNode } from '@/lib/client/page-tree';
import { PageIcon } from './page-icon';

/** What a directory without a home page shows at its link: its pages, and for writers a way to give it one. */
export function FolderOverview({
  space,
  spaceName,
  folder,
  canWrite,
}: {
  space: string;
  spaceName: string;
  folder: PageFolderNode & { path: string };
  canWrite: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function addHome() {
    setBusy(true);
    try {
      await createFolderHome(space, folder.path, folder.name);
      toast.success('已创建目录首页', { description: '链接不变，现在可以像普通页面一样编辑、移动和设置权限。' });
      router.refresh();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-folder-overview className="mx-auto w-full max-w-[760px] flex-1 break-words px-5 py-7 sm:px-10 sm:py-9">
      <div className="mb-2 text-[12px] text-[var(--lg-text-3)]" title={space}>
        {spaceName}
      </div>
      <h1 className="flex items-center gap-2 text-[1.9rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)]">
        <PageIcon icon={folder.icon} kind="folder" className="!h-7 !w-7 !text-[24px]" />
        <span className="min-w-0">{folder.name}</span>
      </h1>
      <p className="mt-2 text-[13.5px] text-[var(--lg-text-2)]">这个目录还没有首页，下面是它包含的页面。</p>

      {canWrite && (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => void addHome()} disabled={busy}>
            <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.9} />
            {busy ? '正在创建…' : '创建目录首页'}
          </button>
          <Link
            className="lg-btn lg-btn-sm"
            href={`/edit/${encodeURIComponent(space)}?new=1&folder=${encodeURIComponent(folder.path)}`}
          >
            <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.9} />
            在此目录新建页面
          </Link>
        </div>
      )}

      <ul className="mt-6 flex flex-col gap-0.5">
        {folder.children.map((child) => {
          const href = child.type === 'page' ? child.url : folderLink(space, child);
          const kind = child.type === 'folder' ? 'folder' : child.children?.length ? 'parent' : 'page';
          const label = (
            <>
              <PageIcon icon={child.icon} kind={kind} />
              <span className="truncate">{child.name}</span>
            </>
          );
          return (
            <li key={child.type === 'page' ? (child.id ?? child.url) : (child.path ?? child.name)}>
              {href ? (
                <Link href={href} className="lg-nav-item">
                  {label}
                </Link>
              ) : (
                <span className="lg-nav-item">{label}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

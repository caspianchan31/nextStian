import type { ActorInfo } from '@/lib/auth/types';
import { api } from './api';

export type TrashStatus = 'restorable' | 'path_taken' | 'parent_deleted' | 'superseded';

export interface TrashItem {
  docId: string;
  path: string;
  title: string;
  version: number;
  deletedAt: string;
  deletedBy: ActorInfo;
  status: TrashStatus;
  parent: { docId: string; path: string; title: string; deleted: boolean } | null;
}

export interface TrashListing {
  canPurge: boolean;
  items: TrashItem[];
}

/** Short label for the list. */
export const TRASH_STATUS_LABELS: Record<TrashStatus, string | null> = {
  restorable: null,
  path_taken: '原路径已被占用',
  parent_deleted: '父页面也已删除',
  superseded: '有更晚删除的同路径页面',
};

/** What happens on restore, and what to do first when it cannot happen yet. */
export function trashRestoreHint(item: TrashItem): string {
  switch (item.status) {
    case 'path_taken':
      return `原路径 ${item.path} 上现在有别的页面。先把那个页面移走或改名，再回来恢复。`;
    case 'parent_deleted':
      return `父页面“${item.parent?.title ?? ''}”（${item.parent?.path ?? ''}）也在回收站里。先恢复父页面，再恢复这一页。`;
    case 'superseded':
      return `${item.path} 后来又被删除过一次，恢复时以那一次为准。这一条只能彻底删除。`;
    case 'restorable':
      return item.parent
        ? `会恢复到 ${item.path}，位于父页面“${item.parent.title}”下，内容是删除前的最后一版。`
        : `会恢复到 ${item.path}，内容是删除前的最后一版。`;
  }
}

const base = (spaceSlug: string) => `/api/spaces/${encodeURIComponent(spaceSlug)}/trash`;

export const fetchTrash = (spaceSlug: string) => api<TrashListing>(base(spaceSlug));

export const fetchTrashItem = (spaceSlug: string, docId: string) =>
  api<{ item: TrashItem; content: string }>(`${base(spaceSlug)}/${encodeURIComponent(docId)}`);

export const restoreTrashItem = (spaceSlug: string, docId: string) =>
  api<{ path: string; url: string; version: number; docId: string }>(
    `${base(spaceSlug)}/${encodeURIComponent(docId)}/restore`,
    'POST',
  );

export const purgeTrashItem = (spaceSlug: string, item: TrashItem) =>
  api<{ purged: true; docId: string; path: string }>(
    `${base(spaceSlug)}/${encodeURIComponent(item.docId)}`,
    'DELETE',
    { confirmPath: item.path },
  );

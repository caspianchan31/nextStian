import { api } from './api';

export type BrokenLinkReason = 'page' | 'anchor' | 'asset';

export interface BrokenLinkItem {
  source: { docId: string; title: string; path: string; url: string; editUrl: string | null };
  line: number | null;
  href: string;
  label: string;
  reason: BrokenLinkReason;
}

export interface BrokenLinkListing {
  complete: boolean;
  total: number;
  items: BrokenLinkItem[];
}

export const BROKEN_LINK_REASONS: Record<BrokenLinkReason, string> = {
  page: '页面不存在、已删除或你无权查看',
  anchor: '目标页面里没有这个标题锚点',
  asset: '附件不存在、已删除或你无权查看',
};

export const fetchBrokenLinks = (spaceSlug: string) =>
  api<BrokenLinkListing>(`/api/spaces/${encodeURIComponent(spaceSlug)}/broken-links`);

export interface BacklinkItem {
  docId: string;
  title: string;
  url: string;
  spaceSlug: string;
  spaceName: string;
  breadcrumbs: string[];
}

export interface BacklinkListing {
  complete: boolean;
  pages: BacklinkItem[];
  more: number;
}

export const fetchBacklinks = (spaceSlug: string, docId: string) =>
  api<BacklinkListing>(
    `/api/spaces/${encodeURIComponent(spaceSlug)}/pages/${encodeURIComponent(docId)}/backlinks`,
  );

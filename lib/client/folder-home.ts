import { api } from './api';

/** Turns a directory without a home page into a page: adds `<folder>/index.mdx`. Nothing else changes. */
export function createFolderHome(space: string, folder: string, title: string) {
  return api<{ path: string; url: string; docId: string; version: number }>('/api/admin/doc', 'POST', {
    space,
    path: `${folder}/index.mdx`,
    title,
    content: '',
  });
}

'use client';

import { toast } from 'sonner';
import { loadErrorMessage } from './api';
import { isVideoFile, validateClientAssetFile } from './assets';

/**
 * Why `file` cannot be uploaded into a page as an image or video, or `null` when it can.
 * `.md` pages cannot hold the `<Video>` component, so videos need an `.mdx` page.
 */
export function refuseImage(file: File, format: 'md' | 'mdx' = 'mdx'): string | null {
  const video = isVideoFile(file);
  if (file.type !== '' && !file.type.startsWith('image/') && !video) return '只能直接上传图片或视频';
  if (video && format === 'md') return '.md 页面不能放视频，请改用 .mdx 页面';
  return validateClientAssetFile(file);
}

/** A `fetch` that got no answer rejects in English; anything else already says what went wrong. */
const failure = (error: unknown) =>
  error instanceof Error && !(error instanceof TypeError) ? error.message : loadErrorMessage(error);

export const uploadNotices = {
  refused: (file: File, reason: string) => toast.error(`${file.name || '文件'} 没有上传`, { description: reason }),
  failed: (file: File, error: unknown, id?: string | number) =>
    toast.error(`${file.name || '文件'} 上传失败`, { id, description: failure(error) }),
};

/**
 * The files a paste or drop on the source editor uploads. A paste that also brings words, as from
 * Office, which adds a picture of them, is pasted as words.
 */
export function sourceImageFiles(data: DataTransfer | null, paste: boolean): File[] {
  if (!data?.files.length) return [];
  if (paste && data.getData('text/plain').trim()) return [];
  return Array.from(data.files);
}

/** Puts an upload's Markdown into the source at `at`. */
type Insert = (source: string, markdown: string, at: number) => { value: string; caret: number };

/**
 * Uploads the files in order, each going in where the caret was when they were pasted, after the
 * one before. A loading notice stands in for the image until then; nothing is written into the
 * page before the upload succeeds, so a save meanwhile does not keep a placeholder.
 */
export async function uploadIntoSource(
  files: File[],
  caret: number,
  read: () => string,
  write: (value: string) => void,
  upload: (file: File) => Promise<string>,
  insert: Insert,
  format: 'md' | 'mdx' = 'mdx',
): Promise<void> {
  let at = caret;
  let prefix = read().slice(0, at);
  for (const file of files) {
    const refused = refuseImage(file, format);
    if (refused) {
      uploadNotices.refused(file, refused);
      continue;
    }
    const video = isVideoFile(file);
    const id = toast.loading(`正在上传 ${file.name || (video ? '视频' : '图片')}…`);
    try {
      const markdown = await upload(file);
      const current = read();
      /* Text changed before the spot: the image goes at the end rather than into someone's words. */
      const where = current.startsWith(prefix) ? at : current.length;
      const next = insert(current, markdown, where);
      write(next.value);
      at = next.caret;
      prefix = next.value.slice(0, at);
      toast.success(video ? '已插入视频' : '已插入图片', { id, description: markdown });
    } catch (error) {
      uploadNotices.failed(file, error, id);
    }
  }
}

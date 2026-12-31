'use client';

import { toast } from 'sonner';
import { loadErrorMessage } from './api';
import { validateClientAssetFile } from './assets';

/** Why `file` cannot be uploaded as an image, or `null` when it can. */
export function refuseImage(file: File): string | null {
  if (file.type !== '' && !file.type.startsWith('image/')) return '只能直接上传图片';
  return validateClientAssetFile(file);
}

/** A `fetch` that got no answer rejects in English; anything else already says what went wrong. */
const failure = (error: unknown) =>
  error instanceof Error && !(error instanceof TypeError) ? error.message : loadErrorMessage(error);

export const uploadNotices = {
  refused: (file: File, reason: string) => toast.error(`${file.name || '文件'} 没有上传`, { description: reason }),
  failed: (file: File, error: unknown, id?: string | number) =>
    toast.error(`${file.name || '图片'} 上传失败`, { id, description: failure(error) }),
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
): Promise<void> {
  let at = caret;
  let prefix = read().slice(0, at);
  for (const file of files) {
    const refused = refuseImage(file);
    if (refused) {
      uploadNotices.refused(file, refused);
      continue;
    }
    const id = toast.loading(`正在上传 ${file.name || '图片'}…`);
    try {
      const markdown = await upload(file);
      const current = read();
      /* Text changed before the spot: the image goes at the end rather than into someone's words. */
      const where = current.startsWith(prefix) ? at : current.length;
      const next = insert(current, markdown, where);
      write(next.value);
      at = next.caret;
      prefix = next.value.slice(0, at);
      toast.success('已插入图片', { id, description: markdown });
    } catch (error) {
      uploadNotices.failed(file, error, id);
    }
  }
}

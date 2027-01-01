import { isSafeMediaUrl } from '../docs/validate';

export { isVideoMarkup } from './video-markup';

const VIDEO_TAG = /^<Video((?:\s+[A-Za-z]+="[^"<>{}]*")*)\s*\/>$/;
const ATTRIBUTE = /([A-Za-z]+)="([^"]*)"/g;

/** `src` and `title` of a lone `<Video src="..." title="..." />`, or `null` for anything else. */
export function videoTagAttributes(raw: string): { src: string; title: string } | null {
  const match = VIDEO_TAG.exec(raw.trim());
  if (!match) return null;
  const attrs = new Map<string, string>();
  for (const [, name, value] of match[1].matchAll(ATTRIBUTE)) attrs.set(name, value);
  const src = attrs.get('src');
  if (src === undefined || !isSafeMediaUrl(src)) return null;
  return { src, title: attrs.get('title') ?? '' };
}

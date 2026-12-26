import { createHash } from 'node:crypto';

/** Changes whenever a page is added, removed, retitled or gets a new version. */
export function contentSignature(docs: { path: string; version: number; title: string }[]) {
  const lines = docs.map((doc) => `${doc.path}@${doc.version}@${doc.title}`).sort();
  return createHash('sha256').update(lines.join('|')).digest('hex').slice(0, 16);
}

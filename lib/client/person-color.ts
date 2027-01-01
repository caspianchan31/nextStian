/** One of eight colour slots, the same for a person wherever they show up. Styled in globals.css. */
export function colorSlot(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash) % 8;
}

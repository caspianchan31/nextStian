/** What the writer is asked before content can be lost. Kept free of the editor's own bundle. */

export type BlockCheck =
  | { ok: true; source: string; removed: string[] }
  | { ok: false; reason: string; removed: string[] };

export function removedQuestion(removed: string[], then: string): string | null {
  if (!removed.length) return null;
  const first = removed[0].split('\n')[0].slice(0, 60);
  return `有 ${removed.length} 处只读内容已删除或改动（如：${first}），${then}`;
}

/**
 * Whether the writer agrees to take the block editor's content elsewhere. Once it is gone, a save
 * from source can no longer tell what was removed, so this is the last chance to say so.
 */
export function mayLeaveBlocks(check: BlockCheck, ask: (question: string) => boolean): boolean {
  if (!check.ok && !ask(`${check.reason}\n仍要离开块编辑吗？离开后请在源码里检查这一处。`)) return false;
  const question = removedQuestion(check.removed, '确定离开块编辑？在其他视图里保存时不再提示。');
  return question === null || ask(question);
}

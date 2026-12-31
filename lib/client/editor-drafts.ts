export interface EditorDraft {
  baseVersion: number;
  content: string;
  title: string;
  description: string;
  /** Written in the block editor, so a restored draft opens there again. */
  blocks?: boolean;
}

const PREFIX = 'nextstian:draft:';

function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function editorDraftKey(space: string, doc: { docId?: string; path: string }): string {
  return `${PREFIX}${space}:${doc.docId ?? doc.path}`;
}

export function readEditorDraft(key: string): EditorDraft | null {
  try {
    const value = JSON.parse(storage()?.getItem(key) ?? 'null') as Partial<EditorDraft> | null;
    if (
      !value ||
      typeof value.baseVersion !== 'number' ||
      typeof value.content !== 'string' ||
      typeof value.title !== 'string' ||
      typeof value.description !== 'string'
    ) {
      return null;
    }
    return value as EditorDraft;
  } catch {
    return null;
  }
}

/** Returns false when the browser refuses to keep the draft (quota, privacy mode). */
export function writeEditorDraft(key: string, draft: EditorDraft): boolean {
  try {
    const target = storage();
    if (!target) return false;
    target.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function removeEditorDraft(key: string): void {
  storage()?.removeItem(key);
}

export function clearEditorDrafts(): void {
  const target = storage();
  if (!target) return;
  const keys = Array.from({ length: target.length }, (_, index) => target.key(index));
  for (const key of keys) {
    if (key?.startsWith(PREFIX)) target.removeItem(key);
  }
}

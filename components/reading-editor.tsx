'use client';

import { createContext, useCallback, useContext, useState, useTransition, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import type { RenderPreview } from './editor-preview';

/* The editor only loads once someone starts editing, so reading stays as light as before. */
const Editor = dynamic(() => import('./editor').then((module) => module.Editor), {
  ssr: false,
  loading: () => <div className="ns-blocks-loading">正在载入编辑器…</div>,
});

const StartEditing = createContext<(() => void) | null>(null);

/** Starts editing the page in place, or `null` where this reader may not edit it. */
export const useStartEditing = () => useContext(StartEditing);

/** The reading view of a page, swapped for the editor in the same place while it is being edited. */
export function ReadingEditor({
  editable,
  pageUrl,
  renderPreview,
  realtime = false,
  children,
}: {
  /** Decided by the server: a signed-in member who may edit this page. Every write is checked again. */
  editable: boolean;
  pageUrl: string;
  /** Server action handed down by the page, as on the editor page. */
  renderPreview: RenderPreview;
  /** The realtime switch is on, so the block editor may edit together with others. */
  realtime?: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [, startTransition] = useTransition();
  const start = useCallback(() => setEditing(true), []);
  /* The reading view comes back with the saved version rather than the one it showed before. */
  const done = useCallback(
    () =>
      startTransition(() => {
        setEditing(false);
        router.refresh();
      }),
    [router],
  );

  if (editing && editable) {
    return (
      <Editor inline initialUrl={pageUrl} canRollback={false} renderPreview={renderPreview} onDone={done} realtime={realtime} />
    );
  }
  return <StartEditing.Provider value={editable ? start : null}>{children}</StartEditing.Provider>;
}

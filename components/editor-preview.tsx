'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { DraftPreviewResult } from '@/lib/docs/preview-action';

/** Waits for a pause in typing before asking the server. */
export const PREVIEW_DEBOUNCE_MS = 500;

export type RenderPreview = (input: PreviewInput) => Promise<DraftPreviewResult>;

export interface PreviewInput {
  space: string;
  format: 'md' | 'mdx';
  content: string;
}

/**
 * Shows the draft through the reading page's server renderer. One request runs at a time;
 * text typed meanwhile is sent once it returns, and the answer for older text is dropped.
 */
export function EditorPreview({
  space,
  format,
  content,
  render,
}: PreviewInput & { render: RenderPreview }) {
  const [body, setBody] = useState<ReactNode>(null);
  const [rendered, setRendered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<PreviewInput>({ space, format, content });
  const running = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const run = useCallback(async () => {
    if (running.current) {
      again.current = true;
      return;
    }
    running.current = true;
    clearTimeout(retry.current);
    try {
      let result: DraftPreviewResult;
      do {
        again.current = false;
        try {
          result = await render(latest.current);
        } catch {
          result = { ok: false, error: '预览暂时不可用' };
        }
        if (!alive.current) return;
      } while (again.current);
      if (result.ok) {
        setBody(result.body);
        setRendered(true);
        setError(null);
      } else {
        setError(result.error);
        if (result.retryAfter) retry.current = setTimeout(() => void run(), result.retryAfter * 1000);
      }
    } finally {
      running.current = false;
    }
  }, [render]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(retry.current);
    };
  }, []);

  useEffect(() => {
    latest.current = { space, format, content };
    const timer = setTimeout(() => void run(), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [space, format, content, run]);

  return (
    <div aria-busy={!rendered && !error}>
      {error && (
        <p
          role="status"
          className="mb-3 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-2 text-[12.5px] text-[var(--lg-text-2)]"
        >
          {error}
        </p>
      )}
      {rendered ? (
        <div className="lg-prose prose">{body}</div>
      ) : (
        !error && <p className="text-[13px] text-[var(--lg-text-3)]">正在生成预览…</p>
      )}
    </div>
  );
}
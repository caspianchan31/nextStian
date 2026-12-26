'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Check, Copy, FileCode2, FilePenLine } from 'lucide-react';
import { toast } from 'sonner';

export function DocActions({ markdownUrl, editUrl }: { markdownUrl: string; editUrl: string }) {
  const [copied, setCopied] = useState(false);

  async function copyMarkdown() {
    try {
      const response = await fetch(markdownUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error(String(response.status));
      await navigator.clipboard.writeText(await response.text());
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toast.success('已复制 Markdown', { description: markdownUrl });
    } catch {
      toast.error('复制失败', { description: '无法读取页面或访问剪贴板' });
    }
  }

  return (
    <div className="not-prose mt-4 flex flex-wrap items-center gap-2">
      <button type="button" className="lg-btn" onClick={copyMarkdown}>
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" strokeWidth={2.2} />
        ) : (
          <Copy className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
        )}
        <span>{copied ? '已复制' : 'Copy Markdown'}</span>
      </button>

      <a className="lg-btn" href="/llms.txt" target="_blank" rel="noreferrer">
        <FileCode2 className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
        <span>/llms.txt</span>
      </a>

      <Link className="lg-btn lg-btn-primary" href={editUrl}>
        <FilePenLine className="h-3.5 w-3.5" strokeWidth={1.9} />
        <span>编辑本页</span>
      </Link>
    </div>
  );
}

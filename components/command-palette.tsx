'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Command } from 'cmdk';
import { useTheme } from 'fumadocs-ui/provider/base';
import {
  FilePenLine,
  FileText,
  Hash,
  KeyRound,
  Link2,
  Moon,
  Search,
  Sparkles,
  Sun,
  TerminalSquare,
} from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/lib/client/api';
import { useStats } from '@/lib/client/stats';
import { useSearch } from './use-search';

export function CommandPalette({
  open,
  onOpenChange,
  onAskAI,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAskAI: () => void;
}) {
  const router = useRouter();
  const stats = useStats();
  const { resolvedTheme, setTheme } = useTheme();
  const [query, setQuery] = useState('');
  const hits = useSearch(open ? query : '');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const dark = resolvedTheme === 'dark';

  const actions = [
    { label: 'MCP 演练台', hint: 'mcp', Icon: TerminalSquare, run: () => router.push('/playground') },
    { label: '在线编辑与版本回滚', hint: 'editor', Icon: FilePenLine, run: () => router.push('/edit') },
    { label: '签发 Scoped API Key', hint: 'keys', Icon: KeyRound, run: () => router.push('/keys') },
    { label: 'Ask AI 文档检索', hint: 'ai', Icon: Sparkles, run: onAskAI },
    {
      label: dark ? '切换至浅色模式' : '切换至深色模式',
      hint: 'theme',
      Icon: dark ? Sun : Moon,
      run: () => setTheme(dark ? 'light' : 'dark'),
    },
    {
      label: '复制 /llms.txt 索引地址',
      hint: 'copy',
      Icon: Link2,
      run: () => {
        copyText(`${window.location.origin}/llms.txt`).then(
          () => toast.success('已复制 /llms.txt 地址'),
          () => toast.error('复制失败，浏览器拒绝了剪贴板访问'),
        );
      },
    },
  ].filter((item) => matches(`${item.label} ${item.hint}`));

  const pages = (stats?.docs ?? []).filter((doc) => matches(`${doc.title} ${doc.path}`));

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="命令面板"
      shouldFilter={false}
      contentClassName="lg-float"
    >
      <div className="relative flex items-center">
        <Search
          className="pointer-events-none absolute left-4 h-4 w-4 text-[var(--lg-text-3)]"
          strokeWidth={1.9}
        />
        <Command.Input
          value={query}
          onValueChange={setQuery}
          placeholder="搜索文档内容、页面或快捷指令…"
        />
        <span className="lg-kbd pointer-events-none absolute right-4">Esc</span>
      </div>

      <Command.List>
        <Command.Empty>没有找到与「{query}」匹配的文档或指令</Command.Empty>

        {pages.length > 0 && (
          <Command.Group heading="文档">
            {pages.map((doc) => (
              <Command.Item key={doc.path} value={`page:${doc.path}`} onSelect={run(() => router.push(doc.url))}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <FileText className="h-4 w-4 shrink-0 opacity-60" strokeWidth={1.8} />
                  <span className="truncate font-medium">{doc.title}</span>
                </span>
                <span className="lg-mono shrink-0 text-[11.5px] opacity-55">{doc.path}</span>
              </Command.Item>
            ))}
          </Command.Group>
        )}

        {hits.length > 0 && (
          <Command.Group heading="正文匹配">
            {hits.slice(0, 8).map((hit) => (
              <Command.Item key={hit.id} value={`hit:${hit.id}`} onSelect={run(() => router.push(hit.url))}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Hash className="h-3.5 w-3.5 shrink-0 opacity-55" strokeWidth={1.9} />
                  <span className="truncate">{hit.text}</span>
                </span>
                <span className="lg-mono shrink-0 text-[11.5px] opacity-55">
                  {hit.url.replace(/^\/docs\/?/, '') || 'index'}
                </span>
              </Command.Item>
            ))}
          </Command.Group>
        )}

        {actions.length > 0 && (
          <Command.Group heading="快捷指令">
            {actions.map(({ label, hint, Icon, run: action }) => (
              <Command.Item key={hint} value={`action:${hint}`} onSelect={run(action)}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0 opacity-65" strokeWidth={1.8} />
                  <span>{label}</span>
                </span>
                <span className="lg-mono text-[11.5px] opacity-50">{hint}</span>
              </Command.Item>
            ))}
          </Command.Group>
        )}
      </Command.List>

      <div className="flex items-center justify-between border-t border-[var(--lg-hairline)] px-4 py-2.5 text-[11px] text-[var(--lg-text-3)]">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="lg-kbd">↑↓</span> 移动
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="lg-kbd">↵</span> 打开
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="lg-kbd">Esc</span> 关闭
          </span>
        </div>
        <span className="lg-mono text-[11px]">Spotlight</span>
      </div>
    </Command.Dialog>
  );
}

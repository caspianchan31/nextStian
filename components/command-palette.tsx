'use client';

import { Fragment, useEffect, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { Command } from 'cmdk';
import { useTheme } from 'fumadocs-ui/provider/base';
import {
  Archive,
  Copy,
  CloudSun,
  FileDiff,
  Hash,
  KeyRound,
  Link2,
  Moon,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  TerminalSquare,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole } from '@/lib/auth/types';
import { copyText } from '@/lib/client/api';
import { importExportHref } from '@/lib/client/import-export-links';
import { usePageIcons } from '@/lib/client/page-icons';
import { pageIconFor } from '@/lib/client/page-tree';
import {
  ALL_SPACES,
  buildAskPrompt,
  groupResultsByPage,
  hitTrail,
  llmsIndexPath,
  pageTitleFromUrl,
  promptPassages,
  searchShortcutLabel,
  searchSpaceFilter,
  spaceSlugOfUrl,
} from '@/lib/client/search-display';
import { useSessionState } from '@/lib/client/session';
import { buildSpaceSwitchUrl, DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';
import { TEAM_HREF } from '@/lib/client/team-links';
import { SKY_THEME } from '@/lib/client/theme';
import { PageIcon } from './page-icon';
import { useCurrentSpace } from './use-current-space';
import {
  highlighted,
  highlightUrl,
  useSearchState,
  type ContentType,
  type SearchFilters,
  type UpdatedRange,
} from './use-search';

type Choice = { value: string; label: string; count?: number };
type FilterName = keyof SearchFilters;

const noSubscription = () => () => {};

function devicePlatform() {
  const agent = navigator as Navigator & { userAgentData?: { platform?: string } };
  return agent.userAgentData?.platform || navigator.platform || navigator.userAgent;
}

/** "⌘K" or "Ctrl K" for this device, or null while rendering on the server. */
export function useSearchShortcutLabel(): string | null {
  return useSyncExternalStore(
    noSubscription,
    () => searchShortcutLabel(devicePlatform()),
    () => null,
  );
}

/** Another modal dialog owns the keyboard, and the palette would open behind it. */
const modalIsOpen = () => document.querySelector('[aria-modal="true"]') !== null;

const UPDATED_LABELS: Record<UpdatedRange, string> = { '7d': '近 7 天', '30d': '近 30 天', '365d': '近一年' };
const TYPE_LABELS: Record<ContentType, string> = {
  openapi: 'OpenAPI',
  mermaid: 'Mermaid 图',
  math: '公式',
  code: '代码',
  text: '纯文本',
};

function FilterSelect({
  label,
  all,
  selected,
  options,
  onChange,
}: {
  label: string;
  all: string;
  selected?: Choice;
  options: Choice[];
  onChange: (choice?: Choice) => void;
}) {
  const list =
    selected && !options.some((option) => option.value === selected.value) ? [selected, ...options] : options;
  return (
    <select
      aria-label={label}
      className="lg-input min-w-0 !px-2 !py-1 !text-[12px]"
      value={selected?.value ?? ''}
      onChange={(event) => {
        const choice = list.find((option) => option.value === event.target.value);
        onChange(choice && { value: choice.value, label: choice.label });
      }}
    >
      <option value="">{all}</option>
      {list.map((option) => (
        <option key={option.value} value={option.value}>
          {option.count === undefined ? option.label : `${option.label} (${option.count})`}
        </option>
      ))}
    </select>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
  seed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A query to start with, e.g. from the sky theme's search bar. */
  seed?: { query: string };
}) {
  const router = useRouter();
  const space = useCurrentSpace(open);
  const sessionUser = useSessionState()?.user;
  const signedIn = Boolean(sessionUser);
  const canManageTeam = sessionUser ? isAdminRole(sessionUser.role) : false;
  const stats = useStats(space.slug);
  const pageIcons = usePageIcons();
  const { resolvedTheme, setTheme } = useTheme();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Partial<Record<FilterName, Choice>>>({});
  const spaceFilter = searchSpaceFilter(selected.space?.value, space.slug);
  const { hits, facets, loading, failed } = useSearchState(
    open ? query : '',
    {
      space: spaceFilter,
      ancestor: selected.ancestor?.value,
      author: selected.author?.value,
      updated: selected.updated?.value as UpdatedRange | undefined,
      contentType: selected.contentType?.value,
    },
    true,
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLSelectElement) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (!open && modalIsOpen()) return;
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelected({});
    }
  }, [open]);

  useEffect(() => {
    if (seed) setQuery(seed.query);
  }, [seed]);

  useEffect(() => {
    setSelected((previous) => ({ ...previous, space: undefined, ancestor: undefined }));
  }, [space.slug]);

  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const dark = resolvedTheme === 'dark';
  const goTo = (route: '/proposals' | '/playground' | '/keys') =>
    router.push(space.slug === DEFAULT_SPACE_SLUG ? route : buildSpaceSwitchUrl(route, space.slug));

  const actions = [
    ...(signedIn
      ? [{ label: '提案审批', hint: 'proposals', Icon: FileDiff, run: () => goTo('/proposals') }]
      : []),
    { label: 'MCP 演练台', hint: 'mcp', Icon: TerminalSquare, run: () => goTo('/playground') },
    ...(signedIn
      ? [
          { label: 'API Key 与接入', hint: 'keys', Icon: KeyRound, run: () => goTo('/keys') },
        ]
      : []),
    ...(canManageTeam
      ? [{ label: '团队成员', hint: 'team', Icon: Users, run: () => router.push(TEAM_HREF) }]
      : []),
    ...(signedIn
      ? [
          { label: '用户中心', hint: 'account', Icon: ShieldCheck, run: () => router.push('/account') },
        ]
      : []),
    ...(space.canManage
      ? [
          {
            label: `空间设置：${space.name}`,
            hint: 'space',
            Icon: Settings,
            run: () => router.push(`/spaces/${encodeURIComponent(space.slug)}`),
          },
          {
            label: `导入导出：${space.name}`,
            hint: 'import',
            Icon: Archive,
            run: () => router.push(importExportHref(space.slug)),
          },
        ]
      : []),
    {
      label: dark ? '切换至浅色模式' : '切换至深色模式',
      hint: 'theme',
      Icon: dark ? Sun : Moon,
      run: () => setTheme(dark ? 'light' : 'dark'),
    },
    {
      label: resolvedTheme === SKY_THEME ? '切回默认外观' : '切换到晴空主题',
      hint: 'sky',
      Icon: CloudSun,
      run: () => setTheme(resolvedTheme === SKY_THEME ? 'light' : SKY_THEME),
    },
    {
      label: '复制 /llms.txt 索引地址',
      hint: 'copy',
      Icon: Link2,
      run: () => {
        copyText(`${window.location.origin}${llmsIndexPath(space.slug)}`).then(
          () => toast.success('已复制 /llms.txt 地址'),
          () => toast.error('复制失败，浏览器拒绝了剪贴板访问'),
        );
      },
    },
  ].filter((item) => matches(`${item.label} ${item.hint}`));

  const filtered = Object.values(selected).some(Boolean);
  const titleMatches =
    needle && filtered ? [] : (stats?.docs ?? []).filter((doc) => matches(`${doc.title} ${doc.path}`));
  const results = groupResultsByPage(titleMatches, hits.slice(0, 8));
  const passages = needle && !loading ? promptPassages(hits, spaceFilter, space.nameOf) : [];
  const scopeLabel = spaceFilter ? `「${space.nameOf(spaceFilter)}」空间` : '所有可读空间';
  const resultsHeading = `页面 · ${spaceFilter ? space.nameOf(spaceFilter) : '所有可读空间'}`;
  const spaceCounts = new Map((facets?.space ?? []).map((item) => [item.value, item.count]));
  const readable =
    space.spaces.length > 0
      ? space.spaces
      : (facets?.space ?? []).map(({ value, label }) => ({ slug: value, name: label }));
  const otherSpaces = readable
    .filter((item) => item.slug !== space.slug)
    .map((item) => ({
      value: item.slug,
      label: item.name || item.slug,
      count: selected.space?.value === ALL_SPACES ? (spaceCounts.get(item.slug) ?? 0) : undefined,
    }));

  async function copyPrompt() {
    const prompt = buildAskPrompt(query.trim(), window.location.origin, passages);
    const names = [...new Set(passages.map((passage) => passage.spaceName))].join('、');
    try {
      await copyText(prompt);
      toast.success('已复制给 AI 的提示词', { description: `内容来自：${names}` });
    } catch {
      toast.error('复制失败，浏览器拒绝了剪贴板访问');
    }
  }
  const choose = (name: FilterName) => (choice?: Choice) =>
    setSelected((previous) => ({
      ...previous,
      [name]: choice,
      ...(name === 'space' ? { ancestor: undefined } : {}),
    }));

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
          placeholder="搜索页面标题、内容或快捷指令…"
        />
        <span className="lg-kbd pointer-events-none absolute right-4">Esc</span>
      </div>

      {needle && (
        <div
          className="grid grid-cols-2 gap-1.5 border-b border-[var(--lg-hairline)] px-3 py-2 sm:grid-cols-3"
          onKeyDown={(event) => {
            if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation();
          }}
        >
          <FilterSelect
            label="搜索范围"
            all={`当前空间：${space.name}`}
            selected={selected.space}
            options={[{ value: ALL_SPACES, label: '所有空间' }, ...otherSpaces]}
            onChange={choose('space')}
          />
          <FilterSelect
            label="页面范围"
            all="全部页面"
            selected={selected.ancestor}
            options={(facets?.ancestor ?? []).map(({ value, label, space, count }) => ({
              value,
              label: `${label} · ${space}`,
              count,
            }))}
            onChange={choose('ancestor')}
          />
          <FilterSelect
            label="更新时间"
            all="任意时间"
            selected={selected.updated}
            options={(facets?.updated ?? []).map(({ value, count }) => ({
              value,
              label: UPDATED_LABELS[value],
              count,
            }))}
            onChange={choose('updated')}
          />
          <FilterSelect
            label="内容类型"
            all="全部类型"
            selected={selected.contentType}
            options={(facets?.contentType ?? []).map(({ value, count }) => ({
              value,
              label: TYPE_LABELS[value],
              count,
            }))}
            onChange={choose('contentType')}
          />
          {facets?.author && (
            <FilterSelect
              label="作者"
              all="全部作者"
              selected={selected.author}
              options={facets.author}
              onChange={choose('author')}
            />
          )}
          {filtered && (
            <button type="button" className="lg-btn lg-btn-sm text-[12px]" onClick={() => setSelected({})}>
              清除筛选
            </button>
          )}
          {facets && !facets.complete && (
            <span className="col-span-full text-[11px] text-[var(--lg-text-3)]">筛选计数基于部分结果</span>
          )}
        </div>
      )}

      <Command.List>
        {failed ? (
          <div role="alert" className="px-3 py-2 text-[12px] text-[var(--lg-red)]">
            正文检索失败，请稍后重试
          </div>
        ) : (
          <Command.Empty>{loading ? '正在检索…' : `没有找到与「${query}」匹配的页面或指令`}</Command.Empty>
        )}

        {results.length > 0 && (
          <Command.Group heading={resultsHeading}>
            {results.map((result) => {
              const spaceName = space.nameOf(spaceSlugOfUrl(result.url));
              return (
                <Fragment key={result.url}>
                  <Command.Item
                    value={`page:${result.url}`}
                    onSelect={run(() => router.push(result.page ? highlightUrl(result.url, query) : result.url))}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2.5">
                      <PageIcon icon={pageIconFor(pageIcons, result.url)} className="!h-4 !w-4 !text-[14px]" />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate font-medium">
                          {result.page ? highlighted(result.page, 16) : result.title || pageTitleFromUrl(result.url)}
                        </span>
                        <span className="truncate text-[11px] font-normal text-[var(--lg-text-3)]">
                          {result.page ? hitTrail(result.page, result.page, spaceName) : spaceName}
                        </span>
                      </span>
                    </span>
                  </Command.Item>
                  {result.sections.map((hit) => (
                    <Command.Item
                      key={hit.id}
                      value={`hit:${hit.id}`}
                      onSelect={run(() => router.push(highlightUrl(hit.url, query)))}
                      className="!ps-9"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Hash className="h-3.5 w-3.5 shrink-0 opacity-55" strokeWidth={1.9} />
                        <span className="truncate">{highlighted(hit, 16)}</span>
                      </span>
                    </Command.Item>
                  ))}
                </Fragment>
              );
            })}
          </Command.Group>
        )}

        {passages.length > 0 && (
          <Command.Group heading="给 AI">
            <Command.Item value="action:copy-prompt" onSelect={run(() => void copyPrompt())}>
              <span className="flex min-w-0 items-center gap-2.5">
                <Copy className="h-4 w-4 shrink-0 opacity-65" strokeWidth={1.8} />
                <span className="truncate">复制给 AI 的提示词</span>
              </span>
              <span className="truncate text-[11.5px] opacity-55">
                {passages.length} 条片段 · {scopeLabel}
              </span>
            </Command.Item>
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

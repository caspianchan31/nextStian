'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUpRight, Check, Copy, FileText, RotateCcw, Search, Send, Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/lib/client/api';
import { buildAskPrompt, hitTrail, pageHitsById, spaceSlugOfUrl } from '@/lib/client/search-display';
import { useCurrentSpace } from './use-current-space';
import { highlighted, highlightUrl, useSearchState } from './use-search';
import { APPLE_SPRING } from './ui/liquid-primitives';

const SUGGESTIONS = ['乐观锁', 'Scoped API Key', 'llms.txt', '回滚'];

/** Retrieval drawer. No model is wired in: it finds passages and hands them to your own AI. */
export function AskAI({ open, onClose, seed }: { open: boolean; onClose: () => void; seed?: { query: string } }) {
  const [input, setInput] = useState('');
  const [question, setQuestion] = useState('');
  const [copied, setCopied] = useState(false);
  const [allSpaces, setAllSpaces] = useState(false);
  const space = useCurrentSpace(open);
  const { hits, loading, failed } = useSearchState(
    open ? question : '',
    allSpaces ? {} : { space: space.slug },
  );
  const pages = pageHitsById(hits);
  const scopeLabel = allSpaces ? '所有可读空间' : `「${space.name}」空间`;

  useEffect(() => {
    if (seed) submitQuery(seed.query);
  }, [seed]);

  useEffect(() => {
    if (!open) setAllSpaces(false);
  }, [open]);

  useEffect(() => {
    setAllSpaces(false);
  }, [space.slug]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  async function copyPrompt() {
    const passages = hits.slice(0, 6).map((hit) => {
      const slug = spaceSlugOfUrl(hit.url);
      return { text: hit.text, citationUrl: hit.citationUrl, space: slug, spaceName: space.nameOf(slug) };
    });
    const prompt = buildAskPrompt(question, window.location.origin, passages);
    const names = [...new Set(passages.map((passage) => passage.spaceName))].join('、');
    try {
      await copyText(prompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toast.success('已复制完整提示词', { description: `内容来自：${names}` });
    } catch {
      toast.error('复制失败，浏览器拒绝了剪贴板访问');
    }
  }

  function submitQuery(next: string) {
    const trimmed = next.trim();
    if (!trimmed) return;
    setInput(trimmed);
    setQuestion(trimmed);
  }

  function reset() {
    setInput('');
    setQuestion('');
    setCopied(false);
  }

  return (
    <AnimatePresence>
      {open && (
        <>
          {/* Click-outside frosted scrim */}
          <motion.div
            key="ask-ai-backdrop"
            aria-hidden
            className="fixed inset-0 z-30 bg-black/15 backdrop-blur-[4px] dark:bg-black/45"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
          />
          <motion.aside
            key="ask-ai-panel"
            role="dialog"
            aria-label="Ask AI 文档检索"
            className="lg-float fixed right-4 top-[76px] z-40 flex max-h-[calc(100dvh-96px)] w-[380px] max-w-[calc(100vw-24px)] flex-col overflow-hidden"
            initial={{ opacity: 0, x: 18, scale: 0.985 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: 14, scale: 0.985 }}
            transition={APPLE_SPRING}
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--lg-hairline)] px-4 py-3.5">
              <div className="flex items-center gap-2.5">
                <span className="grid h-8 w-8 place-items-center rounded-[10px] bg-[var(--lg-ink)] text-[var(--lg-ink-fg)]">
                  <Sparkles className="h-4 w-4" strokeWidth={1.9} />
                </span>
                <div>
                  <div className="text-[13.5px] font-semibold tracking-tight text-[var(--lg-text)]">
                    Ask AI 检索
                  </div>
                  <div className="text-[11px] text-[var(--lg-text-3)]">本地检索 · 引用直达</div>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {question && (
                  <button
                    type="button"
                    aria-label="清空当前检索"
                    className="lg-btn lg-btn-sm !h-7 !px-2.5 text-[11.5px]"
                    onClick={reset}
                  >
                    <RotateCcw className="h-3 w-3" strokeWidth={2} />
                    清空
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭 Ask AI"
                  className="lg-btn lg-btn-icon !h-7 !w-7"
                  onClick={onClose}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={2} />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4">
              <div className="rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                本站不外传任何数据。输入问题后从{scopeLabel}检索最新原文片段，点击引用直达章节，或复制完整提示词粘贴给你的 AI。
              </div>

              <div role="group" aria-label="检索范围" className="flex gap-1.5">
                {[false, true].map((all) => (
                  <button
                    key={String(all)}
                    type="button"
                    aria-pressed={allSpaces === all}
                    className={`lg-btn lg-btn-sm min-w-0 !text-[11.5px] ${allSpaces === all ? 'lg-btn-primary' : ''}`}
                    onClick={() => {
                      setAllSpaces(all);
                      setCopied(false);
                    }}
                  >
                    <span className="truncate">{all ? '所有空间' : `当前空间：${space.name}`}</span>
                  </button>
                ))}
              </div>

              {!question && (
                <div className="flex flex-col gap-2">
                  <span className="px-0.5 text-[11.5px] font-medium text-[var(--lg-text-3)]">试试检索</span>
                  <div className="flex flex-wrap gap-1.5">
                    {SUGGESTIONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        className="lg-btn lg-btn-pill lg-btn-sm"
                        onClick={() => submitQuery(item)}
                      >
                        <Search className="h-3 w-3 text-[var(--lg-text-3)]" />
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {question && (
                <div className="flex flex-col gap-3">
                  {/* Monochrome Ink User Bubble */}
                  <div className="self-end rounded-[14px] rounded-tr-sm bg-[var(--lg-ink)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--lg-ink-fg)]">
                    {question}
                  </div>

                  {/* Grounded Retrieval Card */}
                  <div className="flex flex-col gap-2.5 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-3">
                    <div className="flex items-center justify-between text-[11.5px] text-[var(--lg-text-3)]">
                      <span className="font-semibold text-[var(--lg-text-2)]">
                        {loading
                          ? '正在检索本地文档…'
                          : hits.length > 0
                            ? `命中 ${Math.min(hits.length, 6)} 条相关片段`
                            : failed
                              ? '检索失败'
                              : '未找到匹配片段'}
                      </span>
                      {!loading && hits.length > 0 && (
                        <button
                          type="button"
                          className="inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--lg-text)] underline decoration-[var(--lg-border-strong)] underline-offset-4 hover:opacity-80"
                          onClick={copyPrompt}
                        >
                          {copied ? <Check className="h-3 w-3 text-[var(--lg-green-dot)]" /> : <Copy className="h-3 w-3" />}
                          {copied ? '已复制' : '复制 Prompt'}
                        </button>
                      )}
                    </div>

                    {loading ? (
                      <p className="text-[12.5px] text-[var(--lg-text-3)]">正在扫描最新知识库索引…</p>
                    ) : hits.length === 0 ? (
                      <p className="text-[12.5px] text-[var(--lg-text-2)]">
                        {failed ? '请清空后重试。' : '可以换一个关键词，例如「乐观锁」「MCP」或「llms.txt」。'}
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {hits.slice(0, 6).map((hit) => (
                          <Link
                            key={hit.id}
                            href={highlightUrl(hit.url, question)}
                            onClick={onClose}
                            className="group flex flex-col gap-1.5 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-3 text-[12.5px] transition-all hover:border-[var(--lg-border-strong)] hover:shadow-[var(--lg-shadow-xs)]"
                          >
                            <span className="line-clamp-3 leading-relaxed text-[var(--lg-text)]">
                              {highlighted(hit, 60)}
                            </span>
                            <span className="flex min-w-0 items-center justify-between gap-2">
                              <span className="lg-chip min-w-0 !py-0.5 !text-[10.5px]">
                                <FileText className="h-2.5 w-2.5 shrink-0" />
                                <span className="truncate">
                                  {hitTrail(hit, pages.get(hit.pageId), space.nameOf(spaceSlugOfUrl(hit.url)))}
                                </span>
                              </span>
                              <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)] transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-[var(--lg-text)]" />
                            </span>
                          </Link>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Composer */}
            <form
              className="flex items-center gap-2 border-t border-[var(--lg-hairline)] p-3"
              onSubmit={(event) => {
                event.preventDefault();
                submitQuery(input);
              }}
            >
              <input
                autoFocus
                className="lg-input !rounded-full !py-2 !text-[13px]"
                aria-label="输入检索问题"
                placeholder="输入关键词，例如：乐观锁…"
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
              <button
                type="submit"
                aria-label="开始检索"
                className="lg-btn lg-btn-primary lg-btn-pill lg-btn-icon shrink-0"
                disabled={!input.trim()}
              >
                <Send className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </form>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

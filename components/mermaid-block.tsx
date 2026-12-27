'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { useTheme } from 'next-themes';
import {
  AlertTriangle,
  Check,
  Copy,
  Minus,
  Plus,
  RotateCcw,
  X,
  ZoomIn,
} from 'lucide-react';

export interface MermaidBlockProps {
  code: string;
  className?: string;
}

const FONT_STACK =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Hiragino Sans GB', sans-serif";

const LIGHT_THEME_VARIABLES = {
  darkMode: false,
  background: 'transparent',
  fontFamily: FONT_STACK,
  fontSize: '13.5px',
  primaryColor: '#FFFFFF',
  primaryBorderColor: '#D4D4D8',
  primaryTextColor: '#18181B',
  secondaryColor: '#F5F5F4',
  secondaryBorderColor: '#D4D4D8',
  secondaryTextColor: '#18181B',
  tertiaryColor: '#F5F5F4',
  tertiaryBorderColor: '#D4D4D8',
  tertiaryTextColor: '#18181B',
  lineColor: '#71717A',
  textColor: '#18181B',
  mainBkg: '#FFFFFF',
  nodeBorder: '#D4D4D8',
  clusterBkg: '#F5F5F4',
  clusterBorder: '#D4D4D8',
  edgeLabelBackground: '#FAFAFA',
  actorBkg: '#FFFFFF',
  actorBorder: '#D4D4D8',
  actorTextColor: '#18181B',
  signalColor: '#71717A',
  signalTextColor: '#18181B',
  noteBkgColor: '#F5F5F4',
  noteBorderColor: '#D4D4D8',
  noteTextColor: '#18181B',
} as const;

const DARK_THEME_VARIABLES = {
  darkMode: true,
  background: 'transparent',
  fontFamily: FONT_STACK,
  fontSize: '13.5px',
  primaryColor: '#14171F',
  primaryBorderColor: 'rgba(255,255,255,0.22)',
  primaryTextColor: '#F4F4F5',
  secondaryColor: '#0E1117',
  secondaryBorderColor: 'rgba(255,255,255,0.22)',
  secondaryTextColor: '#F4F4F5',
  tertiaryColor: '#0E1117',
  tertiaryBorderColor: 'rgba(255,255,255,0.22)',
  tertiaryTextColor: '#F4F4F5',
  lineColor: '#A1A1AA',
  textColor: '#F4F4F5',
  mainBkg: '#14171F',
  nodeBorder: 'rgba(255,255,255,0.22)',
  clusterBkg: '#0E1117',
  clusterBorder: 'rgba(255,255,255,0.22)',
  edgeLabelBackground: '#0A0C10',
  actorBkg: '#14171F',
  actorBorder: 'rgba(255,255,255,0.22)',
  actorTextColor: '#F4F4F5',
  signalColor: '#A1A1AA',
  signalTextColor: '#F4F4F5',
  noteBkgColor: '#0E1117',
  noteBorderColor: 'rgba(255,255,255,0.22)',
  noteTextColor: '#F4F4F5',
} as const;

/** Serialize Mermaid initialize + render calls so concurrent blocks never race on global config. */
let renderQueue: Promise<unknown> = Promise.resolve();

function enqueueMermaidRender(
  svgId: string,
  source: string,
  isDark: boolean,
): Promise<string> {
  const job = renderQueue.then(async () => {
    const { default: mermaid } = await import('mermaid');
    const config: NonNullable<Parameters<typeof mermaid.initialize>[0]> & {
      htmlLabels: false;
    } = {
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      theme: 'base',
      themeVariables: isDark ? DARK_THEME_VARIABLES : LIGHT_THEME_VARIABLES,
    };
    mermaid.initialize(config);
    const rendered = await mermaid.render(svgId, source);
    return rendered.svg;
  });
  renderQueue = job.catch(() => undefined);
  return job;
}

function useIsDarkMode(): boolean {
  const { resolvedTheme } = useTheme();
  const [domDark, setDomDark] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDomDark(root.classList.contains('dark'));
    sync();

    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  if (resolvedTheme === 'dark') return true;
  if (resolvedTheme === 'light') return false;
  return domDark;
}

export function MermaidBlock({ code, className }: MermaidBlockProps): ReactElement {
  const isDark = useIsDarkMode();
  const rawId = useId();
  const renderSeqRef = useRef(0);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);

  const trimmedCode = useMemo(() => code.trim(), [code]);
  const safeBaseId = useMemo(
    () => `nextstian-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawId],
  );

  useEffect(() => {
    if (!trimmedCode) {
      setSvg(null);
      setError('Mermaid 代码块为空');
      return;
    }

    let cancelled = false;
    renderSeqRef.current += 1;
    const svgId = `${safeBaseId}-${renderSeqRef.current}`;

    enqueueMermaidRender(svgId, trimmedCode, isDark)
      .then((renderedSvg) => {
        if (cancelled) return;
        setSvg(renderedSvg);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const stray = document.getElementById(`d${svgId}`);
        if (stray?.parentNode) stray.parentNode.removeChild(stray);
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.split('\n')[0]
            : '语法解析失败';
        setSvg(null);
        setError(message);
      });

    return () => {
      cancelled = true;
    };
  }, [trimmedCode, isDark, safeBaseId]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, [code]);

  const openLightbox = useCallback(() => {
    setZoom(1);
    setExpanded(true);
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100));
  }, []);

  const zoomIn = useCallback(() => {
    setZoom((z) => Math.min(2.5, Math.round((z + 0.25) * 100) / 100));
  }, []);

  const resetZoom = useCallback(() => setZoom(1), []);

  const lightbox =
    expanded && svg && typeof document !== 'undefined'
      ? createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Mermaid 架构图放大预览"
            className="nextstian-mermaid-lightbox-backdrop"
            onClick={(event) => {
              if (event.target === event.currentTarget) setExpanded(false);
            }}
          >
            <div className="lg-float nextstian-mermaid-lightbox-panel">
              <div className="nextstian-mermaid-header">
                <span className="nextstian-mermaid-badge">mermaid</span>
                <div className="nextstian-mermaid-actions">
                  <button
                    type="button"
                    onClick={zoomOut}
                    aria-label="缩小"
                    title="缩小"
                    className="nextstian-mermaid-action-btn"
                  >
                    <Minus size={14} strokeWidth={1.8} />
                  </button>
                  <span className="nextstian-mermaid-zoom-label lg-mono">
                    {Math.round(zoom * 100)}%
                  </span>
                  <button
                    type="button"
                    onClick={zoomIn}
                    aria-label="放大"
                    title="放大"
                    className="nextstian-mermaid-action-btn"
                  >
                    <Plus size={14} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    onClick={resetZoom}
                    aria-label="重置缩放"
                    title="重置缩放"
                    className="nextstian-mermaid-action-btn"
                  >
                    <RotateCcw size={13.5} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    onClick={handleCopy}
                    aria-label="复制源码"
                    title={copied ? '已复制' : '复制源码'}
                    className="nextstian-mermaid-action-btn"
                  >
                    {copied ? (
                      <Check size={14} strokeWidth={1.9} />
                    ) : (
                      <Copy size={14} strokeWidth={1.8} />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    aria-label="关闭预览"
                    title="关闭 (Esc)"
                    className="nextstian-mermaid-action-btn"
                  >
                    <X size={14.5} strokeWidth={1.85} />
                  </button>
                </div>
              </div>
              <div className="nextstian-mermaid-lightbox-stage">
                <div
                  className="nextstian-mermaid-svg"
                  style={{
                    transform: `scale(${zoom})`,
                    transformOrigin: 'top center',
                    transition: 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              </div>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <div
        className={`nextstian-mermaid-block [&_svg_.node_rect]:[rx:10px] [&_svg_.node_rect]:[ry:10px]${className ? ` ${className}` : ''}`}
        data-mermaid-block="true"
      >
        <div className="nextstian-mermaid-header">
          <span className="nextstian-mermaid-badge">mermaid</span>
          <div className="nextstian-mermaid-actions">
            <button
              type="button"
              onClick={handleCopy}
              aria-label="复制源码"
              title={copied ? '已复制' : '复制源码'}
              className="nextstian-mermaid-action-btn"
            >
              {copied ? (
                <Check size={14} strokeWidth={1.9} />
              ) : (
                <Copy size={14} strokeWidth={1.8} />
              )}
            </button>
            <button
              type="button"
              onClick={openLightbox}
              disabled={!svg}
              aria-label="放大预览"
              title="放大预览"
              className="nextstian-mermaid-action-btn"
            >
              <ZoomIn size={14.5} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {error ? (
          <div className="nextstian-mermaid-fallback">
            <div className="nextstian-mermaid-error" role="alert">
              <AlertTriangle size={14} strokeWidth={1.85} className="shrink-0" />
              <span className="truncate">Mermaid 渲染失败：{error}</span>
            </div>
            <pre className="nextstian-mermaid-source">
              <code>{code}</code>
            </pre>
          </div>
        ) : svg ? (
          <div className="nextstian-mermaid-canvas">
            <div
              className="nextstian-mermaid-svg"
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>
        ) : (
          <div className="nextstian-mermaid-loading" aria-busy="true">
            <span className="lg-mono">正在渲染 Mermaid 图表…</span>
          </div>
        )}
      </div>
      {lightbox}
    </>
  );
}

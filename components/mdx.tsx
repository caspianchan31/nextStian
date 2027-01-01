import type { ComponentProps, ReactNode } from 'react';
import { Children, isValidElement } from 'react';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { MermaidBlock } from './mermaid-block';
import { OpenAPIBlock } from './openapi-block';

const splitItems = (value: unknown) =>
  typeof value === 'string'
    ? value
        .split(/[,|]/)
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;

/** Authors pass string attributes only, so `items` is a comma separated list here. */
function MarkdownTabs({
  items,
  children,
  ...props
}: {
  items?: string;
  children?: ReactNode;
  defaultValue?: string;
  groupId?: string;
}) {
  const labels =
    splitItems(items) ??
    Children.toArray(children).flatMap((child) =>
      isValidElement<{ value?: string }>(child) && child.props.value ? [child.props.value] : [],
    );
  return (
    <Tabs items={labels} {...props}>
      {children}
    </Tabs>
  );
}

function MarkdownAccordions({ type, ...props }: { type?: string; children?: ReactNode }) {
  return <Accordions multiple={type === 'multiple'} {...(props as ComponentProps<typeof Accordions>)} />;
}

function MarkdownOpenAPI({
  spec,
  title,
  defaultExpanded,
  children,
}: {
  spec?: string;
  title?: string;
  defaultExpanded?: string;
  children?: ReactNode;
}) {
  if (typeof spec === 'string') {
    return (
      <OpenAPIBlock
        spec={spec}
        title={title}
        defaultExpanded={defaultExpanded === 'true' ? true : defaultExpanded === 'false' ? false : undefined}
      />
    );
  }
  return <div className="my-5">{children}</div>;
}

/** `<Video src="..." title="..." />`. The renderer has already dropped an unsafe `src`. */
export function MarkdownVideo({ src, title }: { src?: string; title?: string; children?: ReactNode }) {
  if (typeof src !== 'string' || !src.trim()) return null;
  return (
    <video
      src={src}
      title={title}
      aria-label={title || undefined}
      controls
      preload="metadata"
      playsInline
      className="my-5 block w-full max-w-full h-auto rounded-[14px] border border-[var(--lg-border)] bg-black shadow-sm"
    />
  );
}

export function getMDXComponents() {
  return {
    ...defaultMdxComponents,
    /* Native <img> preserves browser session cookies for private space assets (never next/image). */
    img: ({ src, alt, title }: ComponentProps<'img'>) => (
      <img
        src={src}
        alt={alt ?? ''}
        title={title}
        loading="lazy"
        decoding="async"
        className="my-5 max-w-full h-auto rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] shadow-sm"
      />
    ),
    MermaidBlock,
    OpenAPIBlock,
    OpenAPI: MarkdownOpenAPI,
    Video: MarkdownVideo,
    Steps,
    Step,
    Tabs: MarkdownTabs,
    Tab,
    Accordions: MarkdownAccordions,
    Accordion,
  };
}

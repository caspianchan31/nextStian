import type { ComponentProps, ReactNode } from 'react';
import { Children, isValidElement } from 'react';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';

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

export function getMDXComponents() {
  return {
    ...defaultMdxComponents,
    /* Markdown images carry no dimensions, which next/image requires. */
    img: ({ src, alt, title }: ComponentProps<'img'>) => (
      <img
        src={src}
        alt={alt ?? ''}
        title={title}
        loading="lazy"
        className="rounded-2xl border border-[var(--lg-border)] shadow-sm"
      />
    ),
    Steps,
    Step,
    Tabs: MarkdownTabs,
    Tab,
    Accordions: MarkdownAccordions,
    Accordion,
  };
}

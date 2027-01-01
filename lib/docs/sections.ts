import GithubSlugger from 'github-slugger';
import { parseBody, splitFrontmatter, validateDocument, type MdNode } from './validate';
import { DocsError } from '../errors';
import { READ_PARSE_BUDGET_MS, withParseBudget } from './parse-budget';

export interface Section {
  /** anchor slug, unique within the document */
  id: string;
  title: string;
  depth: number;
  /** offset of the heading line in the body */
  start: number;
  /** offset just after the heading line */
  contentStart: number;
  /** offset where the next heading of the same or a higher level begins */
  end: number;
}

export function headingText(node: MdNode): string {
  if (
    node.type === 'text' ||
    node.type === 'inlineCode' ||
    node.type === 'inlineMath' ||
    node.type === 'math'
  ) {
    return node.value ?? '';
  }
  return (node.children ?? []).map(headingText).join('');
}

function allHeadings(node: MdNode, out: MdNode[] = []): MdNode[] {
  if (node.type === 'heading') out.push(node);
  else for (const child of node.children ?? []) allHeadings(child, out);
  return out;
}

/** Splits `Title [#id]`, without a pattern that retries at every blank of a long run. */
function splitCustomId(heading: string): { title: string; custom?: string } {
  const trimmed = heading.trimEnd();
  if (!trimmed.endsWith(']')) return { title: heading };
  const open = trimmed.indexOf('[#', trimmed.lastIndexOf(']', trimmed.length - 2) + 1);
  if (open < 0 || open + 3 > trimmed.length - 1) return { title: heading };
  return { title: trimmed.slice(0, open).trimEnd(), custom: trimmed.slice(open + 2, -1) };
}

/**
 * Top level headings only: a heading inside a component belongs to the enclosing
 * section. Ids are slugged over every heading so they match the rendered anchors.
 */
export function listSections(body: string, format: 'md' | 'mdx'): Section[] {
  return withParseBudget(READ_PARSE_BUDGET_MS, () => readSections(body, format), `sections ${format}\n${body}`);
}

function readSections(body: string, format: 'md' | 'mdx'): Section[] {
  const slugger = new GithubSlugger();
  const root = parseBody(body, format);
  const topLevel = new Set(root.children ?? []);
  const sections = allHeadings(root).flatMap((node) => {
    const start = node.position!.start.offset!;
    const contentStart = node.position!.end.offset!;
    const rawTitle = headingText(node);
    const { title, custom } = splitCustomId(rawTitle);
    const id = custom ? (slugger.slug(custom), custom) : slugger.slug(title);
    if (!topLevel.has(node)) return [];
    return [{ id, title, depth: node.depth ?? 1, start, contentStart, end: body.length }];
  });
  for (let index = 0; index < sections.length; index++) {
    const next = sections.slice(index + 1).find((other) => other.depth <= sections[index].depth);
    if (next) sections[index].end = next.start;
  }
  return sections;
}

/** `heading` is matched against the anchor id first, then the exact title. */
export function findSection(sections: Section[], heading: string): Section {
  const wanted = heading.trim().replace(/^#+\s*/, '');
  const byId = sections.filter((section) => section.id === wanted);
  const matches = byId.length > 0 ? byId : sections.filter((section) => section.title === wanted);
  const available = sections.map((section) => ({ id: section.id, title: section.title, depth: section.depth }));
  if (matches.length === 0) {
    throw new DocsError('not_found', `No heading "${wanted}" in this document`, { outline: available });
  }
  if (matches.length > 1) {
    throw new DocsError('bad_request', `Heading "${wanted}" is ambiguous, use its id`, { outline: available });
  }
  return matches[0];
}

export type PatchMode = 'replace' | 'append' | 'prepend';

/**
 * Rewrites one section and leaves every other byte alone. The heading line is
 * kept; `content` is the text below it. A section covers its subsections.
 */
export function patchSectionBody(body: string, section: Section, content: string, mode: PatchMode): string {
  const head = body.slice(0, section.contentStart);
  const current = body.slice(section.contentStart, section.end).replace(/^\s*\n/, '').trimEnd();
  const addition = content.replace(/^\s*\n/, '').trimEnd();
  const merged =
    mode === 'replace' ? addition : mode === 'append' ? [current, addition] : [addition, current];
  const text = Array.isArray(merged) ? merged.filter(Boolean).join('\n\n') : merged;
  const tail = body.slice(section.end);
  return `${head}\n\n${text}${text ? '\n' : ''}${tail ? `\n${tail}` : ''}`;
}

interface LocatedSection {
  source: string;
  /** offsets into `source`, frontmatter included */
  start: number;
  end: number;
  sections: Section[];
  section: Section;
}

function locateSection(source: string, heading: string, format: 'md' | 'mdx'): LocatedSection {
  const { body } = splitFrontmatter(source);
  const offset = source.length - body.length;
  const sections = listSections(body, format);
  const section = findSection(sections, heading);
  return { source, start: offset + section.start, end: offset + section.end, sections, section };
}

/**
 * Carries a one-section edit made against `base` over to `live`, a newer version of the same
 * page. Returns null unless the heading is found exactly once in all three documents, the edit
 * changed nothing outside that section, and the section in `live` still reads as in `base`.
 */
export function rebaseSectionEdit(input: {
  base: string;
  proposed: string;
  live: string;
  heading: string;
  format: 'md' | 'mdx';
}): string | null {
  try {
    const base = locateSection(input.base, input.heading, input.format);
    const proposed = locateSection(input.proposed, input.heading, input.format);
    const live = locateSection(input.live, input.heading, input.format);
    if (proposed.source.slice(0, proposed.start) !== base.source.slice(0, base.start)) return null;
    if (proposed.source.slice(proposed.end) !== base.source.slice(base.end)) return null;

    const liveSection = live.source.slice(live.start, live.end);
    const liveText = liveSection.trimEnd();
    if (base.source.slice(base.start, base.end).trimEnd() !== liveText) return null;

    const proposedText = proposed.source.slice(proposed.start, proposed.end).trimEnd();
    const gap = liveSection.slice(liveText.length);
    const next = live.source.slice(0, live.start) + proposedText + gap + live.source.slice(live.end);

    const titles = (list: Section[]) => list.map((section) => section.title);
    const expected = [
      ...titles(live.sections.filter((section) => section.start < live.section.start)),
      ...titles(proposed.sections.filter((section) => section.start >= proposed.section.start && section.start < proposed.section.end)),
      ...titles(live.sections.filter((section) => section.start >= live.section.end)),
    ];
    const nextBody = splitFrontmatter(next).body;
    const actual = titles(listSections(nextBody, input.format));
    if (actual.length !== expected.length || actual.some((title, index) => title !== expected[index])) return null;
    validateDocument(next, input.format);
    return next;
  } catch (error) {
    if (error instanceof DocsError) return null;
    throw error;
  }
}

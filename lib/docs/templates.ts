/** Pages under this directory of a space are offered as templates when a page is created. */
export const TEMPLATE_FOLDER = 'templates';

export interface BuiltInTemplate {
  id: string;
  title: string;
  body: string;
}

/** Starter templates offered in every space. They live in code and are never written to a space. */
export const BUILT_IN_TEMPLATES: readonly BuiltInTemplate[] = [
  {
    id: 'meeting-notes',
    title: '会议记录',
    body: [
      '## 基本信息',
      '',
      '- 时间：',
      '- 参会人：',
      '- 记录人：',
      '',
      '## 议题',
      '',
      '1. 第一个议题',
      '',
      '## 讨论',
      '',
      '记下每个议题的主要观点和依据。',
      '',
      '## 结论',
      '',
      '记下已经定下来的事。',
      '',
      '## 待办',
      '',
      '- [ ] 事项（负责人，截止日期）',
      '',
    ].join('\n'),
  },
  {
    id: 'proposal',
    title: '方案',
    body: [
      '## 背景',
      '',
      '现在的问题是什么，为什么要现在解决。',
      '',
      '## 目标',
      '',
      '- 要达到的结果，最好能衡量。',
      '',
      '## 不做的事',
      '',
      '- 这次明确不处理的范围。',
      '',
      '## 方案',
      '',
      '具体怎么做。',
      '',
      '## 备选方案',
      '',
      '考虑过但没选的做法，以及没选的原因。',
      '',
      '## 风险',
      '',
      '- 风险和应对办法。',
      '',
      '## 计划',
      '',
      '- [ ] 第一步（负责人，时间）',
      '',
      '## 待决定',
      '',
      '- 还需要谁来决定什么。',
      '',
    ].join('\n'),
  },
];

const frontmatterPattern = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const assetReferencePattern = /\/api\/spaces\/[^/\s)"'<>]+\/assets\/[A-Za-z0-9_-]{1,128}(?![\w/-])/;

/** A page under `templates/`, other than the directory's own home page. */
export function isTemplatePath(path: string): boolean {
  const lower = path.toLowerCase();
  if (!lower.startsWith(`${TEMPLATE_FOLDER}/`)) return false;
  return !/^templates\/index\.mdx?$/.test(lower);
}

/** The template pages among the pages a reader was given, by title. */
export function spaceTemplates<T extends { path: string; title: string }>(docs: readonly T[]): T[] {
  return docs
    .filter((doc) => isTemplatePath(doc.path))
    .sort((a, b) => (a.title || a.path).localeCompare(b.title || b.path, 'zh-CN') || a.path.localeCompare(b.path));
}

/**
 * The body a new page starts with: the template's source without its frontmatter, so the new page
 * takes the title the writer typed. A body that starts with `---` gets a leading line break, or
 * it would be read as frontmatter.
 */
export function templateBody(source: string): string {
  const body = source.replace(frontmatterPattern, '').replace(/^(?:[ \t]*\r?\n)+/, '');
  return body.startsWith('---') ? `\n${body}` : body;
}

/** The body links to an attachment of this site, which keeps the permissions of its own page. */
export function referencesAssets(body: string): boolean {
  return assetReferencePattern.test(body);
}

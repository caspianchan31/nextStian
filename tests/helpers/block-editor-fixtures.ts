import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { BlockFormat } from '@/lib/editor/document';

export const root = path.resolve(import.meta.dirname, '../..');

const markdownFiles = (dir: string) =>
  readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.mdx?$/.test(file))
    .map((file) => path.posix.join(dir, file.replaceAll('\\', '/')));

export const repositoryDocuments = [
  ...markdownFiles('content/docs'),
  ...markdownFiles('docs'),
  'README.md',
  'README.zh-CN.md',
  'ROADMAP.md',
  'CONTRIBUTING.md',
  'CLA.md',
];

export const formatOf = (file: string): BlockFormat => (file.endsWith('.md') ? 'md' : 'mdx');

export const page = (body: string) => `---\ntitle: 往返用例\ndescription: 块编辑\n---\n\n${body}\n`;

export const fixtures: Record<string, string> = {
  headings: '# 一级\n\n## 二级 [#custom-id]\n\nSetext 标题\n---------\n\n###### 六级 `code`',
  marks: '普通 **粗体** *斜体* ~~删除~~ `行内代码` **`加粗代码`** [链接](https://example.com "标题") 和 __另一种粗体__。',
  cjk: '**注意：**这是中文，*斜体。*后面紧跟汉字；中*间*强调。',
  softBreaks: '第一行\n第二行\n第三行',
  hardBreaks: '第一行  \n第二行\\\n第三行',
  literals: '转义 \\* \\_ \\# \\< \\{ \\[ 与实体 &amp; &lt; 以及 NEXTSTIAN_SETUP_TOKEN、$100、a | b。',
  urls: '裸链接 https://example.com/a_b_c?x=1&y=2 和 www.example.com，邮箱 someone@example.com。',
  bulletList: '- 甲\n- 乙\n  - 嵌套 **粗**\n  - 嵌套二\n\n    嵌套里的第二段\n- 丙',
  starList: '* 星号列表\n* 第二项',
  orderedList: '3. 从三开始\n4. 第四项\n\n5. 松散项',
  taskList: '- [ ] 未完成\n- [x] 已完成\n  - [ ] 子任务',
  mixedTasks: '- [ ] 任务\n- 普通项',
  adjacentLists: '- 甲\n\n* 乙',
  quote: '> 引用一\n> 续行\n>\n> - 引用里的列表\n>\n> ```js\n> const a = 1;\n> ```',
  code: '```ts title="a.ts"\nconst a = `b`;\n\n\nexport {};\n```\n\n````md\n```js\n嵌套围栏\n```\n````\n\n    缩进代码\n\n~~~\n波浪围栏\n~~~',
  mermaid: '```mermaid\nflowchart TD\n  A[开始] --> B{判断}\n```',
  openapiFence:
    '```openapi\nopenapi: 3.1.0\ninfo:\n  title: 接口\n  version: "1"\npaths:\n  /a/{id}:\n    get:\n      responses:\n        "200": { description: ok }\n```',
  table: '| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| `a\\|b` | **粗** | [链](/docs) |\n|  | 空单元格 |  |',
  unevenTable: '| a | b |\n| - | - |\n| 只有一格 |\n| 1 | 2 | 3 |',
  rule: '上\n\n***\n\n下',
  image: '图片 ![说明](/api/spaces/main/assets/a_1 "标题") 在行内。\n\n![独立图片](https://example.com/a.png)',
  inlineMath: '复杂度 $O(\\log n)$，边界 $i<n$。',
  blockMath: '$$\n\\sum_{i=0}^{n} i\n$$\n\n$$ E = mc^2 $$',
  unclosedMath: '旧文档里单独的\n\n$$\n\n后面还有正文。',
  footnote: '带脚注[^1]的段落。\n\n[^1]: 脚注内容。',
  reference: '引用式[链接][ref]和![图][ref]。\n\n[ref]: https://example.com/x "ref"',
  callout: '<Callout title="注意 &quot;引号&quot;" type="warn">\n  第一段，含 **粗体**。\n\n  - 列表\n</Callout>',
  compactCallout: '<Callout>一行内容</Callout>',
  emptyCallout: '<Callout type="info">\n</Callout>',
  nestedComponents: '<Callout>\n  <Cards>\n    <Card title="内层" />\n  </Cards>\n</Callout>',
  cards: '<Cards>\n  <Card title="甲" href="/docs/a" description="说明" />\n  <Card title="乙" />\n</Cards>',
  steps: '<Steps>\n  <Step>\n\n  ### 第一步\n\n  </Step>\n  <Step>\n\n  内容\n\n  </Step>\n</Steps>',
  tabs: '<Tabs items="npm,pnpm">\n  <Tab>\n\n  ```bash\n  npm i\n  ```\n\n  </Tab>\n  <Tab value="pnpm">pnpm i</Tab>\n</Tabs>',
  accordions: '<Accordions type="single">\n  <Accordion title="问" id="q">\n    答\n  </Accordion>\n</Accordions>',
  openapiComponent:
    '<OpenAPI title="接口" defaultExpanded="true">\n\n```openapi\nopenapi: 3.1.0\ninfo: { title: a, version: "1" }\npaths: {}\n```\n\n</OpenAPI>',
  inlineComponent: '一段里有 <Callout title="行内">提示</Callout> 组件。',
  componentInList: '- 列表项\n\n  <Callout>\n    项内组件\n  </Callout>',
  unknownJsx: '<Unknown prop={1 + 1}>\n  白名单外组件\n</Unknown>',
  expression: '{/* MDX 注释 */}\n\n正文 {1 + 1}',
  esm: "import X from './x';\n\nexport const a = 1;",
  importWord: '\\import 不是语句的说明。',
  ordering: '## 段落与列表\n段落紧跟列表\n- 甲\n- 乙\n> 紧跟引用',
};

export const mdOnly: Record<string, string> = {
  htmlBlock: '<div align="center">\n  <img src="a.png">\n</div>\n\n正文 <kbd>Ctrl</kbd> 与 <!-- 注释 --> 结束。',
  comment: '<!-- 只在源码里 -->\n\n正文',
  autolinks: '<https://example.com> 与 <a@b.com>',
};

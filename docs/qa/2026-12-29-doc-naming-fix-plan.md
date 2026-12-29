# 新建文档命名体验修复方案

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 结论

截图不是部署失败。线上 r11 与当前源码一致，创建面板仍主动渲染“文档路径”“文档标题”“文档正文”三个输入区域。此前的 title-only 方案只写进规划文档，没有合并到 `components/editor.tsx`，因此正式站仍保留旧流程。

## 现有实现

- `components/editor.tsx:673-679` 的 `beginCreate` 同时初始化 `createPath`、`createTitle` 和正文 `# 标题`。
- `components/editor.tsx:748-779` 的 `createDocument` 强制要求 path 和 title，并把三者发送到 `/api/admin/doc`。
- `components/editor.tsx:845-900` 直接渲染路径、标题、描述和正文输入框。
- `app/api/admin/doc/route.ts:59-72` 仍要求兼容的 `path`，但 `title` 已可选。
- `lib/docs/service.ts:createDoc` 仍以 path 作为稳定文件标识，并从 title/frontmatter 生成数据库标题。现有 MCP/API 客户端依赖 `path`、`title`、`content`，不能通过 UI 改动破坏。

## 最小修复方案

### 默认创建流程

1. 首屏只显示“页面名称”、父页面和可选描述。
2. 根据页面名称实时生成 slug、`.mdx` 路径和 URL 预览。
3. 正文默认只保留空正文或提示语，不再自动插入 `# 页面名称`。frontmatter title 作为唯一页面标题来源。
4. 把 URL 段、文件格式和内部文件路径放入“高级设置”。高级设置展开后仍可手工覆盖自动路径。
5. 创建按钮继续调用现有 REST API，提交生成后的 `path`、`title`、`description` 和正文，因此不需要数据库迁移。

### 兼容旧接口

- `/api/admin/doc` 继续接受旧的 `path + title + content` 请求。
- 新增 title-only 的 UI 只在客户端生成 path，不改变服务端现有契约。
- MCP `create_doc` 和 API v1 继续支持显式 path，Agent 不受影响。
- 当 title 为空但正文含 frontmatter title 时，保持现有服务端行为，避免导入和自动化调用回归。

### 重命名边界

- 页面标题编辑只更新 frontmatter，不改路径。
- “重命名 URL”继续使用现有 `PATCH /api/admin/doc` 和 `syncTitle`。
- 同步重命名默认更新标题与路径，取消同步时只改路径。当前事务和权限实现可复用。

## 必须补的测试

- 创建面板只填写页面名称即可创建，生成唯一 `.mdx` 路径。
- 中文、空格、标点和重复标题的 slug 生成与冲突后缀。
- 父页面创建生成正确的相对路径和 `parentId`。
- 高级设置覆盖 URL 段和格式后，提交 path 正确。
- 新建正文不重复插入 `# 标题`，阅读页仍显示 frontmatter title。
- 旧 REST/MCP `path + title + content` 请求保持通过。
- 页面标题编辑不改变 URL，`syncTitle` 重命名继续通过并保持事务回滚。
- 浏览器回归检查创建后侧栏、编辑器标题、阅读页标题和 URL 预览一致。

## 相关规划

- `docs/planning/2026-12-29-ux-creation-flow.md`
- `docs/planning/2026-12-29-ux-ia-permissions.md`
- `docs/qa/2026-12-29-naming-sync-review.md`

## 当前状态

本报告只记录根因和最小实施方案，没有修改共享源码，也没有宣称 title-only 创建已上线。下一步应由 root 串行合并 UI/API 测试改动，完成本地构建和真实浏览器回归后再部署。

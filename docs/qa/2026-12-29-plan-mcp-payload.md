# MCP 写入项目规划页方案

## 已核实目标文档

- 空间：`engineering-wiki`
- 路径：`new-document.mdx`
- 页面标题：`nextStian项目规划`
- 当前版本：`4`
- 当前正文是占位内容，适合直接整体替换

## 推荐调用

使用 `mcp__nextstian__replace_doc`，不要通过浏览器表单填写。请求参数应为：

- `space: "engineering-wiki"`
- `path: "new-document.mdx"`
- `expectedVersion: 4`
- `summary: "更新项目规划、双向同步与用户体验路线"`
- `content` 使用 `docs/qa/2026-12-29-project-plan-content.md` 的正文，并补充双向同步章节

如果版本冲突，先重新调用 `read_doc`，再用返回的新版本重试。不要盲目覆盖新内容。

## 建议写入结构

1. 项目目标
2. 已完成能力
3. 当前版本重点
4. 文档需求与开发双向同步
5. 后续版本路线
6. 版本验收标准
7. 开源复用原则
8. 已知边界

双向同步章节应至少包含稳定 `requirementId`、需求状态、代码提交、测试、部署、负责人、验收标准和冲突处理规则。当前已确认的示例包括：

- `REQ-2026-12-KEY-EDIT`
- `REQ-2026-12-RENAME-SYNC`
- `REQ-2026-12-TITLE-ONLY-CREATE`

## 重要限制

- `replace_doc` 会生成新版本，必须带 `expectedVersion`。
- `space` 已指定时，`path` 只能写空间内相对路径，不要重复 `engineering-wiki/`。
- 当前 title-only 创建尚未上线，规划页需要标为 `planned`，不能写成已完成。
- 写入完成后用 `read_doc` 验证标题、版本和正文，再把 URL 回报给用户。

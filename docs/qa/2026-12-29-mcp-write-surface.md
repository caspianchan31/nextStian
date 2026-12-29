# NextStian 项目规划页的 MCP 写入方案

## 已确认的文档

- 空间：`engineering-wiki`
- 路径：`new-document.mdx`
- URL：`/docs/engineering-wiki/new-document`
- 标题：`nextStian项目规划`
- 当前版本：`4`
- 当前内容仍是新建占位文本

## 推荐调用

使用 `mcp__nextstian__replace_doc`，不要通过浏览器输入。调用参数如下：

```json
{
  "space": "engineering-wiki",
  "path": "new-document.mdx",
  "expectedVersion": 4,
  "summary": "更新 NextStian 项目规划与需求开发双向同步规则",
  "content": "<完整 Markdown/MDX 正文>"
}
```

`content` 可以包含 frontmatter。文档正文不要再额外放一个重复的 H1 标题，标题已经由 frontmatter `title` 保存。写入前读取版本，若返回 `version_conflict`，重新 `read_doc` 后用新版本重试。

## 双向同步字段建议

项目规划正文应明确记录 `requirementId`、需求状态、负责人、实现分支或提交、测试证据、部署状态和未完成项。需求文档变更后更新开发任务，开发验证或发现缺口后回写需求文档和验收状态。每次变更保留版本和摘要，避免通过前端表单覆盖最新正文。

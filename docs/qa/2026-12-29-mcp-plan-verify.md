# MCP 项目规划写入验证

- 检查时间：2026-12-29 02:22 UTC
- 目标：`engineering-wiki/new-document.mdx`
- 读取方式：`mcp__nextstian__read_doc`
- 当前版本：4
- 标题：`nextStian项目规划`
- 文档内容：仍为默认占位内容“新文档 / 开始撰写你的知识库内容”。
- Linear 调研：未发现
- 并发协作要求：未发现
- 结论：此前大段 `replace_doc` 未在目标文档生效，不能把项目规划视为已同步。

## 最小重试方案

1. 重新读取文档并保留返回的 `version`。
2. 用 `mcp__nextstian__replace_doc` 写入精简正文，`space=engineering-wiki`、`path=new-document.mdx`、`expectedVersion=4`。
3. 正文控制在较小体积，先写规划主干和 Linear 映射，避免工具响应过大被截断。
4. 写入后再次 `read_doc`，确认版本递增且正文包含 `Linear 能力演进调研`、`需求与开发双向同步`、`并行协作`。
5. 若出现版本冲突，重新读取后只重试一次。

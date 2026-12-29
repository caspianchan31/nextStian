# Key 权限二次编辑与页面重命名同步

记录时间：2026-12-29

## 已确认决定

- API Key 允许通过 `PUT /api/admin/keys` 原地编辑名称、scope、路径前缀、授权空间和 `writeMode`。Key ID、哈希和已配置的连接地址保持不变。
- 普通成员只能编辑自己的 Key。非 Owner 管理员编辑他人 Key 时，目标空间必须全部属于其可管理范围。目标 scope 仍受操作者角色、空间角色和页面 ACL 交集约束。
- `writeMode` 默认是 `direct`。`propose` 只覆盖文档编辑类 MCP 动作，结构操作、删除、恢复、REST 文档写入和附件上传继续返回 `403`。
- 页面重命名默认发送 `syncTitle=true`。路径移动与 frontmatter 标题更新在同一数据库事务中完成，并写入连续修订。取消同步时只修改路径，标题保持不变。
- 权限在每个 MCP、REST 和资源读取请求边界重新计算。Key 吊销、成员移除、角色降级和 `allow_mcp_write` 变更从下一次请求开始生效。

## 验证

- `npm run types:check` 通过。
- `npx vitest run tests/proposals.test.ts` 通过，覆盖原 Key 继续验证、普通成员越权编辑拒绝、撤销竞态保护、同步重命名、仅路径移动和提案模式结构操作拦截。
- 现有 `docs/qa/2026-12-29-key-edit-review.md` 与 `docs/qa/2026-12-29-naming-sync-review.md` 记录了审查边界和剩余后续项。

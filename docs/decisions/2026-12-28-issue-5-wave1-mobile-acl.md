> 历史参考，不是规则。记录于 2026-12-28，模型：未知。

# issue #5 波次 1 收口记录

## 并行拆分

- `codex/issue-5-mobile-responsive` 负责触屏页面操作和小屏编辑器布局，提交 `cfc0958`。
- `codex/issue-5-page-acl` 负责页面 ACL 基础切片，提交 `b5bc1ab`，随后补充已删除页面隔离修复 `bfa2168`。
- `server_mobile_audit` 只读检查 155 的测试和正式域名，确认 390×844 无横向溢出，并发现触屏 hover-only 操作入口问题。

## 已验证结果

- 服务器类型检查通过。
- `tests/page-permissions.test.ts`、`tests/editor-qualify.test.ts`、`tests/health-routes.test.ts`、`tests/proposals.test.ts` 共 31 项通过。
- 155 服务器 `npm run verify` 25/25 通过。
- 测试与正式数据库均已应用 0005 migration。`documents.access_mode` 存在，`document_permissions` 已创建。
- 390×844 浏览器回归通过，移动目录抽屉、收藏入口、登录门禁和无横向溢出均已确认。

## 取舍和限制

- 页面 ACL 使用现有 Space 角色和 API Key scope 做交集。propose-mode API Key 在拥有 write scope 时可以创建提案，但不能管理页面 ACL 或执行结构性动作。
- 本波次先提供服务层与管理 API，页面分享 UI、页面父子关系，以及搜索、`llms.txt`、导出、附件、提案审批和 MCP 的全链路 ACL 留到后续波次。
- 为兼容现有 MDX 存储，`path` 仍是当前 URL 和目录投影，稳定的父子页面 ID 尚未落地。

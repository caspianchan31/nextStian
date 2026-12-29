# GitHub issue #5 更新草稿（2026-12-29）

> 草稿，不直接发送。由主会话审阅后发布。

## 代码与部署

- 当前基线提交为 `8955a20`，包含 Key 权限二次编辑、页面改名同步事务和提案回归覆盖。此前的 `9cd5fa9` 已被后续补丁收口。
- r9 已部署测试和正式环境，健康检查、OAuth discovery、Protected Resource metadata 均正常，MCP 未带凭据返回 401。
- r9 已补齐 `/favicon.ico`，测试和正式请求均返回 200 `image/x-icon`。
- r10 已基于当前健康的 r9 运行镜像构建并切换到测试和正式 Compose。原历史基础镜像在磁盘清理时被回收，已改用 r9 作为构建基础，没有改动 PostgreSQL 数据卷。

## 100 路用户旅程

- 测试环境 `https://testnextstian.hedgly.si` 并发模拟 100 路 HTTP 用户旅程，覆盖文档阅读、MCP、Key、演练台、提案、空间设置、编辑页和 OAuth discovery。
- 100/100 返回 HTTP 200。
- P50 1.540514 秒，P95 2.395448 秒，最大 2.979870 秒。
- 原始记录 `/tmp/nextstian-100-http-users/results.tsv`，汇总文档 `docs/qa/2026-12-29-100-user-feedback.md`。
- 代表性真实浏览器回归未发现白屏或路由级 404。曾发现 favicon 404，已在 r9 修复。
- 登录态多角色旅程仍列为后续补测项。

## OAuth 与 Agent 接入

- OAuth 2.1 Authorization Code + PKCE 已上线，包含 discovery、动态注册、授权、token、refresh rotation 和 token family replay revoke。
- Agent 接入文档已补充通用 `.mcp.json`、Claude Code、Cursor、Codex 配置方式。
- 页面 ACL 继续绑定 OAuth 登录用户身份，同时受 scope、空间角色和路径前缀限制。
- 授权同意页增加同源校验和短时 HttpOnly consent cookie，阻止跨站伪造批准。

## API Key 权限二次编辑

- 新增 `PUT /api/admin/keys`，可原地更新名称、scope、路径范围、授权空间和写入模式。
- 原始 Key secret、`id`、哈希和 Agent 连接配置保持不变，保存后无需重新配置客户端。
- 页面 `/keys` 新增“编辑权限”入口，显示保存后原 Key 继续有效。
- `tests/proposals.test.ts` 目标定向测试 21 项通过，新增普通成员编辑他人 Key 的 `403` 门禁和撤销竞态保护。全量 Vitest 仍需在提交前重新串行收口。

## 页面命名和同步改名

- 页面重命名默认勾选“同步更新页面标题和文件名”，可取消后只修改路径。
- HTTP PATCH 支持 `syncTitle: true`，在同一事务中连续写入文档路径和 frontmatter 标题修订，同时保留旧参数兼容。
- 当前“创建页面只输入一次名称，自动生成路径和文件名”的完整创建流程仍在 v1.1 UX 计划中，尚未宣称全部完成。

## UI 原型

- 已用 Google Flow Nano Banana 3 生成桌面端原型，展示页面树、创建页名称与文件预览、权限编辑抽屉、最终权限交集和同步改名确认框。
- 原型用于评审信息层级，当前代码已先落地同步改名和 Key 二次编辑，创建流程简化仍按 UX 计划推进。

## 证据文件

- `docs/qa/2026-12-29-100-user-feedback.md`
- `docs/qa/2026-12-29-deploy-100-user-audit.md`
- `docs/qa/2026-12-29-key-edit-review.md`
- `docs/qa/2026-12-29-naming-sync-review.md`
- `docs/planning/2026-12-29-ux-creation-flow.md`

# r14 发布收口审查

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 审查范围

只读核对 r14 的 Git 同步、155 服务器部署、正式站浏览器回归，以及通过 NextStian MCP 提交的版本规划文档。未修改源码、部署配置或正式站数据。

## 证据

| 项目 | 结果 | 依据 |
| --- | --- | --- |
| 当前提交 | 通过 | `61aa07bcc51aad1e03c536a868fdb67a4d235d4e`，提交说明为 `docs: record r14 UI and hierarchy verification` |
| 远端同步 | 通过 | `git rev-list --left-right --count origin/main...HEAD` 返回 `0 0`，本地 HEAD 与 `origin/main` 一致 |
| 工作区 | 通过 | 没有已跟踪文件改动。仅有未跟踪的 `.worktrees/` 目录，未纳入发布提交 |
| r14 镜像 | 通过 | `nextstian:1.0.0-oauth-20261229-r14`，镜像摘要 `sha256:b88dc47a314903924e602a81df6f32866f5b6cfbcf3752469022dea40cb7c4ec` |
| 155 test/formal | 通过 | 两套 Compose 均切换到 r14，应用和 PostgreSQL healthy，两个 ready 端点均返回 200 |
| 新建页面回归 | 通过 | 正式站显示“页面名称”、自动路径预览、“父页面（可选）”层级选择器、折叠高级设置，正文不再默认插入重复一级标题 |
| 用户中心回归 | 通过 | 正式站主导航显示“用户中心”，`/account` 显示当前账号、邮箱、角色和登录设备列表 |
| MCP 规划提案 | 已提交，待审核 | `prop_d901dc5b4534`，路径 `support/planning/document-create-ux-v1.1.mdx`，状态 `pending` |

## 浏览器回归边界

本轮正式站浏览器回归采用只读检查，确认页面入口、层级选项、路径预览、用户中心和账号设备信息可见。没有点击创建文档或撤销设备，避免给正式空间写入测试数据或改变登录设备状态。

## MCP 规划文档状态

版本核对与规划文档已通过 MCP 提交，提案入口为 <https://nextstian.hedgly.si/proposals?space=support>。当前 Key 处于 Proposal 模式，因此这份文档是正式站待审核提案，尚未成为普通已发布文档。需要审核合并后，才能把它标记为正式站已发布规划。

## 结论

r14 已完成本地改动提交、远端同步、155 test/formal 部署和正式站只读浏览器回归。文档创建体验、页面层级入口和用户中心入口已在正式站可见。剩余的发布后动作是审核并合并 MCP 提案 `prop_d901dc5b4534`。 

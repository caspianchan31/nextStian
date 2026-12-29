> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 深度规划与 OAuth 发布任务板

| 编号 | 负责人 | 状态 | 输入 | 独立输出 / 验收 |
|---|---|---|---|---|
| T1 | `/root/ux_creation_flow` | succeeded | 当前文档创建和编辑流程 | `docs/planning/2026-12-29-ux-creation-flow.md`，给出命名/标题统一方案和验收标准 |
| T2 | `/root/ux_ia_permissions` | succeeded | 知识库层级、页面权限和 Notion 对齐需求 | `docs/planning/2026-12-29-ux-ia-permissions.md`，给出 IA、权限 UI 和分期路线 |
| T3 | `/root/roadmap_open_source` | succeeded | 1.0 后续目标、OAuth/MCP 和开源复用偏好 | `docs/planning/2026-12-29-roadmap-open-source.md`，给出可复用项目、优先级和风险 |
| T4 | root | succeeded | OAuth r2 镜像构建 | 155 测试环境重新部署，验证公开 discovery origin |
| T5 | root | succeeded | 测试/正式环境浏览器回归 | 真实浏览器检查登录回跳、授权页、MCP 401 metadata；并验证测试环境 Key 首次复制、刷新后复制和再次复制 |
| T6 | root | succeeded | 规划稿串行合并 | 已更新 `ROADMAP.md`、决策记录、部署记录和 issue #5，列明已确认/建议项 |

### 并发批次

- 第 1 批启动顺序为 T1、T2、T3，三个代理各写独立文件，没有并发修改共享源码。
- root 同时处理 T4。T5 依赖 T4，T6 依赖 T1/T2/T3 和 T5。
- 当前实际代理槽位为 4 个，root 常驻，未启动任务按 queued 记录，没有模拟结果。

### 2026-12-29 验收补充

- T5 已完成。OAuth 真实浏览器流程走通了登录回跳、授权同意页和本地 callback 返回，令牌交换通过。测试环境 API Key 新签发后首次复制成功，刷新页面后复制入口仍可用，再次复制成功。
- T6 已完成。Issue #5 部署评论已发布，构建器升级和部署回归已写入部署记录与会话蒸馏文档，文档更新已提交并推送。

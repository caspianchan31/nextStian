# 升级到 v1.5（从 v1.4.0）

v1.5 增加类型化客户端、webhook 信封版本 1、三个扩展接口和可选的 OpenTelemetry 导出。它没有数据库迁移，也没有删除或改名任何已有接口。

从更早的版本升级，还要先看中间版本的说明：[v1.3.0](../releases/2026-12-30-v1.3.0-release.md)（搜索索引会在后台重建）和 [v1.4.0](../releases/2026-12-30-v1.4.0-release.md)（迁移 `0014`，由 `npm run db:migrate` 执行）。

## 步骤

1. 按平时的方式备份数据库和附件。
2. 换上新版本并启动。从源码部署要先 `npm ci`，因为新增了运行时依赖（OpenTelemetry JS、`standardwebhooks`）。`npm run db:migrate` 照常执行，v1.5 没有新增 SQL。
3. 检查 `GET /api/health/ready` 和 `GET /api/v1/meta`。后者的 `capabilities` 应包含 `page_actions` 和 `webhook_envelope_v1`。
4. 如果有 webhook 接收端，按下面的“Webhook”一节检查。

回滚时换回上一版即可。v1.4.0 及更早版本能继续处理 v1.5 写入的重试队列行，但它们发出的请求没有 `id` 字段，按 `id` 去重的接收端要能处理缺失。

这些版本也不发送 `webhook-id`、`webhook-timestamp`、`webhook-signature` 请求头。已经改用 Standard Webhooks 库或 `verifyWebhook` 验签的接收端，在回滚后会拒收全部投递。回滚前要先让这些接收端换回 `X-NextStian-Signature-256` 验签，或同时支持两种。

## 各版本化表面的变化

| 表面 | 版本 | 变化 | 需要做什么 |
| --- | --- | --- | --- |
| REST `/api/v1` | `apiVersion: "1"` | 新增 `GET /pages/{id}/actions` 和 `POST /pages/{id}/actions/{actionId}`；`capabilities` 增加两项 | 按名称查找 `capabilities`，不要按下标或长度判断 |
| MCP | 20 个工具、Resources、Prompts | 名称和参数不变 | 无 |
| 搜索 `/api/search` | 版本化契约 | 接口不变；v1.3 加的过滤参数、分面和引用字段写入契约 | 无 |
| Webhook 信封 | `version: "1"` | 请求体增加 `version`、`id`、`occurredAt`；请求头增加 `X-NextStian-Event-Id`、`X-NextStian-Webhook-Version` | 见下节 |
| Webhook 签名 | `X-NextStian-Signature-256` 和 [Standard Webhooks](https://www.standardwebhooks.com/) | 原签名不变；增加 `webhook-id`、`webhook-timestamp`、`webhook-signature` 头 | 无。新接收端可直接用现成库验签 |
| 导入导出格式 | Markdown/MDX + `meta.json` | 不变 | 无 |
| 数据库迁移 | `0000`–`0014` | 不变 | 无 |
| 协作接口 `/api/collab/*` | 无版本 | 不在版本化契约内 | 不要在外部集成里依赖它 |
| 类型化客户端 | `packages/client` | 新增，不发布到 npm | 见 [sdk.md](sdk.md) |
| Prometheus 指标 | `/api/admin/metrics` | 增加搜索、MCP、webhook 直方图和丢弃 span 计数器 | 无 |
| 扩展接口 | `lib/extensions` | 新增，默认不装任何扩展 | 见 [extensions.md](extensions.md) |
| 遥测导出 | OTLP/HTTP JSON | 新增，默认关闭 | 见 [telemetry.md](telemetry.md) |

## Webhook

签名算法和原有字段都没有变，已有接收端不改也能继续验签。需要检查两处：

- `deliveryId` 和 `X-NextStian-Delivery` 每次重试都会变化（以前的版本也是如此）。用它们去重的接收端会把重试当成新事件，请改用 `id`。
- 对请求体做严格校验、拒绝未知字段的接收端，需要先放行 `version`、`id`、`occurredAt`。

升级前就在重试队列里的事件，重试时用队列行的 ID（`who_` 前缀）作为 `id`。

## 打开遥测导出（可选）

```env
NEXTSTIAN_OTEL_ENABLED=1
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
```

只设置 `OTEL_EXPORTER_OTLP_ENDPOINT` 不会发送任何数据。

## 支持的运行环境

| 组合 | CI 验证 |
| --- | --- |
| Node 22 + PGlite | 类型检查、单元测试、构建、HTTP/MCP 端到端、打包后的客户端对运行中服务的契约测试 |
| Node 22 + PostgreSQL 19 | 迁移、单元测试、构建、HTTP/MCP 端到端、客户端契约测试 |
| Docker Compose（PostgreSQL 19） | 启动整套服务后运行客户端契约测试 |

客户端包以 Node 22 为支持版本。其他 Node 版本、PostgreSQL 版本和浏览器没有在 CI 里验证。

重新生成客户端类型（`npm run sdk:generate`）需要 Node 22.19 或更高版本。运行服务端和使用客户端不受此限制。

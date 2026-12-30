# 链路追踪与指标外发

NextStian 可以把追踪（trace）和指标（metric）用 OTLP/HTTP JSON 发给 OpenTelemetry Collector 或兼容后端。默认不发送任何数据。进程内的 Prometheus 端点见 [运行指标](metrics.md)，两者互不依赖。

## 开启

下面两项同时满足才会外发：

```env
NEXTSTIAN_OTEL_ENABLED=1
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
```

只设置 `OTEL_EXPORTER_OTLP_ENDPOINT` 不会外发。有些托管平台会自动注入这个变量，所以另设了显式开关。`OTEL_EXPORTER_OTLP_ENDPOINT` 不是 `http` 或 `https` URL 时不创建 exporter，并打印一条告警。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 无 | Collector 基地址，程序在后面追加 `/v1/traces` 和 `/v1/metrics` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`、`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | 无 | 单个信号的完整 URL，覆盖基地址。开启条件仍要求设置 `OTEL_EXPORTER_OTLP_ENDPOINT` |
| `OTEL_EXPORTER_OTLP_HEADERS` | 无 | `key=value,key2=value2`，值按 URL 编码书写，用于鉴权 |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | 单次发送超时（毫秒） |
| `OTEL_EXPORTER_OTLP_COMPRESSION` | `none` | `none` 或 `gzip` |
| `OTEL_EXPORTER_OTLP_CERTIFICATE`、`..._CLIENT_CERTIFICATE`、`..._CLIENT_KEY` | 无 | 自签 CA 和 mTLS 的文件路径 |
| `OTEL_SERVICE_NAME` | `nextstian` | `service.name` |
| `OTEL_BSP_SCHEDULE_DELAY` | `5000` | span 发送间隔（毫秒） |
| `OTEL_BSP_MAX_QUEUE_SIZE`、`OTEL_BSP_MAX_EXPORT_BATCH_SIZE` | `2048`、`512` | span 缓冲区和单批上限 |
| `OTEL_TRACES_SAMPLER`、`OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | 采样器 |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | 指标发送间隔（毫秒） |

这些变量按 [OpenTelemetry 环境变量规范](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/)由官方库解释。`OTEL_RESOURCE_ATTRIBUTES` 不生效。只支持 OTLP/HTTP JSON，不支持 gRPC 和 protobuf，Collector 需要开启 `otlp` 接收器的 `http` 协议。

仓库里的 `docker-compose.yml` 会把上表的变量传进容器。证书和私钥变量是容器内的路径，文件要自己挂载进去。

## span

| span 名 | 类型 | 说明 | 属性 |
|---|---|---|---|
| `nextstian.http.request` | server | 每个 HTTP 请求，静态资源除外 | `http.request.method`、`nextstian.route_group`、`http.response.status_code` |
| `nextstian.db.query` | client | 请求及其派生任务里的单条语句。没有父 span 的语句（例如启动时的初始化）不记录 | `db.system.name`、`nextstian.db.driver` |
| `nextstian.search` | internal | `/api/search` 和 MCP `search_docs` | `nextstian.search.surface`、`nextstian.search.result_count` |
| `nextstian.mcp.call` | internal | MCP 的 `tools/call`、`resources/list`、`resources/read`、`prompts/get` | `mcp.method.name`、`gen_ai.tool.name`、`gen_ai.prompt.name` |
| `nextstian.webhook.delivery` | client | 单次 webhook 投递 | `nextstian.webhook.event`、`http.response.status_code` |

所有 span 都带 `nextstian.outcome`（`ok` 或 `error`），失败时另带 `error.type`。

入站请求带合法的 W3C `traceparent` 时，NextStian 沿用它的 trace ID 和父 span。默认采样器也沿用它的采样标志：标志为 `00` 的请求不导出任何 span。任何客户端都能发送这个请求头，不要把 trace 当作身份或审计依据。需要全部导出时设 `OTEL_TRACES_SAMPLER=always_on`，需要连 trace ID 一起忽略时在反向代理上删掉该请求头。出站请求（包括 webhook）不带 `traceparent`。

## 指标

导出的是 `/api/admin/metrics` 里同一套进程内直方图和计数器，固定为累计（cumulative）temporality，直方图单位为秒。内存、事件循环等 gauge 只在 Prometheus 端点提供。

| 指标 | 类型 | 标签 |
|---|---|---|
| `nextstian_http_request_duration_seconds` | histogram | `method`、`route`、`status` |
| `nextstian_db_query_duration_seconds` | histogram | `driver`、`outcome` |
| `nextstian_render_duration_seconds` | histogram | `format`、`outcome` |
| `nextstian_search_duration_seconds` | histogram | `surface`、`outcome` |
| `nextstian_mcp_call_duration_seconds` | histogram | `method`、`name`、`outcome` |
| `nextstian_webhook_delivery_duration_seconds` | histogram | `event`、`outcome` |
| `nextstian_http_requests_aborted_total` | counter | `method`、`route` |
| `nextstian_telemetry_spans_dropped_total` | counter | `reason`：`export_failed` |

指标在第一次有数据后才会出现。

## 不会发送什么

span 属性只接受固定的键，每个键只接受固定取值或整数，其余值在写入时丢弃。因此导出内容里没有请求路径、URL、查询词、请求头、SQL 及参数、各类 ID、空间名、页面标题和正文、错误消息、密钥。客户端传来的未知工具名和提示名记为 `_OTHER`。

资源属性只有 `service.name`、`service.version` 和启动时随机生成的 `service.instance.id`。

## 失败时的行为

- 导出在后台进行，单次超时默认 10 秒，不跟随重定向。
- 429、502、503、504 和连接类错误在超时时间内退避重试，最多 5 次。
- 重试后仍失败的那批 span 丢弃并计入 `nextstian_telemetry_spans_dropped_total`。指标是累计值，下次发送时会补上。
- 缓冲区默认最多 2048 个 span，超出的部分由 SDK 丢弃，不计数。
- 失败日志每分钟最多一条，只含信号类型和状态码或错误类别。
- 进程退出时不做最后一次发送，会丢失最近几秒的 span。

## 复用评估：采用 OpenTelemetry JS 2.x

span 生命周期、批量发送、采样、OTLP 编码、重试和环境变量解析都来自官方库（Apache-2.0）：`@opentelemetry/api`、`core`、`resources`、`sdk-trace-base`、`sdk-metrics`、`exporter-trace-otlp-http`、`exporter-metrics-otlp-http`。选 2.x 版本线（稳定包 2.12.2，exporter 0.223.3）是因为 3.x 要求 Node 22.15 或更高。

本项目自己保留的部分：

- 不注册全局 tracer provider、context manager 和 propagator。Next.js 16 内置了 OpenTelemetry 插桩，一旦注册全局 provider，这些内置 span 就会生效，其中请求 span 的 `http.target` 是带查询串的原始 URL，出站 `fetch` span 带完整的 `http.url`。本项目的 URL 里可能有页面标题、查询词和一次性令牌。父子关系因此由一个 `AsyncLocalStorage` 维护。
- 只在请求、数据库、搜索、MCP、webhook 这几个固定边界打点，不启用自动插桩。属性经过固定白名单。
- 指标仍在 `lib/metrics` 里统计一次，通过 SDK 的 `MetricProducer` 接口导出，避免同一事件记录两遍。

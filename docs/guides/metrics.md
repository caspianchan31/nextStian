# 运行指标

`GET /api/admin/metrics` 返回 Prometheus 文本格式（0.0.4）的请求、数据库、渲染和内存指标。

## 与 OpenTelemetry 的关系

NextStian 通常是单进程自托管应用。几组耗时直方图和内存读数用进程内计数加 Prometheus 文本格式就够了，抓取这个端点不需要额外的后端。

需要链路追踪或推送指标时，可以开启可选的 OTLP 外发。它默认关闭，使用官方 OpenTelemetry JS SDK，导出的直方图和计数器与本端点来自同一份进程内数据，见 [链路追踪与指标外发](telemetry.md)。

## 访问控制

默认只有已登录的 owner 或 admin 能读取。匿名用户、member、API Key 和 OAuth token 一律拒绝。浏览器登录后直接打开 `/api/admin/metrics` 即可查看。

给抓取器用时，设置至少 32 个字符的独立 token（`openssl rand -hex 32`）：

```env
NEXTSTIAN_METRICS_TOKEN=<随机值>
```

未设置或少于 32 个字符时，token 方式关闭。请求仍受 Host 白名单限制，抓取器用 `127.0.0.1` 以外的主机名时，把该主机名加入 `NEXTSTIAN_ALLOWED_HOSTS`。用 `docker-compose.yml` 部署时，在 `.env` 里设置 `NEXTSTIAN_METRICS_TOKEN` 即可传入容器。

应用本身分不出请求来自内网还是公网。对公网部署时，在反向代理上拦掉这个路径，让抓取器直连应用端口：

```nginx
location ^~ /api/admin/metrics { return 404; }
```

抓取配置：

```yaml
scrape_configs:
  - job_name: nextstian
    scrape_interval: 15s
    metrics_path: /api/admin/metrics
    authorization:
      credentials_file: /etc/prometheus/nextstian-metrics-token
    static_configs:
      - targets: ['127.0.0.1:3000']
```

## 指标清单

| 指标 | 类型 | 标签 |
|---|---|---|
| `nextstian_http_request_duration_seconds` | histogram | `method`、`route`、`status`（`2xx` 等） |
| `nextstian_http_requests_aborted_total` | counter | `method`、`route` |
| `nextstian_http_requests_in_flight` | gauge | |
| `nextstian_db_query_duration_seconds` | histogram | `driver`、`outcome` |
| `nextstian_db_pool_connections` | gauge（仅 PostgreSQL） | `state`：`total`、`idle`、`waiting` |
| `nextstian_render_duration_seconds` | histogram | `format`、`outcome` |
| `nextstian_renders_in_flight` | gauge | |
| `nextstian_search_duration_seconds` | histogram | `surface`：`http`、`mcp`；`outcome` |
| `nextstian_mcp_call_duration_seconds` | histogram | `method`、`name`（工具名、提示名、`resource` 或 `_OTHER`）、`outcome` |
| `nextstian_webhook_delivery_duration_seconds` | histogram | `event`、`outcome` |
| `nextstian_telemetry_spans_dropped_total` | counter | `reason`：`export_failed` |
| `nextstian_process_resident_memory_bytes`、`nextstian_process_max_resident_memory_bytes` | gauge | |
| `nextstian_nodejs_heap_used_bytes`、`_heap_total_bytes`、`_heap_size_limit_bytes` | gauge | |
| `nextstian_nodejs_external_memory_bytes`、`nextstian_nodejs_array_buffers_bytes` | gauge | |
| `nextstian_nodejs_eventloop_delay_seconds` | gauge（最近 60 秒窗口） | `stat`：`p50`、`p99`、`max` |
| `nextstian_process_start_time_seconds` | gauge | |

标签值全部来自固定集合。指标里没有请求路径、查询参数、请求头、SQL、SQL 参数、错误消息或文档内容。`route` 只取分组名，例如 `docs`、`api_mcp`、`oauth`、`api_admin`、`page_other`。

## 测量范围

- 请求耗时从 Node HTTP server 收到请求起，到响应关闭为止，包含客户端接收响应的时间。客户端提前断开的请求只计入 `aborted_total`。
- 数据库耗时是应用看到的单条语句耗时。PGlite 只有一个连接，耗时包含排队。PostgreSQL 的耗时不含等待连接池的时间，看 `state="waiting"`。`BEGIN`、`COMMIT` 在 PGlite 下不单独计数。
- 渲染耗时只覆盖 `renderMarkdown`：解析、OpenAPI 规范解析、KaTeX、代码高亮和生成 React 元素。之后的 React 服务端渲染（包括 `OpenAPIBlock` 组件再次解析规范）不在内，只体现在 `route="docs"` 的请求耗时里。

## 告警阈值建议

这些是起始值，没有经过生产流量校准。运行一两周后按实际基线调整。

| 信号 | 警告 | 严重 |
|---|---|---|
| 抓取失败 | | `up == 0` 持续 2 分钟 |
| 进程重启 | | 10 分钟内发生过 |
| 5xx 比例 | > 2% 持续 5 分钟 | > 10% 持续 5 分钟 |
| 请求 p95（不含 MCP 和静态资源） | > 1 秒持续 10 分钟 | > 3 秒持续 10 分钟 |
| 数据库 p95 | > 250 毫秒持续 10 分钟 | > 1 秒持续 5 分钟 |
| 连接池等待 | > 0 持续 5 分钟 | |
| 渲染 p95 | > 2 秒持续 10 分钟 | |
| 堆使用率 | > 60% 持续 5 分钟 | > 70% 持续 1 分钟 |
| event loop p99 | > 200 毫秒持续 5 分钟 | > 1 秒持续 3 分钟 |

堆使用率的阈值低于常见的 80% 到 90%，原因是 `heap_size_limit` 包含新生代预留。在 Node 26.15.1 上用 `--max-old-space-size=256` 启动时，它是 352 MiB，老生代在 256 MiB 处就会耗尽，对应比例约 73%。换 Node 版本或堆参数后要重新核对这个数。

大文档并发渲染可能在两次抓取之间就让进程退出，堆告警来不及触发。进程重启告警是这种情况的兜底，`max_resident_memory_bytes` 能保留存活期间的 RSS 峰值。容器有内存上限时，再对 RSS 超过上限 80% 告警。

启动阶段的数据库初始化会让 event loop 延迟在头一两分钟里偏高，所以严重级别要求持续 3 分钟。PGlite 在主线程执行查询，用 PGlite 时这项延迟会比 PostgreSQL 高。

```yaml
groups:
  - name: nextstian
    rules:
      - alert: NextStianDown
        expr: up{job="nextstian"} == 0
        for: 2m
        labels: { severity: critical }
      - alert: NextStianRestarted
        expr: changes(nextstian_process_start_time_seconds[10m]) > 0
        labels: { severity: critical }
      - alert: NextStianErrorRatio
        expr: |
          sum(rate(nextstian_http_request_duration_seconds_count{status="5xx"}[5m]))
            / sum(rate(nextstian_http_request_duration_seconds_count[5m])) > 0.02
        for: 5m
        labels: { severity: warning }
      - alert: NextStianErrorRatioCritical
        expr: |
          sum(rate(nextstian_http_request_duration_seconds_count{status="5xx"}[5m]))
            / sum(rate(nextstian_http_request_duration_seconds_count[5m])) > 0.1
        for: 5m
        labels: { severity: critical }
      - alert: NextStianSlowRequests
        expr: |
          histogram_quantile(0.95, sum by (le) (
            rate(nextstian_http_request_duration_seconds_bucket{route!~"api_mcp|static"}[5m]))) > 1
        for: 10m
        labels: { severity: warning }
      - alert: NextStianSlowRequestsCritical
        expr: |
          histogram_quantile(0.95, sum by (le) (
            rate(nextstian_http_request_duration_seconds_bucket{route!~"api_mcp|static"}[5m]))) > 3
        for: 10m
        labels: { severity: critical }
      - alert: NextStianSlowQueries
        expr: histogram_quantile(0.95, sum by (le) (rate(nextstian_db_query_duration_seconds_bucket[5m]))) > 0.25
        for: 10m
        labels: { severity: warning }
      - alert: NextStianSlowQueriesCritical
        expr: histogram_quantile(0.95, sum by (le) (rate(nextstian_db_query_duration_seconds_bucket[5m]))) > 1
        for: 5m
        labels: { severity: critical }
      - alert: NextStianPoolWaiting
        expr: nextstian_db_pool_connections{state="waiting"} > 0
        for: 5m
        labels: { severity: warning }
      - alert: NextStianSlowRender
        expr: histogram_quantile(0.95, sum by (le) (rate(nextstian_render_duration_seconds_bucket[5m]))) > 2
        for: 10m
        labels: { severity: warning }
      - alert: NextStianHeapHigh
        expr: nextstian_nodejs_heap_used_bytes / nextstian_nodejs_heap_size_limit_bytes > 0.6
        for: 5m
        labels: { severity: warning }
      - alert: NextStianHeapCritical
        expr: nextstian_nodejs_heap_used_bytes / nextstian_nodejs_heap_size_limit_bytes > 0.7
        for: 1m
        labels: { severity: critical }
      - alert: NextStianEventLoopLag
        expr: nextstian_nodejs_eventloop_delay_seconds{stat="p99"} > 0.2
        for: 5m
        labels: { severity: warning }
      - alert: NextStianEventLoopBlocked
        expr: nextstian_nodejs_eventloop_delay_seconds{stat="p99"} > 1
        for: 3m
        labels: { severity: critical }
```

## 局限

- 指标存在进程内存里，重启后归零。历史数据由 Prometheus 保存。
- 多实例部署要逐个抓取实例。经过负载均衡抓取会在实例之间跳变。
- 应用不发送告警，需要 Prometheus 加 Alertmanager 或同类系统。
- `scripts/` 下的命令行工具是独立进程，它们的查询不会出现在这里。

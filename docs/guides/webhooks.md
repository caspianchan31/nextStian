# Outbound Webhooks 签名验签与 SSRF 防护

## 支持的 7 类事件

空间 `owner` 与 `admin` 可在空间设置页（`/spaces/<slug>`）的 **Outbound Webhooks** 区块配置事件订阅、启停开关、密钥轮换、测试 Ping 与最近投递日志审计：

| 事件名称 | 分组 | 触发时机 |
| --- | --- | --- |
| `doc.created` | 文档事件 | 新文档创建并提交事务后 |
| `doc.updated` | 文档事件 | 文档编辑、章节 Patch、替换、Frontmatter 更新或移动后 |
| `doc.deleted` | 文档事件 | 文档被软删除后 |
| `doc.restored` | 文档事件 | 文档从历史修订或软删态恢复后 |
| `proposal.created` | 提案事件 | AI Agent 提交新 Proposal 后 |
| `proposal.approved` | 提案事件 | 人类编辑批准并合并 Proposal 后 |
| `proposal.rejected` | 提案事件 | 人类编辑驳回待审或过期 Proposal 后 |

此外，点击网页端 **测试 Ping** 或调用测试接口会发送事件类型为 `webhook.ping` 的连通性校验载荷。Webhook 投递采用非阻塞异步队列（单次超时 `10s（10000 ms）`），远端故障仅记录至 `webhook_deliveries` 表，**绝不影响文档或提案的正常写入事务**。

> **批量导入与 Outbound Webhook**
>
> ZIP 批量导入（`/api/admin/import` / CLI 导入）不会逐篇触发 Outbound Webhook，外部搜索或下游索引应在批量导入完成后执行一次全量同步。

限制：每个空间最多 20 个订阅，自定义密钥长度 16 到 200 个字符，投递日志每个空间保留最近 100 条。

## 投递流程与 SSRF 防御架构

```mermaid
flowchart TD
  Mut["文档 / Proposal 事务：业务写入 + webhook_outbox 入队"] --> Dispatch["提交后立即投递；内置 worker 补投与重试"]
  Dispatch --> URLCheck["URL 语法与协议校验（仅限公网 https://，禁凭据）"]
  URLCheck --> DNS["DNS 全记录解析（all: true）"]
  DNS --> CIDR{"任一解析 IP 命中黑名单？"}
  CIDR -->|是| Block["立即拦截并记录 SSRF 审计日志"]
  CIDR -->|否| Connect["固定解析 IP 建连 + redirect: manual 禁 30x + 10s 超时"]
  Connect --> Record["写入 webhook_deliveries（状态码、耗时、脱敏错误）"]
```

### 强制封禁的目标与 IP 网段

为防止内部网络探测与云主机元数据泄露，NextStian 在保存配置与每次实际投递前均执行两道 SSRF 校验：

- **协议与主机名**：默认仅允许公网 `https://`（拒绝内嵌 `user:pass@`、NUL 与控制字符），直接封禁 `localhost`、`*.localhost`、`*.local`、`*.internal` 与 `metadata.google.internal`。
- **IPv4 保留与私网黑名单**：`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`（CGNAT）、`127.0.0.0/8`、`169.254.0.0/16`（AWS/GCP/Azure 云元数据）、`172.16.0.0/12`、`192.0.0.0/24`、`192.0.2.0/24`、`192.88.99.0/24`、`192.168.0.0/16`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`224.0.0.0/4`、`240.0.0.0/4`。
- **IPv6 与映射地址黑名单**：`::`、`::1`、`fc00::/7`（ULA）、`fe80::/10`（Link-Local）、`fec0::/10`、`ff00::/8`、文档与特殊用途网段，内嵌私网 IPv4 的 NAT64 / 6to4 地址，以及全部 **IPv4-mapped IPv6** 地址（如 `::ffff:127.0.0.1`、`::ffff:169.254.169.254` 及其十六进制形式）。
- **端口**：1024 以下只允许 80 和 443。
- **调试开关**：`NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1` 只放宽 `https://` 要求，私网拦截仍然生效。仅用于非生产环境。
- **防 DNS Rebinding 与 30x 跳转绕过**：先调用 `dns.lookup(..., { all: true })` 确保所有 A / AAAA 记录均非私网，再向已验证的 IP 发起连接，并强制 `redirect: 'manual'` 禁止跟随任何 HTTP 30x 重定向。

## 事件信封（版本 1）

请求体是一个 JSON 对象。同一版本内只增加字段，删除或改变字段含义会提升 `version`。接收端应忽略不认识的字段。

```json
{
  "version": "1",
  "id": "msg_6b1f0c2a9d4e8f7a1b2c3d4e",
  "event": "doc.updated",
  "occurredAt": "2026-12-29T08:00:00.000Z",
  "space": { "id": "space_main", "slug": "main" },
  "actor": { "type": "user", "name": "Alex" },
  "data": { "path": "guides/quickstart.mdx", "title": "Quickstart", "version": 4 },
  "deliveryId": "0f9c0b9e-3f59-4a3b-9a55-2d3c3b1f6a10",
  "timestamp": 1798531200
}
```

| 字段 | 重试时是否变化 | 说明 |
| --- | --- | --- |
| `id` | 不变 | 一条事件发给一个订阅的消息 ID，用它做幂等去重 |
| `occurredAt` | 不变 | 事件发生时间 |
| `deliveryId` | 每次尝试都变 | 对应投递日志里的一次尝试 |
| `timestamp` | 每次尝试都变 | 本次尝试的 Unix 秒，参与签名 |

`data` 只含元数据，不含正文和密钥。

## 投递约定

- 返回任意 `2xx` 表示接收成功。其他状态码、超时（10 秒）和网络错误算失败，`3xx` 也算失败。
- 事件和触发它的写入在同一个数据库事务里写入 `webhook_outbox`，事务回滚时事件一起撤销。
- 首次投递在事务提交后立即发送。失败后按指数退避重试，间隔从 30 秒起，含首次最多尝试 5 次，之后进入死信状态。
- 服务内置 worker 每 5 秒处理一次到期的事件，进程重启后继续投递排队的事件，不需要配置 cron。`POST /api/admin/webhooks/outbox`（需要管理员会话）可以立即处理一批。
- 事件产生超过 24 小时仍未送达时直接结束：不再投递，也不发通知，记录的 `lastError` 为 `Expired: not delivered within 24 hours`。服务停机超过 24 小时，期间排队的事件按此处理。
- 同一条消息可能到达多次，接收端必须按 `id` 去重。去重记录建议保留至少 7 天。
- 不保证顺序。需要顺序时比较 `occurredAt` 和 `data.version`。
- 进程在投递途中退出时，该事件会在租约（20 秒）到期后重发。
- 批量导入不产生事件。测试 Ping 不经队列首发，失败后按同样规则重试。

## HMAC-SHA256 签名请求头与验签示例

每次推送都会携带以下标准请求头，签名原文为 `"<timestamp>.<rawBody>"`：

- `X-NextStian-Event`：事件类型（如 `doc.updated`、`webhook.ping`）
- `X-NextStian-Event-Id`：消息 ID，与请求体的 `id` 相同
- `X-NextStian-Webhook-Version`：信封版本，当前为 `1`
- `X-NextStian-Delivery`：本次尝试的 ID，重试时会变化，不能用来去重
- `X-NextStian-Timestamp`：Unix 秒级时间戳（建议校验时间窗口如 `<= 300s` 防重放）
- `X-NextStian-Signature-256`：格式 `sha256=<hex>`，使用你的 Webhook 密钥对 `${timestamp}.${rawBody}` 计算 HMAC-SHA256

签名只覆盖时间戳和请求体，请以验签通过的请求体为准读取 `event` 和 `id`，不要以请求头为准。

### 用现成库验签（Standard Webhooks）

每个请求同时带 [Standard Webhooks](https://www.standardwebhooks.com/) 头，任何语言的 Standard Webhooks 库都能直接验签：

- `webhook-id`：与请求体的 `id` 相同，重试时不变
- `webhook-timestamp`：本次尝试的 Unix 秒
- `webhook-signature`：`v1,<base64>`，覆盖 `${webhook-id}.${webhook-timestamp}.${rawBody}`

```ts
import { Webhook } from 'standardwebhooks';

const event = new Webhook(process.env.NEXTSTIAN_WEBHOOK_SECRET!).verify(rawBody, headers);
```

NextStian 生成的 `whsec_` 密钥可以原样传给库。如果创建订阅时填了自定义密钥，传 `whsec_` 加上该密钥的 base64；以 `whsec_` 开头但库解不开的自定义密钥也一样。库固定检查 5 分钟时间窗，去重仍要按 `webhook-id` 自己做。

仓库里的客户端包（`packages/client`，见 [sdk.md](sdk.md)）提供 `verifyWebhook`，在标准库验签之上加了按 `id` 去重。原有的 `X-NextStian-*` 签名继续有效，下面是不依赖任何库的实现。

### Node.js (TypeScript)

```ts
import crypto from 'node:crypto';

export function verifyNextStianSignature(params: {
  secret: string;
  rawBody: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  maxAgeSeconds?: number;
}): boolean {
  const { secret, rawBody, timestampHeader, signatureHeader, maxAgeSeconds = 300 } = params;
  if (!timestampHeader || !signatureHeader?.startsWith('sha256=')) {
    return false;
  }

  const ts = Number(timestampHeader);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxAgeSeconds) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestampHeader}.${rawBody}`, 'utf8')
    .digest('hex');

  const actual = signatureHeader.slice('sha256='.length);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(actual, 'hex');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}
```

### Python (FastAPI / Flask)

```python
import hashlib
import hmac
import time

def verify_nextstian_signature(
    secret: str,
    raw_body: bytes,
    timestamp_header: str | None,
    signature_header: str | None,
    max_age_seconds: int = 300,
) -> bool:
    if not timestamp_header or not signature_header or not signature_header.startswith("sha256="):
        return False

    try:
        ts = int(timestamp_header)
    except ValueError:
        return False

    if abs(int(time.time()) - ts) > max_age_seconds:
        return False

    signed_payload = f"{timestamp_header}.".encode("utf-8") + raw_body
    expected = hmac.new(secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()
    actual = signature_header.removeprefix("sha256=")
    return hmac.compare_digest(expected, actual)
```

## Webhooks 管理接口参考（OpenAPI）

```yaml
openapi: 3.1.0
info:
  title: NextStian Space Webhooks API
  version: 0.5.0
paths:
  /api/admin/spaces/{slug}/webhooks:
    get:
      summary: 获取空间 Webhook 订阅列表与最近投递记录
      parameters:
        - name: slug
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: 返回脱敏后的订阅列表（secretPreview）与投递日志
          content:
            application/json:
              example:
                webhooks:
                  - id: wh_a1b2c3d4e5f6
                    name: CI Sync
                    url: https://hooks.example.com/nextstian
                    secretPreview: "whsec_a1b2••••"
                    events: [doc.updated, proposal.approved]
                    enabled: true
                recentDeliveries: []
    post:
      summary: 创建新的空间 Outbound Webhook
      parameters:
        - name: slug
          in: path
          required: true
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [name, url, events]
              properties:
                name:
                  type: string
                url:
                  type: string
                events:
                  type: array
                  items:
                    type: string
                secret:
                  type: string
                enabled:
                  type: boolean
      responses:
        '201':
          description: 创建成功（自动生成密钥时一次性返回 signingSecret）
  /api/admin/spaces/{slug}/webhooks/{id}/test:
    post:
      summary: 向指定 Webhook 发送一次性 webhook.ping 测试 Ping
      parameters:
        - name: slug
          in: path
          required: true
          schema:
            type: string
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        '200':
          description: 返回本次测试投递的完整状态码、耗时与错误原因（如有）
```

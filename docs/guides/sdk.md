# TypeScript 客户端

`packages/client`（`@nextstian/client`）覆盖 REST v1、MCP 工具和 webhook 验签。类型由 `contracts/v1` 生成。运行时只依赖 [`standardwebhooks`](https://github.com/standard-webhooks/standard-webhooks)（MIT，用于验签），需要 Node 22 或更高版本。

## 安装

这个包没有发布到 npm。在仓库里构建并打包，再从你的项目安装 tgz。安装时 npm 会从源里拉取 `standardwebhooks`：

```bash
npm ci
npm run sdk:build
cd packages/client
npm pack
cd /path/to/your-project
npm install /path/to/nextStian/packages/client/nextstian-client-1.0.0.tgz
```

## REST

```ts
import { createRestClient, NextStianApiError } from '@nextstian/client';

const rest = createRestClient({
  baseUrl: 'https://docs.example.com',
  token: process.env.NEXTSTIAN_TOKEN,
});

const { pages } = await rest.listPages({ space: 'main' });
const first = pages[0];
if (first) {
  const { page } = await rest.getPage(first.docId, { space: 'main' });
  try {
    const result = await rest.updatePage(page.docId, {
      space: 'main',
      content: `${page.content}\n补充一行。\n`,
      expectedVersion: page.version,
    });
    if ('proposed' in result) console.log('等待审批', result.proposalId);
  } catch (error) {
    if (error instanceof NextStianApiError && error.code === 'version_conflict') {
      console.log(error.body?.currentVersion);
    } else {
      throw error;
    }
  }
}
```

| 方法 | 请求 |
|---|---|
| `getMeta` | `GET /api/v1/meta` |
| `listPages`、`createPage` | `GET`、`POST /api/v1/pages` |
| `getPage`、`updatePage`、`deletePage` | `GET`、`PUT`、`DELETE /api/v1/pages/{id}` |
| `listPageActions`、`runPageAction` | `/api/v1/pages/{id}/actions` |
| `search`、`searchPaged` | `GET /api/search` |

路径里的 `{id}` 是页面的 `docId`。

版本化契约覆盖 `/api/v1/*`、`/api/search`、MCP 工具和 webhook 信封。评论、评审和通知使用的 `/api/collab/*` 是网页界面的内部接口，不在契约里，客户端没有对应方法，可能在任意版本改动。

- 失败时抛出 `NextStianApiError`，带 `status`、`code` 和 `body`。
- 客户端不跟随重定向，避免把 token 或正文带到别的主机。`baseUrl` 要写实例的最终地址。
- propose 模式的 API Key 写入时不会改动文档，返回值带 `proposed: true` 和 `proposalId`。
- 不传 `token` 时只能读公开内容。

## MCP

客户端不带 MCP 传输层。用 `@modelcontextprotocol/client` 连上 `/api/mcp`，再把连接好的实例交给 `createMcpTools`：

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpTools } from '@nextstian/client';

const client = new Client({ name: 'my-integration', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL('https://docs.example.com/api/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.NEXTSTIAN_TOKEN}` } },
  }),
);

const tools = createMcpTools(client);
const doc = await tools.call('read_doc', { path: 'guides/quickstart.mdx' });
```

工具名、参数和返回值都有类型。`list_pages` 和 `get_page` 返回纯文本，其他工具返回解析后的 JSON。工具报错时抛出 `NextStianToolError`，带 `tool`、`code` 和 `details`。

## Webhook 验签

把收到的原始请求体交给 `verifyWebhook`，不要先解析再序列化：

```ts
import { NextStianWebhookError, verifyWebhook } from '@nextstian/client';

export async function POST(request: Request) {
  let delivery;
  try {
    delivery = await verifyWebhook({
      secret: process.env.NEXTSTIAN_WEBHOOK_SECRET!,
      headers: request.headers,
      rawBody: await request.text(),
    });
  } catch (error) {
    if (error instanceof NextStianWebhookError) return new Response(error.code, { status: 400 });
    throw error;
  }
  if (delivery.status === 'processed') return new Response(null, { status: 204 });
  if (delivery.status === 'in_progress') return new Response(null, { status: 409 });
  try {
    await handle(delivery.envelope);
    await delivery.complete();
  } catch {
    await delivery.release();
    return new Response(null, { status: 500 });
  }
  return new Response(null, { status: 204 });
}
```

它用 `standardwebhooks` 检查 `webhook-id`、`webhook-timestamp`、`webhook-signature` 三个请求头，时间戳与当前时间最多相差 300 秒（库里固定）。之后检查信封版本，最后按消息 `id` 认领，`status` 有三种：

| `status` | 含义 | 接收端应该做什么 |
|---|---|---|
| `new` | 这次请求认领了消息 | 处理；成功后调用 `complete()` 返回 2xx，失败时调用 `release()` 返回非 2xx |
| `in_progress` | 另一个请求正在处理 | 返回非 2xx（例如 409）。那次处理仍可能失败，返回 2xx 会让服务端停止重试 |
| `processed` | 已经处理完 | 返回 2xx，什么都不做 |

处理完的 `id` 默认记录 7 天（`replayTtlSeconds` 可改）。没有 `complete()` 也没有 `release()` 的认领（例如进程崩溃）5 分钟后失效（`processingLeaseSeconds` 可改），之后的重试可以重新处理。处理时间可能超过租期时要调大它。

服务端每次投递最多等 10 秒，超时按失败重试。耗时长的处理应当先把事件写进自己的队列，调用 `complete()` 并返回 2xx，再异步处理。

默认的记录放在进程内存里，重启后清空。多进程或多实例接收时传入自己的 `store`，实现 `claim`、`complete`、`release`。`claim` 必须是原子操作，例如数据库唯一键插入或 Redis `SET NX`。

事件名以返回的 `envelope.event` 为准，`X-NextStian-Event` 请求头不在签名范围内。请求头和投递规则见 [Webhook 文档](../../content/docs/architecture/webhooks.mdx)。

### 不装客户端，直接用现成库

NextStian 按 [Standard Webhooks](https://www.standardwebhooks.com/) 规范签名，接收端可以只装 `standardwebhooks`（其他语言有各自的实现）：

```ts
import { Webhook, WebhookVerificationError } from 'standardwebhooks';

const secret = process.env.NEXTSTIAN_WEBHOOK_SECRET!;
// NextStian 生成的 whsec_ 密钥原样使用；自定义密钥包装成 whsec_ 加它的 base64。
const webhook = new Webhook(
  secret.startsWith('whsec_') ? secret : `whsec_${Buffer.from(secret).toString('base64')}`,
);

export async function POST(request: Request) {
  const rawBody = await request.text();
  try {
    const event = webhook.verify(rawBody, Object.fromEntries(request.headers));
    console.log(request.headers.get('webhook-id'), event);
  } catch (error) {
    if (error instanceof WebhookVerificationError) return new Response(null, { status: 400 });
    throw error;
  }
  return new Response(null, { status: 204 });
}
```

如果自定义密钥本身以 `whsec_` 开头但后面不是合法的 base64，也要按自定义密钥包装。直接用库时，按 `webhook-id` 去重要自己做。原有的 `X-NextStian-Signature-256` 签名继续发送。

## 版本与兼容

`contracts/v1` 是契约的来源。同一版本内只增加可选字段，客户端应忽略不认识的字段。删除字段或改变含义需要新的路径版本。

## 维护者：生成与检查

| 命令 | 作用 |
|---|---|
| `npm run sdk:generate` | 用 `json-schema-to-typescript` 按 `contracts/v1` 和 MCP 工具定义重新生成类型 |
| `npm run sdk:check` | 生成物过期时失败 |
| `npm run sdk:build` | 编译客户端到 `packages/client/dist` |
| `npm run sdk:contract` | 启动构建好的服务，用打包后的客户端跑一遍契约场景 |

重新生成类型需要 Node >= 22.19（`json-schema-to-typescript` 的要求），使用客户端不受影响。

改了 REST 响应、MCP 工具定义或 webhook 信封后，先改 `contracts/v1`，再运行 `sdk:generate`。`sdk:contract` 需要先 `npm run build`，设置 `NEXTSTIAN_BASE_URL` 和 `NEXTSTIAN_SETUP_TOKEN` 时改为测试一个还没有任何用户的现有实例。

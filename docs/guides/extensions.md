# 扩展接口

NextStian 提供三个扩展点：搜索提供方、Webhook 接收端和页面动作。默认一个都没有安装，此时行为与没有扩展接口时一致。

## 边界

扩展是随应用一起编译的可信代码。接口限制的是两件事：扩展能拿到哪些数据，核心如何使用扩展返回的结果。扩展和服务端在同一个进程里运行，这**不是沙箱**。扩展代码可以自行 `import` 数据库、读取环境变量和访问网络，安装前请像审查核心代码一样审查它。

- 接口参数里没有 `principal`、数据库连接和授权服务。扩展不能替换或改写权限判断。
- 不从环境变量、配置文件或上传内容加载代码，也没有插件目录。
- 超时后核心停止等待并触发 `signal`。长时间的同步计算无法打断。

## 安装

编辑 `lib/extensions/installed.ts`，然后重新构建（Docker 部署需要重新构建镜像）：

```ts
import { mySink } from './my-sink';
import type { Extensions } from './types';

export const installed: Extensions = {
  webhookSinks: [mySink],
  pageActions: [],
};
```

类型定义在 `lib/extensions/types.ts`。

## 搜索提供方

```ts
export const provider: SearchProvider = {
  id: 'my-search',
  async search({ query, limit, pages, signal }) {
    const response = await fetch('https://search.internal/query', {
      method: 'POST',
      body: JSON.stringify({ query, limit, ids: pages.map((page) => page.pageId) }),
      signal,
    });
    return response.ok ? ((await response.json()) as { pageId: string }[]) : null;
  },
};
```

把它赋给 `installed.searchProvider`。网页搜索、`/api/search` 和 MCP `search_docs` 都会使用它。

- `pages` 只包含当前身份可读、且符合空间、路径前缀和搜索过滤条件（上级页面、作者、更新时间、内容类型）的页面。返回列表之外的 ID 会被丢弃，重复项会去掉，数量不超过 `limit`。
- 请求分面时 `limit` 至少为 2000，分面按提供方返回的页面计数。
- 结果里的标题和面包屑由核心生成。提供方只决定排序，以及可选的标题锚点 `anchor`；不接受它给出的摘要文字。
- 提供方返回 `null`、返回值不是数组、抛错或超过 3 秒时，这次查询改用内置搜索。
- 带 `tag` 过滤的查询和空查询不会调用提供方。
- `NEXTSTIAN_SEARCH_ENGINE=memory` 只关闭数据库索引，不影响已安装的提供方。

提供方需要自己维护索引。可以用下面的接收端监听文档事件，但事件里没有正文，要用一个只读 API Key 通过 REST 或 MCP 回读。批量导入不发事件，导入后需要全量同步。

## Webhook 接收端

```ts
export const mySink: WebhookSink = {
  id: 'my-sink',
  async receive(event, { signal }) {
    await fetch('https://queue.internal/events', { method: 'POST', body: JSON.stringify(event), signal });
  },
};
```

- 接收端收到**所有空间**（包括私有空间）的全部文档与提案事件，不受空间页面上 Webhook 订阅的影响。转发到外部前请自行按 `event.space` 过滤。
- `event` 是 Webhook 信封里与单次投递无关的部分，字段见 [Outbound Webhooks](../../content/docs/architecture/webhooks.mdx)。`data` 经过与 Webhook 相同的清理，不含正文和密钥。每个接收端拿到独立副本。
- 进程内尽力投递：单次超时 5 秒，失败只记日志，不重试，不进入 outbox。进程退出时未完成的事件会丢失。需要可靠投递时请用 HTTP Webhook。
- 测试 Ping 和 outbox 重试不会发给接收端。

## 页面动作

```ts
export const exportAction: PageAction = {
  id: 'export-to-wiki',
  label: '导出到 Wiki',
  requires: 'write',
  async run({ page, actor, signal }) {
    const url = await publish(page.title, page.content, actor.name, signal);
    return { message: '已导出', url };
  },
};
```

`id` 会出现在 URL 里，请只用小写字母、数字、`-` 和 `_`。

| 接口 | 说明 |
|---|---|
| `GET /api/v1/pages/{id}/actions?space=` | 返回 `{ apiVersion, actions: [{ id, label, requires }] }`，只列当前身份可以执行的动作。匿名访问得到空列表 |
| `POST /api/v1/pages/{id}/actions/{actionId}` | 请求体 `{ "space": "main" }`（`Content-Type: application/json`），返回 `{ apiVersion, actionId, result }` |

权限由核心判定：

- 页面不存在、不可见或超出 API Key 路径前缀时返回 `404`。
- 执行动作必须登录或携带有效的 API Key，否则返回 `401`。
- `read` 动作要求能读该页。
- `write` 动作还要求能编辑该页，判定与 REST 写接口相同；空间关闭 Key 写入时 API Key 被拒绝，propose 模式的 Key 一律被拒绝。不满足时返回 `403`。

`write` 只控制谁能触发动作。接口没有给扩展提供修改页面的方法。

返回值里的 `message` 截断到 500 个字符，`url` 只保留不带账号密码的 `http`/`https` 地址。动作抛错或超过 10 秒时返回 `500`，响应和日志都不包含错误消息（它可能带有正文），只记录错误类型。需要排查时请在扩展内部记录。

编辑器界面目前不显示页面动作，只能通过 REST 调用。

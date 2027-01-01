# 实时协作：部署、压测和关闭

块编辑器可以多人同时编辑同一页（Yjs + Hocuspocus，跑在应用进程里）。默认关闭。设计和各 PR 的结果见 [实时协作方案](../planning/2027-01-01-realtime-collab-plan.md)。

## 打开和关闭

开关只有一个环境变量，改完要重启：

```env
NEXTSTIAN_REALTIME=1   # 打开；留空或删掉就是关闭
```

- 只有恰好等于 `1` 才算打开。
- 打开时要用协同启动入口：Docker 镜像按开关自己选（`1` 时跑 `node server.mjs`，否则照旧 `next start`）；不用 Docker 时用 `npm run start:realtime`，开发用 `npm run dev:realtime`。
- 开着开关却用 `next start` 启动，协同不会启动，健康检查显示 `realtime: "unavailable"`，编辑器自动退回单人模式。
- 关闭：删掉变量或留空，重启。浏览器里没刷新的块编辑页会一直显示“连接中断”并重连，期间打的字只在本地，不会自动存。关之前提醒大家先停手，重启后刷新页面。
- 关闭或重启时，进程收到 SIGTERM 会先让每个房间保存一次，最多等 8 秒。`docker stop` 默认给 10 秒，够用；自己写的进程管理要给到 10 秒以上。

### docker-compose.yml 和 .env

`docker-compose.yml` 已经把 `NEXTSTIAN_REALTIME` 传进容器，在 `.env` 里写上就行：

```env
NEXTSTIAN_REALTIME=1
```

协同没有自己的其他变量。下面几项本来就要配，协同的 WebSocket 握手也靠它们校验 Host 和 Origin，配错了连接会被 403 拒绝、编辑器退回单人模式：

| 变量 | 要求 |
| --- | --- |
| `BETTER_AUTH_URL` | 浏览器实际访问的 HTTPS 地址 |
| `NEXTSTIAN_ALLOWED_HOSTS` | 包含这个地址的主机名 |
| `NEXTSTIAN_TRUST_PROXY`、`NEXTSTIAN_TRUST_PROXY_HEADER` | 和反向代理一致，同 HTTP 部署 |

改完 `docker compose up -d` 让容器按新变量重建。

## 反向代理

协同只走一个同源路径 `/api/realtime`，用 WebSocket。反向代理要放行这条路径的升级请求，并把 Host、`X-Forwarded-Proto` 原样转给应用（和普通请求一样）。Caddy 的 `reverse_proxy` 默认就支持 WebSocket，不用改。Nginx 的最小配置：

```nginx
# http 块里，和 server 块同级
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  # ……原有的 listen、server_name、证书和 location / 不变……

  location = /api/realtime {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
    proxy_buffering off;
  }
}
```

超时：服务端每 20 秒发一次 WebSocket ping，60 秒没有任何往来就断开。代理的空闲超时要长于 20 秒，建议 120 秒（Nginx 默认 60 秒也能用，但没有余量）。CDN 或负载均衡的 WebSocket 空闲超时同理。断开后浏览器会自动重连，没存上的字不丢。

验证代理：登录后在浏览器开发者工具的网络面板里看 `/api/realtime`，状态应为 `101`。没登录直接请求应是 `401`，从别的站点发起应是 `403`。

## 健康检查

`GET /api/health/ready` 在开关打开时多一个字段：

| `realtime` | 意思 |
| --- | --- |
| 没有这个字段 | 开关关着 |
| `"ok"` | 协同已启动，能接受连接 |
| `"unavailable"` | 开关开着但协同没起来（比如用了 `next start`）；单人编辑照常 |

这个字段不影响就绪状态码，Docker 的健康检查只看状态码，所以协同起没起来要单独看这个字段。

## 资源上限

上限在 `lib/realtime/config.ts`，目前没有环境变量可改：

| 项 | 值 | 超出时 |
| --- | --- | --- |
| 单条消息 | 1 MiB | 断开这个连接 |
| 单页连接数 | 32 | 拒绝新连接，编辑器退回单人模式 |
| 单用户连接数 | 16 | 同上 |
| 同时打开的页面 | 200 | 不再发新房间名，编辑器用单人模式 |
| 房间累计更新 | 8 MiB | 先保存，再从保存的版本重建 |
| 未进房间的连接 | 10 秒 | 断开 |
| 空闲连接 | 60 秒 | 断开，浏览器自动重连 |
| 空房间保留 | 30 秒 | 之后从内存卸载 |

页面大小沿用块编辑器的上限。

内存：下面本机压测里，192 个连接、8 个页面、每秒约 190 次输入时，进程常驻内存比空闲时多约 180 MiB（峰值 609 MiB，空闲 427 MiB）。容器原来的内存上限如果留的余量不到 512 MiB，打开协同前先调大。实际团队规模远小于这个压力时，增加的主要是每个打开的页面一份文档和每个连接的收发缓冲，几十 MiB 量级。

## 压测

`scripts/realtime-load.ts` 对一个开着协同的站点压测。它用一个 owner 或 admin 账号登录，建临时页面和临时编辑账号（走邀请，给 main 空间编辑权），每个账号对每个页面开几个连接，一起打字，记录：

- 连接耗时：从请求房间名到同步完成。
- 输入延迟：一个连接打的字多久出现在同一页面的其他连接里。
- 保存：停手后多久所有输入都出现在保存的页面里，有没有丢。
- 页面渲染：压测期间反复请求临时页面的阅读页（服务端渲染），和压测前对比完整响应时间。
- 内存：读 `/api/admin/metrics` 的常驻内存和 V8 堆（要 owner 或 admin）。

跑完删掉临时页面（进空间的已删除列表）和临时账号。中途 Ctrl+C 也会清理；进程被强杀的话，按输出里的运行编号再清一次。

```bash
export NEXTSTIAN_LOAD_PASSWORD='登录密码'   # 只走环境变量，不放命令行
npm run realtime:load -- --url https://docs.example.com --email admin@example.com --out load.json

# 更大压力：8 个页面、12 个临时账号、每人每页 2 个连接，共 192 个连接
npm run realtime:load -- --url https://docs.example.com --email admin@example.com --pages 8 --users 12 --tabs 2

# 被强杀后补清理（--pages 和当时一样）
npm run realtime:load -- --url https://docs.example.com --email admin@example.com --cleanup rtload-xxxx-xxxx --pages 8
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--pages` | 5 | 临时页面数 |
| `--users` | 4 | 临时编辑账号数。邀请接受有每分钟 10 次的限速，脚本会自动等 |
| `--tabs` | 2 | 每个账号对每个页面开几个连接。`pages × tabs` 不超过 16，`users × tabs` 不超过 32 |
| `--duration` | 60 | 打字多少秒 |
| `--interval` | 1000 | 每个连接两次输入之间的平均毫秒数 |
| `--space` | main | 临时页面所在空间。邀请只给 main 的权限，换空间要手动加成员 |
| `--out` | 无 | 报告另存为 JSON |
| `--keep` | 关 | 不清理，留着看；之后用 `--cleanup` 删 |

建账号和删账号都会写审计日志；临时页面保存会触发 `doc.updated` webhook，测试站上有 webhook 订阅的话会收到这些事件。退出码：0 正常，2 有连接失败、输入没送达或保存后丢字，1 脚本出错。

### 本机结果（2027-01-01）

环境：Windows 开发机，Node 26，PGlite，生产构建，`node server.mjs`。压测脚本和服务在同一台机器上，脚本自己要处理所有连接的同步，延迟数字偏高。

| | 40 连接 | 192 连接 |
| --- | --- | --- |
| 设置 | 5 页 × 4 账号 × 2，60 秒 | 8 页 × 12 账号 × 2，60 秒 |
| 输入 | 2410 次，16870 次送达 | 11432 次，262936 次送达 |
| 连接失败、没送达、保存后丢字 | 0、0、0 | 0、0、0 |
| 连接耗时 p50 / p95 | 140 / 181 ms | 181 / 283 ms |
| 输入延迟 p50 / p95 / p99 / 最大 | 2 / 28 / 111 / 305 ms | 7 / 315 / 922 / 1484 ms |
| 停手到全部保存 | 3.1 秒 | 3.1 秒 |
| 阅读页渲染 p50 / p95，压测前 | 45 / 49 ms | 69 / 109 ms |
| 阅读页渲染 p50 / p95，压测中 | 58 / 95 ms | 126 / 485 ms |
| 常驻内存：空闲 → 连上 → 峰值 | 407 → 428 → 453 MiB | 427 → 477 → 609 MiB |
| V8 堆峰值 | 115 MiB | 255 MiB |

40 个连接时对页面渲染影响很小。192 个连接、每秒约 190 次输入时，阅读页 p95 从 109 ms 涨到 485 ms，这是协同和页面渲染抢同一个进程的代价（方案里选 A 时已知）。团队规模的真实负载远低于这个压力。

### 公网站点结果（2027-01-01）

从外网对一个反向代理后的 PostgreSQL 站点跑 40 连接、60 秒：2394 次输入全部送达并保存，连接耗时 p95 3.8 秒，输入延迟 p50 230 ms、p95 523 ms、p99 782 ms，停手到全部保存 5.4 秒，阅读页渲染 p95 976 → 986 ms，常驻内存 203 → 峰值 232 MiB。延迟里包含公网往返。

## 关闭演练

`scripts/realtime-drill.ts` 对真实站点做关闭演练，分两步，中间由人（或 CI）重启站点：

```bash
export NEXTSTIAN_LOAD_PASSWORD='登录密码'
# 1. 开关开着：建一个临时页面，进房间持续打字，不要停它
npm run realtime:drill -- --phase on --url https://docs.example.com --email admin@example.com --state drill.json
# 2. 它打字期间，去掉 NEXTSTIAN_REALTIME 并重启站点（10 秒内完成，这样房间来不及定时保存，靠关机前的保存）。
#    第 1 步发现连接断开后，把服务器确认收到的输入记进 drill.json 并退出。
# 3. 开关关着：逐项检查，然后删掉临时页面和临时 API Key
npm run realtime:drill -- --phase off --url https://docs.example.com --email admin@example.com --state drill.json
```

第 3 步检查：就绪检查没有 `realtime` 字段；编辑器拿不到房间名；服务器确认过的输入一个不少地在保存的页面里；单人自动保存（带 `expectedVersion`）成功，旧版本号报 409；用只限这一页的临时 API Key 通过 MCP `read_doc` 读到单人保存的内容，`replace_doc` 写入成功。全部通过退出码为 0。

CI 的 Docker 任务用同一个脚本对镜像跑一遍：开关开的容器里打字，`docker stop`（SIGTERM），换成开关关的容器接同一个 PostgreSQL 19，再跑第 3 步。同一个任务也用压测脚本跑 15 秒的小压测。

另有进程内的测试 `tests/realtime-switch-off.test.ts`：两个人编辑，走 SIGTERM 的保存路径停掉，去掉开关再启动，检查修订链和参与者、协同钩子和健康检查字段都没了、单人编辑和 MCP 正常，以及没刷新的旧标签页重连被拒、打的字进不了数据库。CI 的 PGlite 和 PostgreSQL 19 任务都跑。

## 测试站验证步骤

1. `.env` 加 `NEXTSTIAN_REALTIME=1`，`docker compose up -d`。`/api/health/ready` 里 `realtime` 是 `"ok"`。
2. 反向代理按上文放行 `/api/realtime`。两个账号用两个浏览器打开同一页的块编辑，顶部显示“多人编辑”和对方头像，互相能看到输入和光标，停手几秒后保存状态变“已同步”。开发者工具里 `/api/realtime` 为 `101`。用 MCP 的 `list_revisions` 看这一页，最新一条修订的 `participants` 里有两个人。
3. 放着不动 3 分钟以上，连接不断（验证代理超时）。
4. 压测：`npm run realtime:load -- --url <测试站地址> --email <管理员邮箱> --out load.json`，可以再跑一轮 192 连接的。记下报告里的内存、延迟和渲染数字，退出码应为 0。压测期间再看一眼测试站的页面，不应明显变慢。
5. 关闭演练：按上文跑 `realtime:drill` 第 1 步，它打字期间删掉 `NEXTSTIAN_REALTIME` 并 `docker compose up -d`，再跑第 3 步，退出码应为 0。容器日志里不应有 `[realtime] stop_failed`。
6. 关闭演练的浏览器部分：重启前在浏览器里开着一页块编辑并打几个字，重启后刷新，字都在，编辑器是单人模式（没有“多人编辑”条），单人自动保存正常。
7. 重新打开开关再重建一次，确认能回到多人编辑。

## 人工清单

这些自动化测不准，上线前人工过一遍：

- 真实 iOS Safari 和安卓手机上两人同时编辑，键盘弹起时光标和在线名单不挡输入。
- 手机上他人光标的名字标签和在线名单显示完整，不溢出屏幕。
- 晴空和默认两套主题下，在线名单、状态条、他人光标和“草稿对比”都看得清。
- 真实中文输入法（macOS 拼音、Windows 微软拼音、iOS 和安卓系统输入法）组字过程中，对方在同一段和别的段输入，组字不被打断、不出现重复字。
- 真实断网（关 Wi-Fi、手机切飞行模式）几十秒再恢复：状态条变“连接中断”，恢复后自动重连，离线打的字补上。
- 断网期间别人（或 AI）改了这一页：恢复后出现“草稿对比”，能复制或补回自己的字。
- 断网期间被降为只读：恢复后出现“你的编辑权限有变化”的对比，能复制内容。
- 关闭开关重启时正开着的标签页：刷新后回到单人模式，内容不丢。
- 真实反向代理和 CDN 下的 WebSocket 升级和空闲超时（第 2、3 步）。

浏览器里的断网重连、离线期间外部写入后的重建交还、离线期间撤权后的交还，在 `e2e-realtime/handback.spec.ts` 里有自动化（Chromium，模拟断网），人工清单只补真实设备和真实网络。

## 已知限制

- 已经发到浏览器的内容收不回来。撤权会在 5 秒内断开连接，但对方屏幕上已有的内容还在。
- 每次重启或部署都会断开所有协同连接，浏览器自动重连；重启前几秒没存上的字会以差异的形式交还给用户。
- 只支持单实例，不要在多个应用实例之间负载均衡协同连接。

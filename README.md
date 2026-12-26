# NextStian

基于 Fumadocs（Next.js App Router）的 AI 文档平台。人通过网页、Agent 通过 `/api/mcp` 读写同一套 `content/docs`。

## 启动

需要 Node.js 22 或更高版本。

```bash
npm install
npm run setup      # 在 .env.local 生成 NEXTSTIAN_ADMIN_KEY
npm run dev        # http://127.0.0.1:3000
```

生产模式：`npm run build && npm run start`。

PowerShell 如果提示禁止运行 `npm.ps1`，改用 `npm.cmd`。

## 检查

```bash
npm run types:check
npm test
npm run build && npm run verify   # 在临时内容副本上走真实 HTTP / MCP
```

## 安全

- 开发和生产脚本只监听 `127.0.0.1`。
- 请求的 `Host` 必须是本机名称或列在 `NEXTSTIAN_ALLOWED_HOSTS` 里；带 `Origin` 的请求必须同源。
- 编辑、回滚、Key 管理接口需要管理员会话：用 `NEXTSTIAN_ADMIN_KEY` 登录后拿到 HttpOnly、SameSite=Strict 的签名 Cookie，有效 12 小时，重启服务即失效。
- `/api/mcp` 只认 `Authorization: Bearer sk_doc_...`。`.nextstian/api-keys.json` 只存 SHA-256。
- 页面阅读、`/llms.txt`、检索不需要登录。要对外开放，先自行加 HTTPS 和读权限控制。

## 数据

- `content/docs`：文档与 `meta.json`。
- `.nextstian/`：版本快照、Key 哈希、调用计数（不进 Git）。

写入锁在服务进程内，同一份内容目录只应运行一个服务实例。

# MCP OAuth 授权

NextStian 的 HTTP MCP 端点支持 OAuth 2.1 Authorization Code + PKCE。MCP 客户端首次连接时可以在浏览器完成授权，之后使用 refresh token 续期，不需要每次退出并重新粘贴 API Key。

## 发现地址

- Authorization Server Metadata `/.well-known/oauth-authorization-server`
- Protected Resource Metadata `/.well-known/oauth-protected-resource`
- MCP 资源 `/api/mcp`

## 客户端流程

1. 客户端向 `POST /api/oauth/register` 注册 localhost 回调地址。
2. 生成 PKCE `code_verifier` 和 `S256` `code_challenge`。
3. 打开 `/api/oauth/authorize`，带上 `client_id`、精确 `redirect_uri`、`scope=read write`、`state` 和 PKCE 参数。
4. 用户在 NextStian 登录态中确认授权。
5. 客户端向 `/api/oauth/token` 交换 `authorization_code`，得到短时 `access_token` 和 `refresh_token`。
6. access token 过期后使用 `grant_type=refresh_token` 轮换。旧 refresh token 不能再次使用，重放会撤销整个 token family。

OAuth access token 和 API Key 使用同一个权限交集模型。用户角色、空间角色、页面 ACL、路径前缀和 `allow_mcp_write` 都继续生效。服务端只保存授权码和令牌哈希。

## Agent 接入方式

支持 MCP Protected Resource Metadata 和 OAuth 2.1 Authorization Code + PKCE 的 Agent 只需要配置 MCP URL。首次连接会自动发现授权服务器并打开浏览器登录，之后使用 refresh token 续期。

### 通用 Streamable HTTP 配置

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "https://<你的域名>/api/mcp"
    }
  }
}
```

把 `<你的域名>` 换成 `nextstian.hedgly.si` 或自托管实例域名。首次连接时，Agent 应在浏览器打开授权页。登录后选择允许访问，回调完成后 Agent 会保存 refresh token，后续自动续期。

### Claude Code、Cursor 和 Codex

- Claude Code 使用项目 `.mcp.json` 中的通用配置。若当前版本不自动处理 OAuth，可继续使用 API Key 作为兼容方式，命令见仓库 README 的接入章节。
- Cursor 使用 `.cursor/mcp.json` 中的同一 URL。选择支持 OAuth 的 HTTP MCP 客户端模式后首次连接会打开浏览器授权。
- Codex 或其他 MCP Agent 使用同一个 `/api/mcp` URL。客户端需要支持 MCP Protected Resource Metadata、OAuth 2.1 Authorization Code + PKCE 和 refresh token。支持这些协议的客户端不需要手工填写 client secret。

### 手工验证 OAuth 端点

```bash
curl -sS https://<你的域名>/.well-known/oauth-protected-resource
curl -sS https://<你的域名>/.well-known/oauth-authorization-server
```

看到 `authorization_endpoint`、`token_endpoint` 和 `code_challenge_methods_supported: ["S256"]` 后，说明服务端已准备好 OAuth 接入。手工授权仍需由 MCP 客户端生成 PKCE verifier、保存 state，并监听注册时使用的 localhost 回调端口。

生产 HTTPS 回调地址需要配置在 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`。HTTP 回调只允许 localhost、127.0.0.1 和 ::1，避免开放重定向。

## API Key 二次编辑

在 `/keys` 页面点击活跃 Key 的“编辑权限”，可以原地修改名称、scope、路径范围、授权空间和写入模式。保存不会重新签发密钥，原来的 Key、`id` 和 Agent 配置继续有效。

HTTP 客户端可以调用 `PUT /api/admin/keys`，请求体需要包含 `id`、`name`、`scopes`、`pathPrefixes` 和 `spaceIds`，`writeMode` 可选为 `direct` 或 `propose`。服务端仍会执行成员角色、空间管理权和路径范围校验。

## 当前权限交集

API Key 的有效权限在每个请求边界重新计算，结果同时受以下条件限制：空间可见性、`spaceIds`、`pathPrefixes`、创建人的当前空间角色、页面 ACL、Key 自身 scope、`allow_mcp_write` 和 `writeMode`。Key 的 `admin` scope 只表示能力上限，不能绕过空间、页面或路径边界。

当前空间角色到能力域的映射为：

| 空间角色 | 能力域 |
| --- | --- |
| `viewer` | `read` |
| `editor` | `read`、`write`、`tree`、`delete` |
| `admin`、`owner` | `read`、`write`、`tree`、`delete`、`admin` |

`writeMode` 默认为 `direct`。`propose` 只允许经 MCP 提交文档编辑类提案，`move_doc`、`reorder_tree`、`delete_doc`、`restore_revision`、REST 文档写入和附件上传不会进入审批队列，直接返回 `403`。空间关闭 `allow_mcp_write` 后，API Key 在该空间只保留 `read`。

权限变更、Key 吊销、成员移除、角色降级和 `allow_mcp_write` 变更会影响下一次请求。已建立的 Streamable HTTP 连接不会缓存旧的授权结果。

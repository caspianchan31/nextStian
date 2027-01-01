# 接入 AI 客户端

[English](connect-ai.md) · 回到 [README](../../README.zh-CN.md)

2027-01-01 从 README 挪到这里。

## 接入 Claude Code 与 Cursor

### 一键接入与插件

登录实例后打开 `/keys`，在「接入 AI 客户端」面板复制提示词交给你的 AI，或使用 Cursor、VS Code 一键安装链接。默认走 OAuth，提示词和链接里都没有密钥。AI 运行在云端、SSH、容器或沙箱里时，提示词会让它改用配对码：它给你一个短码和链接，你在本站核对后点允许，它自己取回令牌，见 [`docs/guides/oauth-mcp.md`](../guides/oauth-mcp.md#配对码授权远端-agent)。授权页上先核对回调地址或短码，再选择允许的空间、权限、写入方式（默认先提交提案）、页面范围和有效期；之后可以在 `/keys` 修改或撤销。登录失败时改用 API Key。新签发的 API Key 同样默认先提交提案，有效期默认 1 年，签发时可改选 30 天、90 天或永不过期。Cursor 与 VS Code 的 OAuth 登录尚未在真机上验证。

```bash
# Claude Code：插件自带 MCP 配置和两个技能，安装后在会话里输入 /mcp 登录
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex：先添加服务器；插件（只含技能）可选
codex mcp add nextstian --url https://docs.example.com/api/mcp
codex plugin marketplace add caspianchan31/nextStian
codex plugin add nextstian@nextstian
```

用 API Key 时改装 `nextstian-apikey`，再在 Claude Code 里运行 `/plugin configure nextstian-apikey@nextstian`。

### OAuth 模式（推荐给支持 MCP OAuth 的 Agent）

支持 Protected Resource Metadata 和 OAuth 2.1 Authorization Code + PKCE 的 Agent 只需要配置 MCP URL。首次连接会自动发现授权服务器并打开浏览器登录，之后由 refresh token 自动续期，不需要反复退出或粘贴 API Key。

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

公共动态注册客户端使用 `token_endpoint_auth_method=none`，必须使用 PKCE。授权范围至少包含 `read`，可按需申请 `write`、`tree`、`delete`、`admin` 和 `offline_access`。服务端仍会按当前账号、空间成员关系、页面 ACL、路径前缀和 `allow_mcp_write` 取交集。完整端点、scope 和手工验证步骤见 [`docs/guides/oauth-mcp.md`](../guides/oauth-mcp.md)。

### Claude Code（命令行）

```bash
claude mcp add --transport http nextstian http://127.0.0.1:3000/api/mcp \
  --header "Authorization: Bearer $NEXTSTIAN_API_KEY"
```

### 项目级 `.mcp.json`（通用 Streamable HTTP MCP）

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### Cursor（`.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "nextstian": {
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${env:NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### `/llms.txt` 与 HTTP 内容协商

```bash
# 全站 AI 索引（支持携带 Bearer API Key 按身份过滤）
curl http://127.0.0.1:3000/llms.txt

# 全站完整 Markdown 语料
curl http://127.0.0.1:3000/llms-full.txt

# 单页 Markdown（默认空间 main，支持 .md 后缀或 Accept 请求头）
curl http://127.0.0.1:3000/docs/main/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/main/mcp/overview
```

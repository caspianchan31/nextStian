# Connect AI clients

[简体中文](connect-ai.zh-CN.md) · Back to the [README](../../README.md)

Moved from the README on 2027-01-01.

## Connect Claude Code & Cursor

### Plugins and one-step setup

Sign in to your instance and open `/keys`. The "接入 AI 客户端" (Connect AI clients) panel has a copyable setup prompt for your AI, one-click install links for Cursor and VS Code, and commands for Claude Code and Codex. The default is OAuth, and neither the prompt nor the links contain a key. An AI running in the cloud, over SSH, or in a container or sandbox pairs with a short code instead: it shows you a code and a link, you approve on the site, and it fetches its own token (RFC 8628 device authorization, see [`docs/guides/oauth-mcp.md`](../guides/oauth-mcp.md)). On the consent page, check the callback address or the code, then choose the spaces, permissions, write mode (proposals by default), page scope, and validity period. You can change or revoke the grant later in `/keys`. Use an API key if OAuth sign-in fails. New API keys also propose by default and expire after one year unless you pick 30 days, 90 days, or never when issuing them. OAuth sign-in from Cursor and VS Code has not been verified in the editors themselves.

```bash
# Claude Code: the plugin brings the MCP server and two skills. Run /mcp in a session to sign in.
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex: add the server yourself; the plugin (skills only) is optional.
codex mcp add nextstian --url https://docs.example.com/api/mcp
codex plugin marketplace add caspianchan31/nextStian
codex plugin add nextstian@nextstian
```

To use an API key, install `nextstian-apikey` instead and run `/plugin configure nextstian-apikey@nextstian` inside Claude Code.

### OAuth (recommended for agents that support MCP OAuth)

Agents that support Protected Resource Metadata and OAuth 2.1 Authorization Code + PKCE only need the MCP URL. On first connect they discover the authorization server and open a browser to sign in, then renew with a refresh token.

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "https://<your-domain>/api/mcp"
    }
  }
}
```

For the full flow, and the API key fallback for agents without OAuth, see [`docs/guides/oauth-mcp.md`](../guides/oauth-mcp.md).

### Claude Code (CLI)

```bash
claude mcp add --transport http nextstian http://127.0.0.1:3000/api/mcp \
  --header "Authorization: Bearer $NEXTSTIAN_API_KEY"
```

### Project `.mcp.json` (Claude Code / Generic Streamable HTTP MCP)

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

### Cursor (`.cursor/mcp.json`)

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

### Direct AI / LLM Markdown Endpoints (`llms.txt` & Content Negotiation)

```bash
# Site-wide LLM index (accepts optional Bearer API key for authenticated visibility)
curl http://127.0.0.1:3000/llms.txt

# Complete concatenated corpus
curl http://127.0.0.1:3000/llms-full.txt

# Single-page Markdown via .md suffix or HTTP Accept header (default space: main)
curl http://127.0.0.1:3000/docs/main/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/main/mcp/overview
```

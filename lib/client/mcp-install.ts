export type McpClient = 'claude' | 'codex' | 'cursor' | 'vscode' | 'generic';
export type McpAuth = 'oauth' | 'key';

export interface InstallStep {
  title: string;
  code?: string;
}

const SERVER = 'nextstian';
const KEY_ENV = 'NEXTSTIAN_API_KEY';
const MARKETPLACE = 'claude plugin marketplace add caspianchan31/nextStian';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

const json = (value: unknown) => JSON.stringify(value, null, 2);
const base64Utf8 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/** Takes the endpoint only, so an install link can never carry a credential. */
export function cursorInstallLink(url: string): string {
  const config = encodeURIComponent(base64Utf8(JSON.stringify({ url })));
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER}&config=${config}`;
}

export function vscodeInstallLink(url: string, scheme: 'vscode' | 'vscode-insiders' = 'vscode'): string {
  return `${scheme}:mcp/install?${encodeURIComponent(JSON.stringify({ name: SERVER, type: 'http', url }))}`;
}

/**
 * Pasted into the user's own AI, which then does the setup. It never carries a credential: an AI on
 * the user's machine logs in with OAuth, a remote one pairs with a short code and fetches its own token.
 */
export function agentSetupPrompt(origin: string): string {
  const url = `${origin}/api/mcp`;
  return `请帮我把 NextStian 文档库的 MCP 服务器接到你当前运行所在的 AI 客户端上。

服务器名：${SERVER}
地址：${url}
传输方式：Streamable HTTP
授权方式：先判断你是不是运行在我的电脑上。在我的电脑上用 OAuth，在浏览器里登录；在云端、SSH、容器、沙箱里，或者不确定时，用下面的“配对码”。两种方式都不需要 API Key：不要向我索要密钥或密码。
写入方式：授权页上由我选择空间、权限、写入方式、页面范围和有效期。写入方式默认“先提交提案”，审核通过后才生效；我也可以改成“直接写入”。动手前把这一点告诉我。授权以后我可以在 ${origin}/keys 修改或撤销。

先检查有没有同名的 ${SERVER}：地址相同就跳过添加（重新配对时只更新它的 Authorization 请求头），地址不同先问我。修改配置文件时只增加这一项，保留其他服务器。

配置范围：写用户级配置会对我的所有项目生效。在写任何配置之前，先说明这一点并问我选“只当前项目”还是“所有项目”，等我回答；我没有偏好时用当前项目。

一、在我的电脑上：OAuth 登录。配置里不要写 Authorization 请求头。按你实际所在的客户端操作：
- Claude Code：当前项目用 claude mcp add --transport http --scope local ${SERVER} ${url}，所有项目把 local 换成 user。然后运行 claude mcp login ${SERVER}。登录命令失败时，让我在会话里输入 /mcp，选 ${SERVER} 登录。
- Codex：所有项目运行 codex mcp add ${SERVER} --url ${url}（写入用户级 config.toml）。只当前项目时不要运行 add，改为在项目根目录的 .codex/config.toml 里加入 [mcp_servers.${SERVER}] 和 url = "${url}"（仅受信任的项目生效）。需要登录时运行 codex mcp login ${SERVER}。
- Cursor：当前项目写 .cursor/mcp.json，所有项目写 ~/.cursor/mcp.json，在 mcpServers 里加入 "${SERVER}": { "url": "${url}" }，然后让我在 Cursor 设置的 MCP 页面点登录。
- VS Code：在工作区的 .vscode/mcp.json 的 servers 里加入 "${SERVER}": { "type": "http", "url": "${url}" }，然后让我启动该服务器并按提示登录。
- 其他客户端：用它支持的方式添加一个远程 MCP 服务器，地址和授权方式同上。

浏览器授权：运行会打开浏览器的命令之前，先告诉我“浏览器里会出现授权页。先核对页面上列出的权限和回调地址（本机客户端通常是 localhost 或 127.0.0.1），确认无误再点「允许访问」，有疑问就点「拒绝」”。不要替我点同意。命令打印出授权链接时，马上把链接发给我。这类命令会一直等到授权完成，给它至少 5 分钟，不要提前结束或重复运行。

二、不在我的电脑上：配对码。OAuth 登录完成后浏览器会跳到你那台机器的 127.0.0.1，我这边打不开，所以不要用 OAuth 登录命令。改为：你用 curl 发起配对，我在已登录的网站上核对短码并点允许，你自己取回令牌写进配置。不需要交互终端，也不用我复制网址。
令牌不经过聊天：下面的响应都直接写进只有你能读的临时目录（例如 mktemp -d 后 chmod 700，记住路径，下面写作 <目录>）。不要打印 device_code 和 access_token，也不要把它们写进聊天、日志或命令文本。解析 JSON 用 jq，没有就用 python3 或 node。
1. 发起配对，<客户端名>填你所在的客户端，例如 Codex 或 Claude Code：
   curl -sS -X POST ${origin}/api/oauth/device_authorization -d client_name="<客户端名>（远端）" -d scope="read write tree delete" -o <目录>/start.json
   返回 429 时按 Retry-After 等一会儿再试。从 start.json 里只把 user_code 和 verification_uri_complete 显示给我。
2. 告诉我：“打开这个链接，核对页面上的短码和我给的一致，再核对应用名、来源 IP 和发起时间。只批准你自己刚让我发起的请求，对不上就点「拒绝」。选好空间和权限后点「允许访问」。短码 10 分钟内有效。”不要替我点。
3. 轮询：每 interval 秒（一般 5 秒）运行一次，只看 token.json 的 error 字段：
   curl -sS -X POST ${origin}/api/oauth/token -d grant_type=${DEVICE_GRANT} -d "device_code=$(jq -r .device_code <目录>/start.json)" -d "client_id=$(jq -r .client_id <目录>/start.json)" -o <目录>/token.json
   authorization_pending 就继续等；slow_down 就把间隔加 5 秒；access_denied（我拒绝了）、expired_token（超过 10 分钟）或 invalid_grant 就停下告诉我，要重来就从第 1 步开始。出现 access_token 就成功了，它只能取一次，不会返回 refresh_token。
4. 用脚本从 token.json 读出 access_token 写进配置，不要显示出来：
   - Claude Code：claude mcp add --transport http --scope local ${SERVER} ${url} --header "Authorization: Bearer $(jq -r .access_token <目录>/token.json)"，所有项目把 local 换成 user。
   - Codex：所有项目写 ~/.codex/config.toml，只当前项目写项目根目录的 .codex/config.toml（仅受信任的项目生效），加入 [mcp_servers.${SERVER}]、url = "${url}" 和 http_headers = { Authorization = "Bearer <access_token>" }。
   - 其他支持自定义请求头的客户端：同样加 Authorization: Bearer <access_token> 请求头。
   写完删掉 <目录>。提醒我：配置里的令牌等同我的授权，这个配置文件不要提交到仓库。
5. 令牌在我选的有效期内（7、30 或 90 天，默认 30）一直可用，不会自动续期。到期或提示未授权（401）时重新配对，从第 1 步开始。

OAuth 登录或配对失败（例如授权页提示回调地址和应用注册的地址不一致，或者配对反复出错）时不要反复重试：告诉我改用 API Key，让我到 ${origin}/keys 签发，在页面的“API Key”方式里按步骤配置。Key 由我自己填，不要让我把它发给你。

确认结果：授权后把 ${SERVER} 提供的工具名称列给我，看到 search_docs、read_doc 等工具才算接好。当前会话还加载不到新服务器时，让我重启客户端或新开会话后说一句“列出 ${SERVER} 的工具”，在那之前不要说已经成功。
只认客户端实际加载到的工具：不要用直接请求接口、读源码或凭记忆得到的清单代替。提示未授权（401）就回到登录或配对步骤。

如果你不能运行命令或修改配置（例如网页对话），告诉我怎样在我用的客户端里手动完成上面的步骤。`;
}

export function installSteps(client: McpClient, auth: McpAuth, origin: string, token?: string): InstallStep[] {
  const url = `${origin}/api/mcp`;
  const server = (config: Record<string, unknown>) => json({ mcpServers: { [SERVER]: config } });
  const bearer = (placeholder: string) => ({ Authorization: `Bearer ${token ?? placeholder}` });

  if (auth === 'oauth') {
    switch (client) {
      case 'claude':
        return [
          {
            title: '在终端安装插件',
            code: `${MARKETPLACE}\nclaude plugin install ${SERVER}@${SERVER} --config instance_url=${origin}`,
          },
          { title: `启动 Claude Code，输入 /mcp，选择 plugin:${SERVER}:${SERVER}，在浏览器完成登录` },
        ];
      case 'codex':
        return [
          { title: '添加服务器，按提示在浏览器登录', code: `codex mcp add ${SERVER} --url ${url}` },
          { title: '没有自动打开浏览器时运行', code: `codex mcp login ${SERVER}` },
          {
            title: 'Codex 在云端、SSH、容器或沙箱里时不用登录命令，改用配对码：把上面的提示词交给它，它会给你一个短码和链接，你在本站核对后点允许',
          },
          {
            title: '可选：安装查文档、改文档两个技能',
            code: `codex plugin marketplace add caspianchan31/nextStian\ncodex plugin add ${SERVER}@${SERVER}`,
          },
        ];
      case 'cursor':
        return [
          { title: '点上方按钮安装，然后在 Cursor 的 MCP 设置里登录' },
          { title: '按钮无效时，写入 .cursor/mcp.json', code: server({ url }) },
        ];
      case 'vscode':
        return [
          { title: '点上方按钮安装，启动服务器时按提示在浏览器登录' },
          {
            title: '按钮无效时，写入 .vscode/mcp.json',
            code: json({ servers: { [SERVER]: { type: 'http', url } } }),
          },
        ];
      case 'generic':
        return [{ title: '支持 MCP OAuth 的客户端只需要服务器地址', code: server({ type: 'http', url }) }];
    }
  }

  switch (client) {
    case 'claude':
      return [
        {
          title: '插件方式：先在终端安装',
          code: `${MARKETPLACE}\nclaude plugin install ${SERVER}-apikey@${SERVER} --config instance_url=${origin}`,
        },
        {
          title: '再启动 Claude Code 运行这条命令，按提示填入 Key（不会进命令历史）',
          code: `/plugin configure ${SERVER}-apikey@${SERVER}`,
        },
        {
          title: '或不装插件',
          code: `claude mcp add --transport http ${SERVER} ${url} --header "Authorization: Bearer ${token ?? '<你的 Key>'}"`,
        },
      ];
    case 'codex':
      return [
        {
          title: `把 Key 放进环境变量 ${KEY_ENV}，再添加服务器`,
          code: `codex mcp add ${SERVER} --url ${url} --bearer-token-env-var ${KEY_ENV}`,
        },
      ];
    case 'cursor':
      return [{ title: '写入 .cursor/mcp.json', code: server({ url, headers: bearer(`\${env:${KEY_ENV}}`) }) }];
    case 'vscode':
      return [
        {
          title: '写入 .vscode/mcp.json，首次启动时输入 Key',
          code: json({
            inputs: [{ type: 'promptString', id: 'nextstian-api-key', description: 'NextStian API Key', password: true }],
            servers: {
              [SERVER]: { type: 'http', url, headers: { Authorization: 'Bearer ${input:nextstian-api-key}' } },
            },
          }),
        },
      ];
    case 'generic':
      return [{ title: '写入 .mcp.json', code: server({ type: 'http', url, headers: bearer(`\${${KEY_ENV}}`) }) }];
  }
}

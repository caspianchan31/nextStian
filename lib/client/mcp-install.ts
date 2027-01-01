export type McpClient = 'claude' | 'codex' | 'cursor' | 'vscode' | 'generic';
export type McpAuth = 'oauth' | 'key';

export interface InstallStep {
  title: string;
  code?: string;
}

const SERVER = 'nextstian';
const KEY_ENV = 'NEXTSTIAN_API_KEY';
const MARKETPLACE = 'claude plugin marketplace add caspianchan31/nextStian';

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

/** Pasted into the user's own AI, which then does the setup. OAuth only, so it never carries a key. */
export function agentSetupPrompt(origin: string): string {
  const url = `${origin}/api/mcp`;
  return `请帮我把 NextStian 文档库的 MCP 服务器接到你当前运行所在的 AI 客户端上。

服务器名：${SERVER}
地址：${url}
传输方式：Streamable HTTP
授权方式：OAuth，在浏览器里登录。不需要 API Key：不要向我索要密钥或密码，配置里也不要写 Authorization 请求头。
写入方式：授权页上由我选择空间、权限、写入方式、页面范围和有效期。写入方式默认“先提交提案”，审核通过后才生效；我也可以改成“直接写入”。动手前把这一点告诉我。授权以后我可以在 ${origin}/keys 修改或撤销。

先检查有没有同名的 ${SERVER}：地址相同就跳过添加，地址不同先问我。修改配置文件时只增加这一项，保留其他服务器。

配置范围：写用户级配置会对我的所有项目生效。在写任何配置之前，先说明这一点并问我选“只当前项目”还是“所有项目”，等我回答；我没有偏好时用当前项目。

按你实际所在的客户端操作：
- Claude Code：当前项目用 claude mcp add --transport http --scope local ${SERVER} ${url}，所有项目把 local 换成 user。然后运行 claude mcp login ${SERVER}；不在我的电脑上时改用 claude mcp login ${SERVER} --no-browser（需要交互终端）。登录命令失败或没有交互终端时，让我在会话里输入 /mcp，选 ${SERVER} 登录，页面打不开时把地址栏网址粘进 /mcp。
- Codex：所有项目运行 codex mcp add ${SERVER} --url ${url}（写入用户级 config.toml）。只当前项目时不要运行 add，改为在项目根目录的 .codex/config.toml 里加入 [mcp_servers.${SERVER}] 和 url = "${url}"（仅受信任的项目生效）。需要登录时运行 codex mcp login ${SERVER}；不在我的电脑上或不确定时运行 codex mcp login ${SERVER} --no-browser（需要交互终端）。
- Cursor：当前项目写 .cursor/mcp.json，所有项目写 ~/.cursor/mcp.json，在 mcpServers 里加入 "${SERVER}": { "url": "${url}" }，然后让我在 Cursor 设置的 MCP 页面点登录。
- VS Code：在工作区的 .vscode/mcp.json 的 servers 里加入 "${SERVER}": { "type": "http", "url": "${url}" }，然后让我启动该服务器并按提示登录。
- 其他客户端：用它支持的方式添加一个远程 MCP 服务器，地址和授权方式同上。

浏览器授权：运行会打开浏览器的命令之前，先告诉我“浏览器里会出现授权页。先核对页面上列出的权限和回调地址（本机客户端通常是 localhost 或 127.0.0.1），确认无误再点「允许访问」，有疑问就点「拒绝」”。不要替我点同意。命令打印出授权链接时，马上把链接发给我。这类命令会一直等到授权完成，给它至少 5 分钟，不要提前结束或重复运行。

你不在我的电脑上时（云端、SSH、容器、沙箱），或者不确定时：授权完成后浏览器会跳到你那台机器的 127.0.0.1 或 localhost，我这边打不开，这是正常的。这时按下面做：
1. 登录命令加 --no-browser，必须在交互终端（TTY）里运行（例如 exec_command 设 tty=true），并让它一直挂着。不开终端时输入是关的，命令打印链接后几十毫秒就退出，报 “No OAuth callback URL received before input closed”，链接随即作废。把它打印的授权链接发给我，命令保持运行，不要结束。
2. 告诉我：“点「允许访问」后页面打不开没关系，请把浏览器地址栏里的整条网址复制给我。”这串网址里只有一次性授权码，离开正在等待的命令就没有用，可以发给你；密钥和密码仍然不要发。
3. 收到网址后，原样写进那条命令的终端输入，用回车符 \\r 结束（不要只发 \\n），不要改动，也不要另开命令。
4. 整个过程 5 分钟内完成，超时就重新运行登录命令，换一个新链接。

登录失败（例如授权页提示回调地址和应用注册的地址不一致，或者粘回网址后仍然失败）时不要反复重试：告诉我改用 API Key，让我到 ${origin}/keys 签发，在页面的“API Key”方式里按步骤配置。Key 由我自己填，不要让我把它发给你。

确认结果：授权后把 ${SERVER} 提供的工具名称列给我，看到 search_docs、read_doc 等工具才算接好。当前会话还加载不到新服务器时，让我重启客户端或新开会话后说一句“列出 ${SERVER} 的工具”，在那之前不要说已经成功。
只认客户端实际加载到的工具：不要用直接请求接口、读源码或凭记忆得到的清单代替。提示未授权（401）就回到登录步骤。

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
            title: 'Codex 在云端、SSH 或容器里时改用这条，在交互终端里运行并保持不退出：在浏览器打开它打印的链接，点允许后页面打不开，把地址栏整条网址粘回命令并按回车（5 分钟内）',
            code: `codex mcp login ${SERVER} --no-browser`,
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

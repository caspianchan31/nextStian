import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  agentSetupPrompt,
  cursorInstallLink,
  installSteps,
  vscodeInstallLink,
  type McpClient,
} from '@/lib/client/mcp-install';

const CLIENTS: McpClient[] = ['claude', 'codex', 'cursor', 'vscode', 'generic'];
const ORIGIN = 'https://docs.example.com';
const URL_ = `${ORIGIN}/api/mcp`;
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const manifest = (path: string) => JSON.parse(read(path));

describe('MCP install links and steps', () => {
  it('builds editor install links that decode to the endpoint and nothing else', () => {
    const config = new URL(cursorInstallLink(URL_)).searchParams.get('config')!;
    expect(JSON.parse(Buffer.from(config, 'base64').toString('utf8'))).toEqual({ url: URL_ });
    const vscode = vscodeInstallLink(URL_);
    expect(vscode.startsWith('vscode:mcp/install?')).toBe(true);
    expect(JSON.parse(decodeURIComponent(vscode.split('?')[1]))).toEqual({ name: 'nextstian', type: 'http', url: URL_ });
    expect(vscodeInstallLink(URL_, 'vscode-insiders').startsWith('vscode-insiders:mcp/install?')).toBe(true);
  });

  it('keeps every credential out of the default OAuth steps', () => {
    for (const client of CLIENTS) {
      const text = JSON.stringify(installSteps(client, 'oauth', ORIGIN, 'sk_doc_secret'));
      expect(text).not.toMatch(/sk_doc_|Authorization|Bearer|API_KEY/);
    }
  });

  it('never puts a freshly issued key into the plugin or Codex commands', () => {
    expect(installSteps('claude', 'key', ORIGIN, 'sk_doc_secret')[0].code).not.toContain('sk_doc_secret');
    expect(JSON.stringify(installSteps('codex', 'key', ORIGIN, 'sk_doc_secret'))).not.toContain('sk_doc_secret');
    expect(JSON.stringify(installSteps('vscode', 'key', ORIGIN, 'sk_doc_secret'))).not.toContain('sk_doc_secret');
  });

  it('gives the user a prompt for their AI that carries this instance and no credential', () => {
    const prompt = agentSetupPrompt(ORIGIN);
    for (const needed of [URL_, 'OAuth', '允许访问', 'search_docs', '手动']) expect(prompt).toContain(needed);
    expect(prompt).not.toMatch(/sk_doc_|nt_oat_|NEXTSTIAN_API_KEY/);
    for (const match of prompt.matchAll(/Bearer ([^"\n]+)/g)) expect(match[1]).toMatch(/^(\$\(jq -r \.access_token |<access_token>)/);
  });

  it('has the AI warn before consent, the write mode choice and user-wide config, and fall back to an API key', () => {
    const prompt = agentSetupPrompt(ORIGIN);
    for (const needed of ['核对页面上列出的权限和回调地址', '先提交提案', '直接写入', '/keys 修改或撤销', '所有项目生效', '改用 API Key']) {
      expect(prompt).toContain(needed);
    }
    expect(prompt).toContain('--scope local');
    expect(prompt).toContain('.codex/config.toml');
  });

  it('has a remote AI pair with a short code instead of a browser callback', () => {
    const prompt = agentSetupPrompt(ORIGIN);
    for (const needed of [
      `${ORIGIN}/api/oauth/device_authorization`,
      `${ORIGIN}/api/oauth/token -d grant_type=urn:ietf:params:oauth:grant-type:device_code`,
      'chmod 700',
      '不要打印 device_code 和 access_token',
      'user_code 和 verification_uri_complete',
      '核对页面上的短码和我给的一致',
      '只批准你自己刚让我发起的请求',
      '不要替我点',
      'authorization_pending',
      'slow_down',
      'expired_token',
      '--header "Authorization: Bearer $(jq -r .access_token',
      'http_headers = { Authorization = "Bearer <access_token>" }',
      '不要提交到仓库',
      '不会自动续期',
      '重新配对',
    ]) {
      expect(prompt).toContain(needed);
    }
    expect(prompt).not.toMatch(/--no-browser|tty=true|整条网址/);
    expect(prompt.indexOf('二、不在我的电脑上：配对码')).toBeLessThan(prompt.indexOf('告诉我改用 API Key'));
    expect(JSON.stringify(installSteps('codex', 'oauth', ORIGIN))).toContain('配对码');
    expect(JSON.stringify(installSteps('codex', 'oauth', ORIGIN))).not.toContain('--no-browser');
  });
});

describe('MCP plugin packages', () => {
  it('points both marketplaces at existing plugin directories with matching names', () => {
    for (const marketplace of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
      for (const plugin of manifest(marketplace).plugins) {
        const source: string = typeof plugin.source === 'string' ? plugin.source : plugin.source.path;
        const dir = source.replace('./', '');
        const vendor = marketplace.startsWith('.claude') ? '.claude-plugin' : '.codex-plugin';
        expect(manifest(`${dir}/${vendor}/plugin.json`).name).toBe(plugin.name);
      }
    }
  });

  it('uses OAuth by default and marks the optional API key as sensitive', () => {
    const oauth = manifest('plugins/nextstian/.claude-plugin/plugin.json');
    expect(oauth.mcpServers.nextstian).toEqual({ type: 'http', url: '${user_config.instance_url}/api/mcp' });
    const keyed = manifest('plugins/nextstian-apikey/.claude-plugin/plugin.json');
    expect(keyed.userConfig.api_key).toMatchObject({ sensitive: true, required: true });
    expect(keyed.mcpServers.nextstian.headers).toEqual({ Authorization: 'Bearer ${user_config.api_key}' });
  });

  it('keeps the Codex plugin free of MCP servers, whose URL Codex cannot ask the user for', () => {
    expect(manifest('plugins/nextstian/.codex-plugin/plugin.json').mcpServers).toEqual({});
    expect(existsSync(new URL('../plugins/nextstian/.mcp.json', import.meta.url))).toBe(false);
  });

  it('ships the same skills in both Claude Code plugins', () => {
    for (const skill of ['answer-from-docs', 'edit-docs']) {
      expect(read(`plugins/nextstian-apikey/skills/${skill}/SKILL.md`)).toBe(read(`plugins/nextstian/skills/${skill}/SKILL.md`));
    }
  });
});

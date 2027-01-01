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
    expect(prompt).not.toMatch(/sk_doc_|Bearer|NEXTSTIAN_API_KEY/);
  });

  it('has the AI warn before consent, the write mode choice and user-wide config, and fall back to an API key', () => {
    const prompt = agentSetupPrompt(ORIGIN);
    for (const needed of ['核对页面上列出的权限和回调地址', '先提交提案', '直接写入', '/keys 修改或撤销', '所有项目生效', '改用 API Key']) {
      expect(prompt).toContain(needed);
    }
    expect(prompt).toContain('--scope local');
    expect(prompt).toContain('.codex/config.toml');
  });

  it('has a remote AI log in without a browser and take the callback URL back from the user', () => {
    const prompt = agentSetupPrompt(ORIGIN);
    for (const needed of [
      'codex mcp login nextstian --no-browser',
      'claude mcp login nextstian --no-browser',
      '命令保持运行',
      '交互终端（TTY）',
      'tty=true',
      'No OAuth callback URL received before input closed',
      '用回车符 \\r 结束',
      '地址栏里的整条网址复制给我',
      '只有一次性授权码',
      '密钥和密码仍然不要发',
      '5 分钟内完成',
    ]) {
      expect(prompt).toContain(needed);
    }
    expect(prompt).not.toContain('\r');
    expect(prompt.indexOf('--no-browser，必须在交互终端')).toBeLessThan(prompt.indexOf('告诉我改用 API Key'));
    expect(installSteps('codex', 'oauth', ORIGIN).map((step) => step.code)).toContain('codex mcp login nextstian --no-browser');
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

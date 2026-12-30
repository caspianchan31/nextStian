import { OAUTH_ACCESS_TOKEN_TTL_SECONDS, OAUTH_REFRESH_TOKEN_TTL_SECONDS, type describeAuthorization } from '@/lib/auth/oauth';

type Grant = ReturnType<typeof describeAuthorization>;
export type HiddenFields = [name: string, value: string][];

export function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] ?? char);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--muted:#5f5f66;--line:#d9d9de;--accent:#1d1d1f;--accent-text:#fff;--mark:#fff4d6;--mark-line:#d99a00}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c1f;--text:#f2f2f4;--muted:#a8a8b0;--line:#36363c;--accent:#f2f2f4;--accent-text:#111113;--mark:#33290f;--mark-line:#b9860f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main{max-width:36rem;margin:0 auto;padding:1.5rem 1rem 2rem}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:.85rem 1rem;margin:.75rem 0}
h1{font-size:1.3rem;line-height:1.35;margin:0 0 .35rem}
h2{font-size:.82rem;font-weight:600;color:var(--muted);margin:0 0 .35rem}
p{margin:.25rem 0}
ul{margin:.25rem 0;padding-left:1.2rem}
code{font-family:ui-monospace,Consolas,monospace;font-size:.9em}
.muted{color:var(--muted);font-size:.85rem}
.target{background:var(--mark);border:2px solid var(--mark-line)}
.host{font-size:1.35rem;font-weight:700;line-height:1.35}
.row{display:flex;gap:.75rem;align-items:center;justify-content:space-between;flex-wrap:wrap}
.actions{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem}
.actions button{flex:1 1 10rem}
button,.button{font:inherit;min-height:2.75rem;padding:.5rem 1rem;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text);font-weight:600}
`;

function htmlDocument(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function hiddenInputs(fields: HiddenFields): string {
  return fields.map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('');
}

function accountSection(account: { name: string; email: string }): string {
  return `<section><h2>当前账号</h2><div class="row"><div><strong>${escapeHtml(account.name)}</strong><div class="muted">${escapeHtml(account.email)}</div></div><button type="submit" name="decision" value="switch">换账号</button></div></section>`;
}

function permissionList(grant: Grant): string {
  const has = (scope: Grant['scopes'][number]) => grant.scopes.includes(scope);
  const items = ['读取页面、目录和搜索结果'];
  const writes = has('write') || has('tree') || has('delete');
  if (grant.writeMode === 'propose') {
    if (writes) items.push('提交编辑提案（新建、修改页面）');
  } else {
    if (has('write')) items.push('新建和修改页面、上传附件');
    if (has('tree')) items.push('移动页面、调整目录顺序');
    if (has('delete')) items.push('删除页面');
    if (has('admin')) items.push('管理级操作（包含以上全部读写能力）');
  }
  const mode = !writes
    ? '只读：不能修改任何内容。'
    : grant.writeMode === 'propose'
      ? '<strong>提案：</strong>修改需要审核通过后才生效；移动、删除、恢复版本和上传附件会被拒绝。'
      : '<strong>直接写入：</strong>修改立即生效，不经人工审核。';
  return `<section><h2>读写权限</h2><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul><h2>写入方式</h2><p>${mode}</p></section>`;
}

function spaceAccess(space: Grant['spaces'][number], grant: Grant): string {
  const requested = grant.scopes.some((scope) => scope !== 'read');
  const writable = space.scopes.some((scope) => scope !== 'read');
  if (writable) return grant.writeMode === 'propose' ? '可提交提案' : '可读写';
  if (!requested) return '只读';
  return space.allowMcpWrite ? '只读（你在该空间没有编辑权限）' : '只读（该空间已关闭 API 和 MCP 写入）';
}

function pathScope(prefixes: string[] | null): string {
  if (prefixes === null) return '全部页面';
  return prefixes.map((prefix) => `<code>${escapeHtml(prefix)}</code>`).join('、') || '无';
}

export function renderConsentPage(input: {
  clientName: string;
  redirectUri: string;
  account: { name: string; email: string };
  grant: Grant;
  hidden: HiddenFields;
}): string {
  const target = new URL(input.redirectUri);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  const spaces = input.grant.spaces
    .map((space) => `<li><strong>${escapeHtml(space.name)}</strong> <span class="muted">${escapeHtml(space.slug)}</span> · ${spaceAccess(space, input.grant)}<div class="muted">路径范围：${pathScope(space.pathPrefixes)}</div></li>`)
    .join('');
  const body = `<h1>授权“${escapeHtml(input.clientName)}”访问你的 NextStian</h1>
<p class="muted">应用名称由应用自己填写，请以下面的回调地址判断它是谁。</p>
<form method="post">${hiddenInputs(input.hidden)}
<section class="target"><h2>授权结果会发送到</h2><p class="host">${escapeHtml(target.host)}</p><p>${local ? '这台电脑上的本地程序' : '外部网站'}</p><p class="muted">回调地址：<code>${escapeHtml(input.redirectUri)}</code></p></section>
${accountSection(input.account)}
${permissionList(input.grant)}
<section><h2>可访问的空间（${input.grant.spaces.length} 个）</h2><ul>${spaces}</ul><p class="muted">名单按授权时你能读取的空间确定，之后新建的空间不包含在内。页面权限和你的空间角色仍然生效。</p></section>
<p class="muted">访问令牌 ${OAUTH_ACCESS_TOKEN_TTL_SECONDS / 3600} 小时有效，应用可自动续期（每次续期后 ${OAUTH_REFRESH_TOKEN_TTL_SECONDS / 86400} 天内有效），直到被撤销。站点管理员可以在 API Key 页撤销应用。本页 5 分钟内有效。</p>
<div class="actions"><button type="submit" name="decision" value="deny">拒绝</button><button class="primary" type="submit" name="decision" value="approve">允许访问</button></div>
</form>`;
  return htmlDocument('授权 NextStian', body);
}

export function renderNoAccessPage(input: { account: { name: string; email: string }; hidden: HiddenFields }): string {
  return htmlDocument(
    '无法授权',
    `<h1>这个账号无法授权</h1><p>当前账号没有任何可读取的空间。请换一个账号，或请管理员把你加入空间。</p><form method="post">${hiddenInputs(input.hidden)}${accountSection(input.account)}<div class="actions"><button type="submit" name="decision" value="deny">取消授权</button></div></form>`,
  );
}

const ERROR_MESSAGES: [pattern: RegExp, message: string][] = [
  [/consent confirmation expired/, '授权页已过期或已失效。请重新打开授权页后再确认。'],
  [/account changed/, '登录账号已经变化。请重新打开授权页，核对账号后再确认。'],
  [/unknown or revoked|invalid oauth client|unknown oauth client/i, '这个应用没有注册，或已被管理员撤销。请在应用里重新连接。'],
  [/redirect_uri/, '回调地址和应用注册的地址不一致。请在应用里重新发起授权。'],
  [/PKCE|code_challenge/, '授权请求缺少必要的参数。请在应用里重新发起授权。'],
  [/^scope/, '应用申请的权限超出了它注册时允许的范围。'],
  [/path/i, '授权请求里的路径范围无效。'],
  [/readable knowledge spaces/, '当前账号没有任何可读取的空间。'],
  [/not allowed|origin/i, '请求来源不受信任，请直接从本站打开授权页。'],
];

export function renderErrorPage(input: { code: string; message: string | null; retryHref: string | null }): string {
  const { message } = input;
  const text = message === null
    ? '服务器处理授权请求时出错，请稍后重试。'
    : (ERROR_MESSAGES.find(([pattern]) => pattern.test(message))?.[1] ?? '授权请求无效，请在应用里重新发起授权。');
  const retry = input.retryHref ? `<div class="actions"><a class="button" href="${escapeHtml(input.retryHref)}">重新打开授权页</a></div>` : '';
  return htmlDocument('授权失败', `<h1>授权没有完成</h1><p>${text}</p><p class="muted">错误代码：<code>${escapeHtml(input.code)}</code></p>${retry}`);
}

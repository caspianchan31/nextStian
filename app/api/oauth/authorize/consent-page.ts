import { OAUTH_ACCESS_TOKEN_TTL_SECONDS, OAUTH_DEFAULT_GRANT_DAYS, OAUTH_GRANT_DAYS, type describeAuthorization, type OAuthGrantChoice } from '@/lib/auth/oauth';

type Offer = ReturnType<typeof describeAuthorization>;
export type HiddenFields = [name: string, value: string][];

/** What the form shows as picked: the defaults on first view, the submitted values after an error. */
export interface ConsentSelection {
  spaceIds: string[];
  scopes: string[];
  writeMode: 'direct' | 'propose';
  path: string;
  days: number;
}

export function defaultSelection(offer: Offer): ConsentSelection {
  return {
    spaceIds: [],
    scopes: offer.scopes.filter((scope) => scope === 'write' || scope === 'tree'),
    writeMode: 'propose',
    path: '',
    days: OAUTH_DEFAULT_GRANT_DAYS,
  };
}

/** The user's picks on the consent form. Fields are prefixed `grant_` so they never mix with the app's request. */
export function parseConsentChoice(form: FormData): { choice: OAuthGrantChoice; selection: ConsentSelection } {
  const text = (name: string) => form.getAll(name).map((value) => String(value));
  const path = text('grant_path').join(',');
  const rawDays = form.get('grant_days');
  const days = rawDays === null ? OAUTH_DEFAULT_GRANT_DAYS : Number(rawDays);
  const writeMode = form.get('grant_write_mode');
  const choice: OAuthGrantChoice = {
    spaceIds: text('grant_space'),
    scopes: text('grant_scope'),
    writeMode: writeMode === null ? undefined : String(writeMode),
    pathPrefixes: path.split(',').map((value) => value.trim()).filter(Boolean),
    expiresInDays: days,
  };
  return {
    choice,
    selection: {
      spaceIds: [...choice.spaceIds],
      scopes: [...choice.scopes],
      writeMode: choice.writeMode === 'direct' ? 'direct' : 'propose',
      path,
      days,
    },
  };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] ?? char);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--muted:#5f5f66;--line:#d9d9de;--accent:#1d1d1f;--accent-text:#fff;--mark:#fff4d6;--mark-line:#d99a00;--error:#b42318;--error-bg:#fef3f2}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1c1c1f;--text:#f2f2f4;--muted:#a8a8b0;--line:#36363c;--accent:#f2f2f4;--accent-text:#111113;--mark:#33290f;--mark-line:#b9860f;--error:#fda29b;--error-bg:#3a1512}}
:root.sky{color-scheme:light;--bg:#fafafa;--card:#fff;--text:#0a0a0c;--muted:#71717a;--line:rgba(10,10,12,.1);--accent:#2f6bff;--accent-text:#fff;--mark:#eef4ff;--mark-line:#2f6bff;--error:#b42318;--error-bg:#fef3f2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main{max-width:36rem;margin:0 auto;padding:1.5rem 1rem 2rem}
section,fieldset{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:.85rem 1rem;margin:.75rem 0;min-width:0}
h1{font-size:1.3rem;line-height:1.35;margin:0 0 .35rem}
h2,legend{font-size:.82rem;font-weight:600;color:var(--muted);margin:0 0 .35rem;padding:0}
legend{float:left;width:100%}
legend+*{clear:both}
p{margin:.25rem 0}
code{font-family:ui-monospace,Consolas,monospace;font-size:.9em}
.muted{color:var(--muted);font-size:.85rem}
.target{background:var(--mark);border:2px solid var(--mark-line)}
.host{font-size:1.35rem;font-weight:700;line-height:1.35}
.code{font-family:ui-monospace,Consolas,monospace;font-size:1.9rem;font-weight:700;letter-spacing:.14em;line-height:1.3}
input.code-input{font-family:ui-monospace,Consolas,monospace;font-size:1.4rem;letter-spacing:.14em;text-transform:uppercase;text-align:center}
.remote{margin-top:.5rem;padding-top:.5rem;border-top:1px solid var(--mark-line)}
.row{display:flex;gap:.75rem;align-items:center;justify-content:space-between;flex-wrap:wrap}
.error{background:var(--error-bg);border-color:var(--error);color:var(--error);font-weight:600}
.option{display:flex;gap:.6rem;align-items:flex-start;padding:.45rem 0;min-height:2.75rem;cursor:pointer}
.option+.option{border-top:1px solid var(--line)}
.option input{width:1.15rem;height:1.15rem;margin:.2rem 0 0;flex:none;accent-color:var(--accent)}
.option span{min-width:0}
.choices{display:flex;gap:.5rem;flex-wrap:wrap}
.choices .option,.choices .option+.option{border:1px solid var(--line);border-radius:10px;padding:.45rem .75rem;align-items:center}
.choices .option input{margin:0}
input[type=text]{font:inherit;width:100%;min-height:2.75rem;padding:.45rem .7rem;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--text)}
.actions{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem}
.actions button{flex:1 1 10rem}
button,.button{font:inherit;min-height:2.75rem;padding:.5rem 1rem;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-text);font-weight:600}
a{color:inherit}
`;

function htmlDocument(title: string, body: string, sky = false): string {
  return `<!doctype html><html lang="zh-CN"${sky ? ' class="sky"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="${sky ? 'light' : 'light dark'}"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function hiddenInputs(fields: HiddenFields): string {
  return fields.map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('');
}

function accountSection(account: { name: string; email: string }): string {
  return `<section><h2>当前账号</h2><div class="row"><div><strong>${escapeHtml(account.name)}</strong><div class="muted">${escapeHtml(account.email)}</div></div><button type="submit" name="decision" value="switch">换账号</button></div></section>`;
}

function option(type: 'checkbox' | 'radio', name: string, value: string, checked: boolean, label: string, extra = ''): string {
  return `<label class="option"><input type="${type}" name="${name}" value="${escapeHtml(value)}"${checked ? ' checked' : ''}${extra}><span>${label}</span></label>`;
}

function spaceNote(space: Offer['spaces'][number], offer: Offer): string {
  if (!offer.scopes.some((scope) => scope !== 'read')) return '只读';
  if (space.writable) return '可按下面的权限写入';
  return space.allowMcpWrite ? '只读（你在该空间没有编辑权限）' : '只读（该空间已关闭 API 和 MCP 写入）';
}

const SCOPE_LABELS: Record<string, string> = {
  write: '新建和修改页面',
  tree: '移动页面、调整目录顺序',
  delete: '删除页面',
  admin: '管理级操作（包含恢复版本，等同以上全部读写能力）',
};

const CONNECT_HREF = '/keys#connect';

function remoteHint(hostname: string): string {
  return `<p class="remote">点允许后如果打不开 <code>${escapeHtml(hostname)}</code>，把地址栏整条网址复制给应用。应用运行在云端或别的电脑上时会这样，这串网址只含一次性授权码，5 分钟内有效。仍然登录不上时改用 API Key，见<a href="${escapeHtml(CONNECT_HREF)}">接入页</a>。</p>`;
}

/** Where the grant goes: a redirect URI for the browser flow, or the agent that asked for a pairing code. */
export type ConsentTarget =
  | { kind: 'redirect'; redirectUri: string }
  | { kind: 'device'; userCode: string; requestIp: string | null; createdAt: Date; now?: Date };

function requestTime(createdAt: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - createdAt.getTime()) / 60_000);
  const ago = minutes < 1 ? '不到 1 分钟前' : `${minutes} 分钟前`;
  return `${ago}（${createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC）`;
}

function targetSection(target: ConsentTarget): string {
  if (target.kind === 'device') {
    const ip = target.requestIp ? `<code>${escapeHtml(target.requestIp)}</code>` : '未知';
    return [
      '<section class="target"><h2>核对配对码</h2>',
      `<p class="code">${escapeHtml(target.userCode)}</p>`,
      '<p>和 agent 给你的配对码一致才继续。</p>',
      `<p class="muted">发起时间：${requestTime(target.createdAt, target.now ?? new Date())}<br>来源 IP：${ip}</p>`,
      '<p class="remote"><strong>只批准你自己刚让 agent 发起的请求。</strong>别人发来的链接或配对码不要批准：批准后，发起请求的程序会以你的身份访问文档。</p>',
      '</section>',
    ].join('');
  }
  const url = new URL(target.redirectUri);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return `<section class="target"><h2>授权结果会发送到</h2><p class="host">${escapeHtml(url.host)}</p><p>${local ? '运行这个应用的那台电脑' : '外部网站'}</p><p class="muted">回调地址：<code>${escapeHtml(target.redirectUri)}</code></p>${local ? remoteHint(url.hostname) : ''}</section>`;
}

export function renderConsentPage(input: {
  clientName: string;
  target: ConsentTarget;
  account: { name: string; email: string };
  offer: Offer;
  selection: ConsentSelection;
  hidden: HiddenFields;
  error?: string;
  sky?: boolean;
}): string {
  const { offer, selection } = input;
  const device = input.target.kind === 'device';
  const asksWrite = offer.scopes.some((scope) => scope !== 'read');
  const spaces = offer.spaces
    .map((space) => option('checkbox', 'grant_space', space.id, selection.spaceIds.includes(space.id), `<strong>${escapeHtml(space.name)}</strong> <span class="muted">${escapeHtml(space.slug)} · ${spaceNote(space, offer)}</span>`))
    .join('');
  const scopes = [
    option('checkbox', 'grant_scope_read', 'read', true, '读取页面、目录和搜索结果（必选）', ' disabled'),
    ...offer.scopes
      .filter((scope) => scope !== 'read')
      .map((scope) => option('checkbox', 'grant_scope', scope, selection.scopes.includes(scope), SCOPE_LABELS[scope] ?? scope)),
  ].join('');
  const proposalsOnly = offer.limits.writeMode === 'propose';
  const propose = option('radio', 'grant_write_mode', 'propose', proposalsOnly || selection.writeMode === 'propose', '<strong>先提交提案</strong><span class="muted">：新建、修改和上传的图片要审核通过后才生效；移动、删除、恢复版本和删除附件会被拒绝。</span>');
  const direct = proposalsOnly
    ? '<p class="muted">应用申请的是提案方式，不能改成直接写入。</p>'
    : option('radio', 'grant_write_mode', 'direct', selection.writeMode === 'direct', '<strong>直接写入</strong><span class="muted">：修改立即生效，不经人工审核。</span>');
  const writeMode = asksWrite ? `<fieldset><legend>写入方式</legend>${propose}${direct}</fieldset>` : '';
  const limitedPaths = offer.limits.pathPrefixes;
  const pathHint = limitedPaths.length > 0
    ? `应用申请的页面范围：${limitedPaths.map((prefix) => `<code>${escapeHtml(prefix)}</code>`).join('、')}。留空表示这个范围内的全部页面。`
    : '留空表示全部页面。多个目录用逗号分隔。';
  const days = OAUTH_GRANT_DAYS.map((value) => option('radio', 'grant_days', String(value), selection.days === value, `${value} 天`)).join('');
  const validity = device
    ? '到期后令牌失效，agent 需要重新配对。'
    : '到期后需要重新授权，期间续期不会延长到期时间。';
  const footnote = device
    ? '令牌在有效期内一直可用，不会自动续期。授权后可以在 <a href="/keys">API Key 页</a>修改或撤销，agent 的下一次请求就按新设置执行。配对码 10 分钟内有效。'
    : `访问令牌 ${OAUTH_ACCESS_TOKEN_TTL_SECONDS / 3600} 小时有效，应用在有效期内自动续期。授权后可以在 <a href="/keys">API Key 页</a>修改或撤销。本页 5 分钟内有效。`;
  const body = [
    `<h1>授权“${escapeHtml(input.clientName)}”访问你的 NextStian</h1>`,
    device
      ? '<p class="muted">应用名称由发起请求的程序自己填写，请以配对码、发起时间和来源判断是不是你的 agent。</p>'
      : '<p class="muted">应用名称由应用自己填写，请以下面的回调地址判断它是谁。</p>',
    input.error ? `<section class="error" role="alert">${escapeHtml(input.error)}</section>` : '',
    `<form method="post">${hiddenInputs(input.hidden)}`,
    targetSection(input.target),
    accountSection(input.account),
    `<fieldset><legend>可访问的空间（至少选一个）</legend>${spaces}<p class="muted">之后新建的空间不包含在内。页面权限和你的空间角色仍然生效。</p></fieldset>`,
    `<fieldset><legend>权限</legend>${scopes}</fieldset>`,
    writeMode,
    `<fieldset><legend>页面范围</legend><label for="grant_path" class="muted">限定到目录（可选）</label><input type="text" id="grant_path" name="grant_path" value="${escapeHtml(selection.path)}" placeholder="例如 guides/api" autocomplete="off"><p class="muted">${pathHint}</p></fieldset>`,
    `<fieldset><legend>有效期</legend><div class="choices">${days}</div><p class="muted">${validity}</p></fieldset>`,
    `<p class="muted">${footnote}</p>`,
    '<div class="actions"><button type="submit" name="decision" value="deny">拒绝</button><button class="primary" type="submit" name="decision" value="approve">允许访问</button></div>',
    '</form>',
  ].join('\n');
  return htmlDocument('授权 NextStian', body, input.sky);
}

export function renderNoAccessPage(input: { account: { name: string; email: string }; hidden: HiddenFields; sky?: boolean }): string {
  return htmlDocument(
    '无法授权',
    `<h1>这个账号无法授权</h1><p>当前账号没有任何可读取的空间。请换一个账号，或请管理员把你加入空间。</p><form method="post">${hiddenInputs(input.hidden)}${accountSection(input.account)}<div class="actions"><button type="submit" name="decision" value="deny">取消授权</button></div></form>`,
    input.sky,
  );
}

/** The page where a user types the pairing code an agent gave them. */
export function renderDeviceCodePage(input: { value?: string; error?: string; sky?: boolean }): string {
  const body = [
    '<h1>输入配对码</h1>',
    '<p>输入 agent 给你的 8 位配对码，下一步核对请求并选择权限。</p>',
    input.error ? `<section class="error" role="alert">${escapeHtml(input.error)}</section>` : '',
    '<form method="get" action="/device"><section>',
    '<label for="code" class="muted">配对码</label>',
    `<input type="text" class="code-input" id="code" name="code" value="${escapeHtml(input.value ?? '')}" placeholder="XXXX-XXXX" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" required autofocus>`,
    '</section><p class="muted"><strong>只输入你自己刚让 agent 发起的配对码。</strong>别人发给你的配对码不要输入。</p>',
    '<div class="actions"><button class="primary" type="submit">继续</button></div></form>',
  ].join('\n');
  return htmlDocument('输入配对码 · NextStian', body, input.sky);
}

export function renderDeviceDonePage(input: { approved: boolean; sky?: boolean }): string {
  const body = input.approved
    ? '<h1>已允许访问</h1><p>agent 会在几秒内自动拿到令牌，回到它那边看结果即可。这个页面可以关掉。</p><p class="muted">之后可以在 <a href="/keys">API Key 页</a>的“我授权的应用”里修改或撤销。</p>'
    : '<h1>已拒绝</h1><p>这个配对码已作废，agent 拿不到令牌。</p><p class="muted">如果这是你自己发起的，让 agent 重新发起配对。</p>';
  return htmlDocument(input.approved ? '已允许 · NextStian' : '已拒绝 · NextStian', body, input.sky);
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

/** Chinese text for a rejected choice on the consent form, by the field it concerns. */
export function choiceErrorMessage(field: string, code: string): string {
  switch (field) {
    case 'spaceIds':
      return code === 'forbidden' ? '选中的空间你现在不能读取，请重新选择。' : '请至少选择一个空间。';
    case 'scopes':
      return '选中的权限超出了应用申请的范围或你的角色。';
    case 'writeMode':
      return '这个应用申请的是提案方式，不能改成直接写入。';
    case 'pathPrefixes':
      return code === 'forbidden'
        ? '目录超出了应用申请的页面范围。'
        : '目录格式不对：请填空间里的目录，例如 guides/api，不要带 content/docs 或网址前缀。';
    case 'expiresInDays':
      return `有效期请选择 ${OAUTH_GRANT_DAYS.join('、')} 天之一。`;
    default:
      return '选项无效，请检查后重试。';
  }
}

export function renderErrorPage(input: { code: string; message: string | null; retryHref: string | null; sky?: boolean }): string {
  const { message } = input;
  const text = message === null
    ? '服务器处理授权请求时出错，请稍后重试。'
    : (ERROR_MESSAGES.find(([pattern]) => pattern.test(message))?.[1] ?? '授权请求无效，请在应用里重新发起授权。');
  const retry = input.retryHref ? `<div class="actions"><a class="button" href="${escapeHtml(input.retryHref)}">重新打开授权页</a></div>` : '';
  return htmlDocument('授权失败', `<h1>授权没有完成</h1><p>${text}</p><p class="muted">错误代码：<code>${escapeHtml(input.code)}</code></p>${retry}`, input.sky);
}

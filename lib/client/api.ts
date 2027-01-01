const CODE_MESSAGES: Record<string, string> = {
  bad_request: '提交的内容不符合要求，请检查后重试。',
  unauthorized: '请先登录；如果刚才已经登录，登录可能已过期。',
  forbidden: '你没有执行此操作的权限。',
  not_found: '内容不存在，或你没有查看权限。',
  already_exists: '同名内容已经存在。',
  has_children: '这个页面下还有子页面，请先移动或删除子页面。',
  confirmation_required: '这个操作需要确认后才能执行。',
  invalid_content: '内容格式不符合要求，没有保存。',
  payload_too_large: '内容或文件太大。',
  storage_unavailable: '附件存储暂时连不上，请稍后重试；一直不行请联系管理员检查存储设置。',
  too_many_requests: '操作过于频繁，请稍后再试。',
  internal_error: '服务器处理失败，请稍后重试。',
};

const STATUS_MESSAGES: Record<number, string> = {
  401: CODE_MESSAGES.unauthorized,
  403: CODE_MESSAGES.forbidden,
  404: CODE_MESSAGES.not_found,
  413: CODE_MESSAGES.payload_too_large,
  415: '不支持这种文件类型。',
  429: CODE_MESSAGES.too_many_requests,
};

/* Refusals where the sentence for the code alone would not tell the reader what happened. */
const SERVER_MESSAGES: Array<[RegExp, string]> = [
  [/^A document already exists at (.+)$/, '「$1」已经存在，请换一个名称或路径。'],
  [/^Uploaded file exceeds the (\d+) MiB size limit$/, '文件超过了 $1 MiB 的大小限制。'],
  [/^Asset storage is unavailable\. Nothing was saved, try again later$/, '附件存储暂时连不上，这次没有保存文件。请稍后重试；一直不行请联系管理员检查存储设置。'],
  [/^Space ".+" already exists$/, '这个空间标识已经被使用，请换一个。'],
  [/^User is already a member of this space$/, '这个人已经是空间成员。'],
  [/^An account with this email already exists$/, '这个邮箱已经有账号了，请直接登录。'],
  [/^An access review is already open for this space$/, '这个空间已经有一个进行中的访问复查。'],
  [/^Cannot (?:demote|remove) the last active owner of this space$/, '空间至少要保留一个所有者。'],
  [/^Cannot (?:demote|disable|remove) the last active owner$/, '站点至少要保留一个 Owner。'],
  [/^Account has been disabled$/, '账号已停用，请联系管理员。'],
  [/^Invalid setup token$/, '初始化令牌不正确。'],
  [/^Initial setup has already been completed$/, '站点已经完成初始化，请直接登录。'],
  [/^Invitation has expired$/, '邀请已过期，请让管理员重新发一个。'],
  [/^Invitation has been revoked$/, '邀请已被撤销。'],
  [/^Invitation has already been used(?: or expired)?$/, '邀请已经用过或已过期。'],
  [/^This invitation is bound to a different email address$/, '这个邀请绑定的是另一个邮箱。'],
  [/^Invitation link is invalid$/, '邀请链接无效。'],
  [/^Invitation issuer is no longer active$/, '发出这个邀请的账号已经不可用，请让管理员重新发一个。'],
  [/^Password must be between (\d+) and (\d+) characters.*$/, '密码长度需要在 $1 到 $2 个字符之间。'],
  [/^Please provide a valid email address$/, '请填写有效的邮箱地址。'],
  [/^Name must be 1 to 80 printable characters$/, '姓名需要 1 到 80 个字符。'],
  [/^Cannot (?:disable|remove) your own account$/, '不能停用或删除自己的账号。'],
  [/^Only the key owner can rotate it\..*$/, '只有 Key 的负责人能轮换它；紧急情况请直接撤销。'],
  [/^This key was issued by an older version and cannot be recovered$/, '这个 Key 由旧版本签发，无法找回，请重新签发。'],
  [/^API key has expired$/, '密钥已过期，请轮换或重新签发。'],
  [/^Invalid "expiresInDays".*$/, '有效期只能选 30 天、90 天、1 年或永不过期。'],
  [/^Host is not allowed\..*$/, '当前访问地址不在允许列表里，请让管理员把它加到 NEXTSTIAN_ALLOWED_HOSTS。'],
  [/^Cross (?:origin|site) request rejected$/, '请求来源不受信任，请从本站地址打开页面后重试。'],
];

/* For these codes only the server's wording says what has to be fixed, so it stays as a detail. */
const DETAILED_CODES = new Set(['bad_request', 'invalid_content']);

export interface ApiErrorBody {
  error?: string;
  message?: string;
  currentVersion?: number;
  reasons?: string[];
  blockEditor?: string;
  spacesWithoutPaths?: string[];
}

/** The Chinese sentence for a refused request. The API and MCP keep answering in English. */
export function apiErrorMessage(status: number, body: ApiErrorBody): string {
  if (body.error === 'version_conflict') {
    return `内容刚刚被别人改过，这次操作没有生效${body.currentVersion ? `（现在是 v${body.currentVersion}）` : ''}。请刷新后重试。`;
  }
  const raw = typeof body.message === 'string' ? body.message.trim() : '';
  if (/^[\u4e00-\u9fff]/.test(raw)) return raw;
  if (body.spacesWithoutPaths?.length) {
    const examples = body.spacesWithoutPaths.map((slug) => `${slug}/*`).join(', ');
    return `路径前缀没有覆盖 ${body.spacesWithoutPaths.join('、')}，这把 Key 读不到其中任何页面。填 * 放行所选空间的全部路径，或追加 ${examples}。`;
  }
  const known = SERVER_MESSAGES.find(([pattern]) => pattern.test(raw));
  if (known) return raw.replace(known[0], known[1]);
  const code = body.error ?? '';
  if (Object.hasOwn(CODE_MESSAGES, code)) {
    return raw && DETAILED_CODES.has(code) ? `${CODE_MESSAGES[code]}（详情：${raw}）` : CODE_MESSAGES[code];
  }
  if (status >= 500) return CODE_MESSAGES.internal_error;
  return STATUS_MESSAGES[status] ?? `请求失败（状态码 ${status}），请稍后重试。`;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(apiErrorMessage(status, body));
  }
}

/** `fetch` rejects in English when no answer arrives, so only `ApiError` text is shown as it is. */
export const loadErrorMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : '网络异常，请检查连接后重试。';

export async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data);
  return data as T;
}

export async function copyText(text: string) {
  await navigator.clipboard.writeText(text);
}

/**
 * Copies text that is still being fetched. Safari only allows a clipboard write started inside the
 * click itself, so the pending value goes into a `ClipboardItem` before anything is awaited.
 */
export async function copyPendingText(pending: Promise<string>) {
  try {
    const blob = pending.then((text) => new Blob([text], { type: 'text/plain' }));
    blob.catch(() => undefined);
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
  } catch {
    await copyText(await pending);
  }
}

export const formatTime = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

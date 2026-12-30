export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: {
      error?: string;
      message?: string;
      currentVersion?: number;
      reasons?: string[];
      blockEditor?: string;
    },
  ) {
    super(
      body.error === 'version_conflict'
        ? `内容刚刚被别人改过，这次操作没有生效${body.currentVersion ? `（现在是 v${body.currentVersion}）` : ''}。请刷新后重试。`
        : (body.message ?? `请求失败 (${status})`),
    );
  }
}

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

export const formatTime = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

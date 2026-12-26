import { DocsError } from '../errors';

function hostnameOf(value: string): string | null {
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function allowedHosts(): string[] {
  const extra = (process.env.NEXTSTIAN_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return ['localhost', '127.0.0.1', '[::1]', ...extra];
}

/**
 * DNS rebinding and cross site protection: the Host must be a known name, and a
 * browser supplied Origin must be the same origin as the request.
 */
export function assertTrustedRequest(headers: Headers) {
  const host = headers.get('host') ?? '';
  const hostname = hostnameOf(host);
  if (!hostname || !allowedHosts().includes(hostname)) {
    throw new DocsError('forbidden', 'Host is not allowed. Add it to NEXTSTIAN_ALLOWED_HOSTS to serve it.');
  }
  const origin = headers.get('origin');
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = '';
    }
    if (originHost !== host.toLowerCase()) throw new DocsError('forbidden', 'Cross origin request rejected');
  }
  if (headers.get('sec-fetch-site') === 'cross-site') {
    throw new DocsError('forbidden', 'Cross site request rejected');
  }
}

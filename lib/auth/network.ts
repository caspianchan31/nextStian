import { DocsError } from '../errors';

function firstHeaderToken(value: string | null): string {
  if (!value) return '';
  return value.split(',')[0]?.trim() ?? '';
}

export function hostnameOf(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeHostPort(host: string, protocol: string): string {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return '';
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    return parsed.host.toLowerCase();
  } catch {
    return trimmed;
  }
}

export function allowedHosts(): string[] {
  const extra = (process.env.NEXTSTIAN_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(['localhost', '127.0.0.1', '[::1]', ...extra]));
}

export function isAllowedHost(host: string): boolean {
  const hostname = hostnameOf(host);
  return Boolean(hostname && allowedHosts().includes(hostname));
}

export function getEffectiveHost(headers: Headers): string {
  const forwardedHost = firstHeaderToken(headers.get('x-forwarded-host'));
  if (forwardedHost) return forwardedHost;
  return firstHeaderToken(headers.get('host'));
}

export function isHttpsRequest(headers?: Headers, requestUrl?: string): boolean {
  const forwardedProto = headers ? firstHeaderToken(headers.get('x-forwarded-proto')).toLowerCase() : '';
  if (forwardedProto === 'https') return true;
  if (forwardedProto === 'http') return false;

  if (requestUrl) {
    try {
      if (new URL(requestUrl).protocol === 'https:') return true;
    } catch {
      // ignore invalid URL
    }
  }

  const configuredUrl = process.env.BETTER_AUTH_URL?.trim();
  if (configuredUrl) {
    try {
      const parsed = new URL(configuredUrl);
      if (parsed.protocol === 'https:') {
        if (!headers) return true;
        const effectiveHost = getEffectiveHost(headers);
        if (!effectiveHost) return true;
        return normalizeHostPort(effectiveHost, 'https:') === parsed.host.toLowerCase();
      }
    } catch {
      // ignore invalid BETTER_AUTH_URL
    }
  }

  return false;
}

export function resolveRequestOrigin(headers?: Headers, requestUrl?: string): string | null {
  if (headers) {
    const effectiveHost = getEffectiveHost(headers);
    if (effectiveHost && isAllowedHost(effectiveHost)) {
      const proto = isHttpsRequest(headers, requestUrl) ? 'https:' : 'http:';
      return `${proto}//${normalizeHostPort(effectiveHost, proto)}`;
    }
  }

  if (requestUrl) {
    try {
      const parsed = new URL(requestUrl);
      if (isAllowedHost(parsed.host)) {
        const proto = isHttpsRequest(headers, requestUrl) ? 'https:' : parsed.protocol;
        return `${proto}//${normalizeHostPort(parsed.host, proto)}`;
      }
    } catch {
      // ignore invalid URL
    }
  }

  const configuredUrl = process.env.BETTER_AUTH_URL?.trim();
  if (configuredUrl) {
    try {
      return new URL(configuredUrl).origin;
    } catch {
      // ignore invalid URL
    }
  }

  return null;
}

/** Returns the administrator-configured public origin when one is available. */
export function resolveConfiguredOrigin(): string | null {
  const configuredUrl = process.env.BETTER_AUTH_URL?.trim();
  if (!configuredUrl) return null;
  try {
    return new URL(configuredUrl).origin;
  } catch {
    return null;
  }
}

export function getTrustedOrigins(headers?: Headers, requestUrl?: string): string[] {
  const origins = new Set<string>();

  const configuredUrl = process.env.BETTER_AUTH_URL?.trim();
  if (configuredUrl) {
    try {
      origins.add(new URL(configuredUrl).origin);
    } catch {
      // ignore invalid URL
    }
  }

  const requestOrigin = resolveRequestOrigin(headers, requestUrl);
  if (requestOrigin) origins.add(requestOrigin);

  for (const host of allowedHosts()) {
    origins.add(`http://${host}`);
    origins.add(`https://${host}`);
  }
  origins.add('http://localhost:3000');
  origins.add('http://127.0.0.1:3000');

  return Array.from(origins);
}

/**
 * DNS rebinding and cross-site protection: Host (and X-Forwarded-Host when present)
 * must be allowed, and any browser-supplied Origin must match the effective origin.
 */
export function assertTrustedRequest(headers: Headers) {
  const host = firstHeaderToken(headers.get('host'));
  if (!isAllowedHost(host)) {
    throw new DocsError('forbidden', 'Host is not allowed. Add it to NEXTSTIAN_ALLOWED_HOSTS to serve it.');
  }

  const forwardedHost = firstHeaderToken(headers.get('x-forwarded-host'));
  if (forwardedHost && !isAllowedHost(forwardedHost)) {
    throw new DocsError(
      'forbidden',
      'Forwarded host is not allowed. Add it to NEXTSTIAN_ALLOWED_HOSTS to serve it.',
    );
  }

  const effectiveHost = forwardedHost || host;
  const origin = headers.get('origin');
  if (origin) {
    let parsedOrigin: URL | null = null;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      parsedOrigin = null;
    }
    if (!parsedOrigin || (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')) {
      throw new DocsError('forbidden', 'Cross origin request rejected');
    }
    const originHost = parsedOrigin.host.toLowerCase();
    const expectedEffective = normalizeHostPort(effectiveHost, parsedOrigin.protocol);
    const expectedDirect = normalizeHostPort(host, parsedOrigin.protocol);
    if (originHost !== expectedEffective && originHost !== expectedDirect) {
      throw new DocsError('forbidden', 'Cross origin request rejected');
    }
  }

  if (headers.get('sec-fetch-site') === 'cross-site') {
    throw new DocsError('forbidden', 'Cross site request rejected');
  }
}

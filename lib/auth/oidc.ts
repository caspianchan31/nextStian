export interface OidcConfig {
  providerId: string;
  name: string;
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  autoProvision: boolean;
  groupsClaim: string;
}

function readBoolean(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true' || value?.trim() === '1';
}

/** Reads one administrator-configured OIDC provider without exposing its secret. */
export function getOidcConfig(): OidcConfig | null {
  const discoveryUrl = process.env.NEXTSTIAN_OIDC_DISCOVERY_URL?.trim() ?? '';
  const clientId = process.env.NEXTSTIAN_OIDC_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.NEXTSTIAN_OIDC_CLIENT_SECRET?.trim() ?? '';
  if (!discoveryUrl && !clientId && !clientSecret) return null;
  if (!discoveryUrl || !clientId || !clientSecret) {
    throw new Error(
      'NEXTSTIAN_OIDC_DISCOVERY_URL, NEXTSTIAN_OIDC_CLIENT_ID and NEXTSTIAN_OIDC_CLIENT_SECRET must be set together',
    );
  }
  const parsed = new URL(discoveryUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('NEXTSTIAN_OIDC_DISCOVERY_URL must use HTTPS');
  }
  const providerId = process.env.NEXTSTIAN_OIDC_PROVIDER_ID?.trim() || 'oidc';
  if (!/^[a-z][a-z0-9_-]{1,31}$/i.test(providerId)) {
    throw new Error('NEXTSTIAN_OIDC_PROVIDER_ID must be 2 to 32 letters, numbers, underscores, or hyphens');
  }
  const scopes = (process.env.NEXTSTIAN_OIDC_SCOPES?.trim() || 'openid,profile,email')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean);
  return {
    providerId,
    name: process.env.NEXTSTIAN_OIDC_NAME?.trim() || '团队单点登录',
    discoveryUrl,
    clientId,
    clientSecret,
    scopes: [...new Set(scopes)],
    autoProvision: readBoolean(process.env.NEXTSTIAN_OIDC_AUTO_PROVISION),
    groupsClaim: process.env.NEXTSTIAN_OIDC_GROUPS_CLAIM?.trim() || 'groups',
  };
}


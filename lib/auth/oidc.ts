export interface OidcConfig {
  providerId: string;
  name: string;
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  autoProvision: boolean;
  groupsClaim: string;
  groupSpaceRoles: Array<{ groupName: string; spaceSlug: string; role: 'admin' | 'editor' | 'viewer' }>;
}

function readBoolean(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true' || value?.trim() === '1';
}

export function parseGroupSpaceRoles(value: string | undefined): OidcConfig['groupSpaceRoles'] {
  const raw = value?.trim() ?? '';
  if (!raw) return [];
  const result: OidcConfig['groupSpaceRoles'] = [];
  for (const entry of raw.split(',')) {
    const [groupName, target] = entry.split('=', 2).map((item) => item.trim());
    const [spaceSlug, role] = (target ?? '').split(':', 2).map((item) => item.trim());
    if (!groupName || !spaceSlug || !role || !['admin', 'editor', 'viewer'].includes(role)) {
      throw new Error(
        'NEXTSTIAN_OIDC_GROUP_SPACE_ROLES must use group=space:viewer|editor|admin entries separated by commas',
      );
    }
    if ([groupName, spaceSlug].some((item) => item.includes('\0') || item.length > 160)) {
      throw new Error('NEXTSTIAN_OIDC_GROUP_SPACE_ROLES contains an invalid group or space slug');
    }
    result.push({ groupName, spaceSlug, role: role as 'admin' | 'editor' | 'viewer' });
  }
  return result;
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
  // Keep the client-facing provider ID stable so the login page and callback URL
  // remain compatible across deployments.
  const providerId = 'oidc';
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
    groupSpaceRoles: parseGroupSpaceRoles(process.env.NEXTSTIAN_OIDC_GROUP_SPACE_ROLES),
  };
}


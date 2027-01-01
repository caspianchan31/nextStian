/** Fixed request labels. Paths carry tokens and page titles, so never label with them. */
export const HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const ROUTE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['/_next', 'static'],
  ['/api/mcp', 'api_mcp'],
  ['/api/oauth', 'oauth'],
  ['/.well-known', 'oauth'],
  ['/device', 'oauth'],
  ['/api/auth', 'api_auth'],
  ['/api/admin/metrics', 'api_metrics'],
  ['/api/admin', 'api_admin'],
  ['/api/v1', 'api_v1'],
  ['/api/search', 'api_search'],
  ['/api/health', 'api_health'],
  ['/api/spaces', 'api_assets'],
  ['/api/assets', 'api_assets'],
  ['/api', 'api_other'],
  ['/llms.txt', 'llms'],
  ['/llms-full.txt', 'llms'],
  ['/llms.mdx', 'llms'],
  ['/docs.md', 'llms'],
  ['/docs', 'docs'],
];

export const ROUTE_GROUPS: ReadonlySet<string> = new Set([...ROUTE_PREFIXES.map(([, group]) => group), 'page_other']);

/** Maps a request URL to a fixed route group. */
export function routeGroup(url: string): string {
  const path = url.split('?', 1)[0];
  if (path.startsWith('/docs/') && path.endsWith('.md')) return 'llms';
  const match = ROUTE_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return match ? match[1] : 'page_other';
}

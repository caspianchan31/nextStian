export const PLATFORM_API_VERSION = '1';
export const PLATFORM_RELEASE = '2.11.0';

/**
 * Stable capability names exposed to clients that want to adapt to a self-hosted
 * NextStian instance without scraping the UI or guessing the deployed version.
 */
export const PLATFORM_CAPABILITIES = [
  'pages',
  'page_hierarchy',
  'page_acl',
  'revisions',
  'assets',
  'search',
  'webhooks',
  'webhook_outbox',
  'mcp',
  'import_export',
  'audit',
  'session_management',
  'oidc_pkce',
  'oauth_api_authorization',
  'stable_api',
  'page_actions',
  'webhook_envelope_v1',
  'collaboration_review',
  'access_governance',
  'database_views',
  'direct_write_allowlist',
] as const;

export type PlatformCapability = (typeof PLATFORM_CAPABILITIES)[number];

export const PLATFORM_MIGRATIONS = [
  '0000_sloppy_domino',
  '0001_graceful_scourge',
  '0002_silly_silver_sable',
  '0003_bitter_sinister_six',
  '0004_legal_nuke',
  '0005_page_permissions',
  '0006_page_hierarchy',
  '0007_asset_page_links',
  '0008_audit_events',
  '0009_oidc_group_memberships',
  '0010_webhook_outbox',
  '0011_oauth_api_authorization',
  '0012_document_redirects',
  '0013_search_index',
  '0014_collaboration',
  '0015_api_key_recovery',
  '0016_governance',
  '0017_block_editor',
  '0018_invitation_space_role',
  '0019_asset_safety',
  '0020_block_editor_default',
  '0021_oauth_grants',
  '0022_document_links',
  '0023_database_views',
  '0024_database_view_positions',
  '0025_revision_participants',
  '0026_proposal_assets',
  '0027_oauth_device_codes',
  '0028_asset_page_purged',
  '0029_api_key_expiry',
  '0030_direct_write_allowlist',
] as const;

export function platformContractPayload(origin: string) {
  return {
    platform: 'nextstian',
    release: PLATFORM_RELEASE,
    apiVersion: PLATFORM_API_VERSION,
    capabilities: [...PLATFORM_CAPABILITIES],
    migrations: [...PLATFORM_MIGRATIONS],
    endpoints: {
      pages: `${origin}/api/v1/pages`,
      search: `${origin}/api/search`,
      mcp: `${origin}/api/mcp`,
      health: `${origin}/api/health/ready`,
    },
  } as const;
}


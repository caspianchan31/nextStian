import { afterEach, describe, expect, it } from 'vitest';
import { getOidcConfig } from '@/lib/auth/oidc';

const KEYS = [
  'NEXTSTIAN_OIDC_DISCOVERY_URL',
  'NEXTSTIAN_OIDC_CLIENT_ID',
  'NEXTSTIAN_OIDC_CLIENT_SECRET',
  'NEXTSTIAN_OIDC_PROVIDER_ID',
  'NEXTSTIAN_OIDC_SCOPES',
  'NEXTSTIAN_OIDC_AUTO_PROVISION',
  'NEXTSTIAN_OIDC_GROUPS_CLAIM',
  'NEXTSTIAN_OIDC_GROUP_SPACE_ROLES',
] as const;
const saved = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const key of KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
}

describe('v0.8 OIDC configuration', () => {
  it('is disabled by default and accepts an HTTPS discovery profile', () => {
    setEnv({});
    expect(getOidcConfig()).toBeNull();
    setEnv({
      NEXTSTIAN_OIDC_DISCOVERY_URL: 'https://id.example.com/.well-known/openid-configuration',
      NEXTSTIAN_OIDC_CLIENT_ID: 'nextstian',
      NEXTSTIAN_OIDC_CLIENT_SECRET: 'secret',
      NEXTSTIAN_OIDC_SCOPES: 'openid, profile, email, profile',
      NEXTSTIAN_OIDC_AUTO_PROVISION: '1',
      NEXTSTIAN_OIDC_GROUP_SPACE_ROLES: 'engineering=docs:editor,readers=handbook:viewer',
    });
    expect(getOidcConfig()).toMatchObject({
      providerId: 'oidc',
      autoProvision: true,
      scopes: ['openid', 'profile', 'email'],
      groupsClaim: 'groups',
      groupSpaceRoles: [
        { groupName: 'engineering', spaceSlug: 'docs', role: 'editor' },
        { groupName: 'readers', spaceSlug: 'handbook', role: 'viewer' },
      ],
    });
  });

  it('rejects partial and insecure administrator configuration', () => {
    setEnv({ NEXTSTIAN_OIDC_CLIENT_ID: 'nextstian' });
    expect(() => getOidcConfig()).toThrow(/must be set together/);
    setEnv({
      NEXTSTIAN_OIDC_DISCOVERY_URL: 'http://id.example.com/.well-known/openid-configuration',
      NEXTSTIAN_OIDC_CLIENT_ID: 'nextstian',
      NEXTSTIAN_OIDC_CLIENT_SECRET: 'secret',
    });
    expect(() => getOidcConfig()).toThrow(/HTTPS/);
    setEnv({
      NEXTSTIAN_OIDC_DISCOVERY_URL: 'https://id.example.com/.well-known/openid-configuration',
      NEXTSTIAN_OIDC_CLIENT_ID: 'nextstian',
      NEXTSTIAN_OIDC_CLIENT_SECRET: 'secret',
      NEXTSTIAN_OIDC_GROUP_SPACE_ROLES: 'engineering=docs:owner',
    });
    expect(() => getOidcConfig()).toThrow(/GROUP_SPACE_ROLES/);
  });
});


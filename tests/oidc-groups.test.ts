import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, resetDbForTests, schema } from '@/lib/db';
import { extractOidcGroups, syncOidcGroupMemberships } from '@/lib/auth/oidc-groups';

describe('OIDC group to space role mapping', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('normalizes claims and grants then revokes mapped memberships', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await db.insert(schema.user).values({ id: 'oidc-groups-user', name: 'OIDC', email: 'oidc-groups@example.com' });
    const config = {
      providerId: 'oidc', name: 'OIDC', discoveryUrl: 'https://id.example.com', clientId: 'id', clientSecret: 'secret',
      scopes: ['openid'], autoProvision: true, groupsClaim: 'groups',
      groupSpaceRoles: [{ groupName: 'engineering', spaceSlug: 'main', role: 'editor' as const }],
    };
    expect(extractOidcGroups([' engineering ', 'engineering', 'readers'])).toEqual(['engineering', 'readers']);
    await syncOidcGroupMemberships(db, 'oidc-groups-user', ['engineering'], config);
    const [granted] = await db.select().from(schema.spaceMembers).where(and(eq(schema.spaceMembers.spaceId, 'space_main'), eq(schema.spaceMembers.userId, 'oidc-groups-user')));
    expect(granted?.role).toBe('editor');
    await syncOidcGroupMemberships(db, 'oidc-groups-user', [], config);
    expect(await db.select().from(schema.oidcGroupMemberships).where(eq(schema.oidcGroupMemberships.userId, 'oidc-groups-user'))).toHaveLength(0);
    expect(await db.select().from(schema.spaceMembers).where(eq(schema.spaceMembers.userId, 'oidc-groups-user'))).toHaveLength(0);
  });

  it('does not remove a manual membership when the mapped grant disappears', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await db.insert(schema.user).values({ id: 'oidc-manual-user', name: 'OIDC', email: 'oidc-manual@example.com' });
    const config = {
      providerId: 'oidc', name: 'OIDC', discoveryUrl: 'https://id.example.com', clientId: 'id', clientSecret: 'secret',
      scopes: ['openid'], autoProvision: true, groupsClaim: 'groups',
      groupSpaceRoles: [{ groupName: 'engineering', spaceSlug: 'main', role: 'editor' as const }],
    };
    await db.insert(schema.spaceMembers).values({ spaceId: 'space_main', userId: 'oidc-manual-user', role: 'editor' });
    await syncOidcGroupMemberships(db, 'oidc-manual-user', ['engineering'], config);
    await syncOidcGroupMemberships(db, 'oidc-manual-user', [], config);
    const [member] = await db.select().from(schema.spaceMembers).where(eq(schema.spaceMembers.userId, 'oidc-manual-user'));
    expect(member?.role).toBe('editor');
  });
});

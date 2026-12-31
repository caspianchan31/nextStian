import { afterAll, describe, expect, it } from 'vitest';
import { issueKey, updateKey, verifyToken } from '@/lib/auth/keys';
import { createUserPrincipal, isPathAllowedInSpace } from '@/lib/auth/types';
import { editablePathPrefixes, spacesWithoutPaths, toggleSpacePrefixes } from '@/lib/client/key-paths';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';

describe('key form path prefixes', () => {
  it('shows * again when a saved key reaches all of each of its spaces', () => {
    expect(editablePathPrefixes(['main', 'engineering-wiki'], ['main', 'engineering-wiki'])).toBe('*');
    expect(editablePathPrefixes(['main'], ['main'])).toBe('*');
  });

  it('keeps real restrictions, naming the space they belong to', () => {
    expect(editablePathPrefixes(['mcp'], ['main'])).toBe('main/mcp/*');
    expect(editablePathPrefixes(['main/main'], ['main'])).toBe('main/main/*');
    expect(editablePathPrefixes(['guides/specs'], ['guides'])).toBe('guides/specs/*');
    expect(editablePathPrefixes(['main', 'design/specs'], ['main', 'design'])).toBe('main/*, design/specs/*');
  });

  it('gives a newly checked space its paths without widening the others', () => {
    expect(toggleSpacePrefixes('*', ['main'], 'hedgly', true)).toBe('*');
    expect(toggleSpacePrefixes('main/*, wiki/*', ['main', 'wiki'], 'hedgly', true)).toBe('main/*, wiki/*, hedgly/*');
    expect(toggleSpacePrefixes('mcp/*', ['main'], 'hedgly', true)).toBe('main/mcp/*, hedgly/*');
    expect(toggleSpacePrefixes('hedgly/specs/*', ['main'], 'hedgly', true)).toBe('hedgly/specs/*');
  });

  it('drops the entries of an unchecked space', () => {
    expect(toggleSpacePrefixes('main/*, hedgly/specs/*', ['main', 'hedgly'], 'hedgly', false)).toBe('main/*');
    expect(toggleSpacePrefixes('*', ['main', 'hedgly'], 'hedgly', false)).toBe('*');
  });

  it('names the selected spaces that no entry covers', () => {
    expect(spacesWithoutPaths('main/*, wiki/*', ['main', 'wiki', 'hedgly'])).toEqual(['hedgly']);
    expect(spacesWithoutPaths('*', ['main', 'hedgly'])).toEqual([]);
    expect(spacesWithoutPaths('mcp/*', ['main'])).toEqual([]);
  });
});

describe('editing a saved key', () => {
  afterAll(() => closeDb());

  it('lets a key issued for * read a space added later', async () => {
    await resetDbForTests({ dataDir: 'memory://' });
    const db = await ensureDbReady();
    const owner = createUserPrincipal({ id: 'paths-owner', email: 'paths@example.com', name: 'Owner', role: 'owner' });
    await db
      .insert(schema.user)
      .values({ id: owner.userId, name: owner.name, email: owner.email, emailVerified: true, role: owner.role });
    await db.insert(schema.spaces).values([
      { id: 'space_wiki', slug: 'wiki', name: 'Wiki' },
      { id: 'space_hedgly', slug: 'hedgly', name: 'Hedgly' },
    ]);

    const input = { name: 'agent', scopes: ['read'], spaceIds: [DEFAULT_SPACE_ID, 'space_wiki'] };
    const issued = await issueKey(owner, { ...input, pathPrefixes: ['*'] });
    const spaceIds = [...input.spaceIds, 'space_hedgly'];
    const save = (pathPrefixes: string[]) => updateKey(owner, { ...input, id: issued.key.id, spaceIds, pathPrefixes });

    const listed = issued.key.pathPrefixes.map((prefix) => `${prefix}/*`);
    await expect(save(listed)).rejects.toMatchObject({
      details: { spacesWithoutPaths: spacesWithoutPaths(listed.join(', '), ['main', 'wiki', 'hedgly']) },
    });

    const field = editablePathPrefixes(issued.key.pathPrefixes, issued.key.spaceSlugs!);
    await save([toggleSpacePrefixes(field, issued.key.spaceSlugs!, 'hedgly', true)]);
    expect(isPathAllowedInSpace((await verifyToken(issued.token))!, 'space_hedgly', '工作事项.mdx')).toBe(true);
  });
});

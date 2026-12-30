import { describe, expect, it } from 'vitest';
import { buildPlaygroundTemplate, realPageWriteTargets } from '@/components/playground';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';

describe('playground write tools', () => {
  it('default every page or tree write to sandbox/ so no confirmation is needed', () => {
    for (const { name } of TOOL_CATALOG) {
      const template = buildPlaygroundTemplate(name, undefined, 'main');
      expect(realPageWriteTargets(name, template), name).toEqual([]);
    }
    expect(buildPlaygroundTemplate('replace_doc', undefined, 'main')).toMatchObject({ path: 'sandbox/hello.mdx' });
  });

  it('lists the real pages a call would change', () => {
    const page = { path: 'mcp/overview.mdx', url: '/docs/main/mcp/overview', version: 3 };
    for (const name of ['replace_doc', 'patch_section', 'update_frontmatter', 'restore_revision'] as const) {
      expect(realPageWriteTargets(name, buildPlaygroundTemplate(name, page, 'main')), name).toEqual([
        'main / mcp/overview.mdx',
      ]);
    }
    expect(
      realPageWriteTargets('batch_write', {
        space: 'main',
        operations: [{ path: 'sandbox/a.mdx' }, { path: 'mcp/overview.mdx' }, { space: 'team', path: 'plan.mdx' }],
      }),
    ).toEqual(['main / mcp/overview.mdx', 'team / plan.mdx']);
    expect(realPageWriteTargets('move_doc', { space: 'main', from: 'sandbox/a.mdx', to: 'a.mdx' })).toHaveLength(1);
    expect(realPageWriteTargets('reorder_tree', { space: 'main', folder: '', pages: ['...'] })).toHaveLength(1);
  });

  it('asks when the sandbox cannot be established from the arguments', () => {
    for (const args of [
      { path: 'sandbox/hello' },
      { space: 'main' },
      { space: 'main', path: 'sandbox/../index.mdx' },
      { space: 'main', path: 'sandbox-notes/a.mdx' },
      { space: 'main', path: 'sandbox.mdx' },
    ]) {
      expect(realPageWriteTargets('replace_doc', args), JSON.stringify(args)).not.toEqual([]);
    }
    expect(realPageWriteTargets('create_doc', { space: 'main', path: 'sandbox/a', parentId: 'doc_1' })).toHaveLength(1);
    expect(realPageWriteTargets('read_doc', { space: 'main', path: 'index.mdx' })).toEqual([]);
  });
});

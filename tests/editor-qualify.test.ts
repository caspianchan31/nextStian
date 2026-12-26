import { describe, expect, it } from 'vitest';
import { qualifySpaceDocPath } from '@/components/editor';
import { parseSpaceDocPath } from '@/lib/docs/paths';

describe('qualifySpaceDocPath', () => {
  it('unconditionally prefixes paths whose directory matches the space slug', () => {
    expect(qualifySpaceDocPath('guide', 'guide/intro.mdx')).toBe('guide/guide/intro.mdx');
    expect(qualifySpaceDocPath('guide', 'guide/nested/deep.mdx')).toBe('guide/guide/nested/deep.mdx');
    expect(qualifySpaceDocPath('main', 'main/overview.mdx')).toBe('main/main/overview.mdx');
    expect(qualifySpaceDocPath('main', 'main/intro.mdx')).toBe('main/main/intro.mdx');
  });

  it('qualifies regular documents in both custom and default spaces', () => {
    expect(qualifySpaceDocPath('guide', 'intro.mdx')).toBe('guide/intro.mdx');
    expect(qualifySpaceDocPath('main', 'index.mdx')).toBe('main/index.mdx');
    expect(qualifySpaceDocPath('main', 'mcp/overview.mdx')).toBe('main/mcp/overview.mdx');
  });

  it('normalizes leading/trailing slashes and surrounding whitespace', () => {
    expect(qualifySpaceDocPath('guide', '/guide/intro.mdx')).toBe('guide/guide/intro.mdx');
    expect(qualifySpaceDocPath('guide', '///intro.mdx/')).toBe('guide/intro.mdx');
    expect(qualifySpaceDocPath('main', '/main/intro.mdx')).toBe('main/main/intro.mdx');
    expect(qualifySpaceDocPath(' /guide/ ', ' /guide/intro.mdx ')).toBe('guide/guide/intro.mdx');
  });

  it('returns the space slug when relative path is empty or slashes only', () => {
    expect(qualifySpaceDocPath('guide', '')).toBe('guide');
    expect(qualifySpaceDocPath('guide', '///')).toBe('guide');
    expect(qualifySpaceDocPath('main', '   ')).toBe('main');
  });

  it('round-trips accurately through server parseSpaceDocPath without losing same-name directories', () => {
    expect(
      parseSpaceDocPath(qualifySpaceDocPath('guide', 'guide/intro.mdx'), ['guide']),
    ).toEqual({
      spaceSlug: 'guide',
      path: 'guide/intro.mdx',
    });

    expect(
      parseSpaceDocPath(qualifySpaceDocPath('main', 'main/overview.mdx'), ['main']),
    ).toEqual({
      spaceSlug: 'main',
      path: 'main/overview.mdx',
    });

    expect(
      parseSpaceDocPath(qualifySpaceDocPath('guide', 'intro.mdx'), ['guide']),
    ).toEqual({
      spaceSlug: 'guide',
      path: 'intro.mdx',
    });
  });
});

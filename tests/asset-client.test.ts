import { describe, expect, it } from 'vitest';
import { buildAssetCollectionUrl } from '@/lib/client/assets';

describe('client asset page scoping', () => {
  it('keeps the historical space-wide collection URL when no page is active', () => {
    expect(buildAssetCollectionUrl('main')).toBe('/api/spaces/main/assets');
    expect(buildAssetCollectionUrl('main', null)).toBe('/api/spaces/main/assets');
    expect(buildAssetCollectionUrl('team docs')).toBe('/api/spaces/team%20docs/assets');
  });

  it('adds a URL-encoded document filter for a page-scoped drawer', () => {
    expect(buildAssetCollectionUrl('main', 'doc_page/1')).toBe(
      '/api/spaces/main/assets?documentId=doc_page%2F1',
    );
    expect(buildAssetCollectionUrl('main', '  ')).toBe('/api/spaces/main/assets');
  });
});

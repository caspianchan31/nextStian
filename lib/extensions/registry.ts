import { installed } from './installed';
import type { Extensions, SearchProvider } from './types';

let override: Extensions | null = null;

export function getExtensions(): Extensions {
  return override ?? installed;
}

export function getSearchProvider(): SearchProvider | undefined {
  return getExtensions().searchProvider;
}

/** Replaces the installed extensions. Pass `null` to restore them. */
export function setExtensionsForTests(extensions: Partial<Extensions> | null): void {
  override = extensions && { webhookSinks: [], pageActions: [], ...extensions };
}

/**
 * Retrieval adapter. PostgreSQL full-text search (the CJK bigram index) always runs. A vector
 * provider may add candidates when `NEXTSTIAN_SEARCH_VECTOR=pgvector` is set; without one, or
 * when it fails, search stays native. NextStian ships no provider, installs no extension and
 * sends no content anywhere.
 */
import { sanitizeDbErrorMessage } from '../db';

export interface VectorProvider {
  name: string;
  /**
   * Page IDs from these spaces, best first. The result is only a suggestion: every ID goes
   * through the same space, path, page-permission and freshness filters as the native ones.
   * A provider that sends page content or queries to another service must be something the
   * operator chose explicitly.
   */
  search(input: { query: string; spaceIds: readonly string[]; limit: number }): Promise<readonly string[]>;
}

export type VectorFallback = 'disabled' | 'no_provider' | 'provider_error';

const VECTOR_LIMIT = 50;
const RRF_K = 60;

const state = globalThis as typeof globalThis & {
  __nextstianVector?: { provider?: VectorProvider; failed?: boolean };
};
const registry = () => (state.__nextstianVector ??= {});

export function registerVectorProvider(provider: VectorProvider | undefined): void {
  state.__nextstianVector = { provider };
}

const vectorRequested = () => process.env.NEXTSTIAN_SEARCH_VECTOR?.trim().toLowerCase() === 'pgvector';

export function getRetrievalStatus(): {
  mode: 'native' | 'hybrid';
  vector: { provider: string | null; fallback: VectorFallback | null };
} {
  const { provider, failed } = registry();
  const fallback = !vectorRequested() ? 'disabled' : !provider ? 'no_provider' : failed ? 'provider_error' : null;
  return { mode: fallback ? 'native' : 'hybrid', vector: { provider: provider?.name ?? null, fallback } };
}

/** Empty whenever search should stay native. Never throws. */
export async function vectorCandidates(query: string, spaceIds: readonly string[]): Promise<string[]> {
  const { provider } = registry();
  if (!vectorRequested() || !provider) return [];
  try {
    const ids = await provider.search({ query, spaceIds, limit: VECTOR_LIMIT });
    registry().failed = false;
    return [...new Set(ids)].slice(0, VECTOR_LIMIT);
  } catch (error) {
    registry().failed = true;
    console.error(`[search] vector provider failed, using native search: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    return [];
  }
}

/** Reciprocal rank fusion of two orderings. */
export function fuseRankings(native: readonly string[], vector: readonly string[]): string[] {
  const scores = new Map<string, number>();
  for (const list of [native, vector]) {
    list.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + index + 1)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

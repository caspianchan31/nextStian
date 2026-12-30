import { structure, type StructuredData } from 'fumadocs-core/mdx-plugins/remark-structure';
import { READ_PARSE_BUDGET_MS, withParseBudget } from './parse-budget';

/** What search indexes of a page. A page that cannot be read in time keeps its title and description. */
export function searchStructure(body: string): StructuredData {
  try {
    const { headings, contents } = withParseBudget(READ_PARSE_BUDGET_MS, () => structure(body), `search\n${body}`);
    return { headings, contents };
  } catch {
    return { headings: [], contents: [] };
  }
}

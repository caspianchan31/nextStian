import { and, eq } from 'drizzle-orm';
import { schema, type AppDbOrTx } from '../db';
import { DocsError } from '../errors';
import { changedPropertyKeys, readDatabaseDefinition, rowPropertiesError } from './database-schema';

/**
 * Rejects a write that changes a row's `properties` to values its database does not allow.
 * Every writer calls this with the stored and the new frontmatter, so web, REST, MCP and batch
 * writes share one rule. Pages outside a database only get the shape check in `validate.ts`.
 */
export async function assertRowPropertiesTx(
  db: AppDbOrTx,
  spaceId: string,
  parentId: string | null | undefined,
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown>,
): Promise<void> {
  if (!parentId) return;
  if (changedPropertyKeys(before?.properties, after.properties).length === 0) return;
  const [parent] = await db
    .select({ frontmatter: schema.documents.frontmatter })
    .from(schema.documents)
    .where(and(eq(schema.documents.id, parentId), eq(schema.documents.spaceId, spaceId)))
    .limit(1);
  const definition = readDatabaseDefinition(parent?.frontmatter);
  if (!definition) return;
  const problem = rowPropertiesError(definition, before?.properties, after.properties);
  if (problem) throw new DocsError('invalid_content', `Property ${problem}`);
}

import type { McpServer } from '@modelcontextprotocol/server';
import { observeDuration } from '../metrics/registry';
import { MCP_METHODS, OTHER, PROMPT_NAME_SET, TOOL_NAMES, type Attributes, type McpMethod } from './attributes';
import { withSpan } from './trace';

/** Times a search at its entry point. The query never reaches the span or the metric. */
export async function instrumentSearch<T>(
  surface: 'http' | 'mcp',
  task: () => Promise<T>,
  resultCount: (result: T) => number,
): Promise<T> {
  const started = performance.now();
  let outcome: 'ok' | 'error' = 'error';
  try {
    const result = await withSpan('nextstian.search', { 'nextstian.search.surface': surface }, async (span) => {
      const found = await task();
      span.setAttribute('nextstian.search.result_count', resultCount(found));
      return found;
    });
    outcome = 'ok';
    return result;
  } finally {
    observeDuration('nextstian_search_duration_seconds', { surface, outcome }, (performance.now() - started) / 1000);
  }
}

/** `name` comes from the client, so only names from the fixed catalogs are kept. */
function describeTarget(method: McpMethod, params: unknown): { name: string; attributes: Attributes } {
  const raw = (params as { name?: unknown } | undefined)?.name;
  const known = (names: ReadonlySet<string>) => (typeof raw === 'string' && names.has(raw) ? raw : OTHER);
  if (method === 'tools/call') {
    const name = known(TOOL_NAMES);
    return { name, attributes: { 'mcp.method.name': method, 'gen_ai.tool.name': name } };
  }
  if (method === 'prompts/get') {
    const name = known(PROMPT_NAME_SET);
    return { name, attributes: { 'mcp.method.name': method, 'gen_ai.prompt.name': name } };
  }
  return { name: 'resource', attributes: { 'mcp.method.name': method } };
}

/** Call before other middleware is added so that refused requests are measured too. */
export function instrumentMcpServer(mcp: McpServer): void {
  for (const method of MCP_METHODS) {
    mcp.server.use(method, async (request, context, next) => {
      const { name, attributes } = describeTarget(method, request.params);
      const started = performance.now();
      let outcome: 'ok' | 'error' = 'error';
      try {
        return await withSpan('nextstian.mcp.call', attributes, async (span) => {
          const result = await next(request, context);
          if ((result as { isError?: unknown }).isError === true) span.fail('tool_error');
          else outcome = 'ok';
          return result;
        });
      } finally {
        observeDuration(
          'nextstian_mcp_call_duration_seconds',
          { method, name, outcome },
          (performance.now() - started) / 1000,
        );
      }
    });
  }
}

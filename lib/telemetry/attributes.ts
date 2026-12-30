import { WEBHOOK_EVENTS } from '../auth/types';
import { TOOL_CATALOG } from '../mcp/tool-names';
import { HTTP_METHODS, ROUTE_GROUPS } from '../metrics/routes';

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue>;

/** Value used when a name comes from a caller and is not in the fixed list. */
export const OTHER = '_OTHER';

export const MCP_METHODS = ['tools/call', 'resources/list', 'resources/read', 'prompts/get'] as const;
export type McpMethod = (typeof MCP_METHODS)[number];

export const TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_CATALOG.map((tool) => tool.name));
/** Mirrors `PROMPT_NAMES`, which cannot be imported here without an import cycle through the database. */
export const PROMPT_NAME_SET: ReadonlySet<string> = new Set([
  'review_document',
  'draft_section_patch',
  'summarize_space_overview',
]);

export const ERROR_TYPES: ReadonlySet<string> = new Set([
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'already_exists',
  'has_children',
  'confirmation_required',
  'version_conflict',
  'invalid_content',
  'internal_error',
  'tool_error',
  'protocol_error',
  'exception',
  'network_error',
  'timeout',
  'http_error',
  'delivery_failed',
  'redirect',
  'aborted',
]);

type Rule = (value: AttributeValue) => boolean;

const oneOf = (values: Iterable<string>): Rule => {
  const allowed = new Set(values);
  return (value) => typeof value === 'string' && allowed.has(value);
};

const integer =
  (min: number, max: number): Rule =>
  (value) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** The only span attributes that can ever leave the process. */
const RULES = new Map<string, Rule>([
  ['http.request.method', oneOf([...HTTP_METHODS, 'OTHER'])],
  ['http.response.status_code', integer(100, 599)],
  ['nextstian.route_group', oneOf(ROUTE_GROUPS)],
  ['nextstian.outcome', oneOf(['ok', 'error'])],
  ['error.type', oneOf([...ERROR_TYPES, OTHER])],
  ['db.system.name', oneOf(['postgresql'])],
  ['nextstian.db.driver', oneOf(['postgres', 'pglite'])],
  ['nextstian.search.surface', oneOf(['http', 'mcp'])],
  ['nextstian.search.result_count', integer(0, Number.MAX_SAFE_INTEGER)],
  ['mcp.method.name', oneOf(MCP_METHODS)],
  ['gen_ai.tool.name', oneOf([...TOOL_NAMES, OTHER])],
  ['gen_ai.prompt.name', oneOf([...PROMPT_NAME_SET, OTHER])],
  ['nextstian.webhook.event', oneOf([...WEBHOOK_EVENTS, 'webhook.ping'])],
]);

export function isAllowedAttribute(key: string, value: AttributeValue): boolean {
  return RULES.get(key)?.(value) ?? false;
}

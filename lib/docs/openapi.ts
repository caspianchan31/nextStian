import { parse as parseYaml } from 'yaml';
import { DocsError } from '../errors';

export const MAX_OPENAPI_BLOCK_BYTES = 64 * 1024;
export const MAX_OPENAPI_BLOCKS_PER_DOC = 10;
export const MAX_OPENAPI_OPERATIONS = 100;
export const MAX_OPENAPI_REF_DEPTH = 16;
export const MAX_OPENAPI_ALIAS_COUNT = 25;
export const MAX_OPENAPI_SCHEMA_NODES = 32768;
export const MAX_OPENAPI_SCHEMA_BRANCHES = MAX_OPENAPI_SCHEMA_NODES;
export const MAX_OPENAPI_OUTPUT_BYTES = 1024 * 1024;
export const MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_OPENAPI_RESPONSES_PER_OPERATION = 50;
export const MAX_OPENAPI_SERVERS = 20;
/** Hard limits for the amount of work the renderer can materialize. */
export const MAX_OPENAPI_PARAMETERS_PER_OPERATION = 100;
export const MAX_OPENAPI_DOCUMENT_LINES = 20_000;
export const MAX_OPENAPI_PATH_LENGTH = 8_192;
export const MAX_OPENAPI_DOCUMENT_ROWS = MAX_OPENAPI_SCHEMA_NODES;
/** Approximate server-rendered HTML per document; the browser renders whatever does not fit. */
export const MAX_OPENAPI_SERVER_HTML_BYTES = 4 * 1024 * 1024;

/* Markup overhead per rendered item, rounded from the class lists in `openapi-block.tsx`. */
const CARD_HTML_BYTES = 2500;
const ROW_HTML_BYTES = 600;
const ITEM_HTML_BYTES = 200;

const MAX_REF_RESOLUTIONS = 2000;
const MAX_SCHEMA_FIELDS = 80;
const MAX_SYNTH_DEPTH = 6;

const HTTP_METHODS = [
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'trace',
] as const;

export type HttpMethod = Uppercase<(typeof HTTP_METHODS)[number]>;

export interface NormalizedOpenApiServer {
  url: string;
  description?: string;
}

export interface NormalizedOpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required: boolean;
  type: string;
  description?: string;
  example?: string;
  defaultValue?: string;
  enumValues?: string[];
}

export interface NormalizedSchemaField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  example?: string;
  defaultValue?: string;
  enumValues?: string[];
}

export interface NormalizedOpenApiRequestBody {
  required: boolean;
  description?: string;
  contentType: string;
  fields: NormalizedSchemaField[];
  exampleJson: string | null;
}

export interface NormalizedOpenApiResponse {
  status: string;
  statusText: string;
  description?: string;
  contentType?: string;
  fields: NormalizedSchemaField[];
  exampleJson: string | null;
}

export interface NormalizedOpenApiOperation {
  id: string;
  method: HttpMethod;
  path: string;
  summary?: string;
  description?: string;
  operationId?: string;
  tags: string[];
  deprecated: boolean;
  parameters: NormalizedOpenApiParameter[];
  requestBody: NormalizedOpenApiRequestBody | null;
  responses: NormalizedOpenApiResponse[];
  curl: string;
  /** True when the curl base URL follows the document-level server picker. */
  serverSelectable?: boolean;
}

export interface NormalizedOpenApiSpec {
  specVersion: string;
  info: {
    title: string;
    version?: string;
    description?: string;
    termsOfService?: string;
    contactUrl?: string;
    licenseName?: string;
    licenseUrl?: string;
  };
  servers: NormalizedOpenApiServer[];
  externalDocs?: {
    url: string;
    description?: string;
  };
  operations: NormalizedOpenApiOperation[];
}

const HTTP_STATUS_TEXT: Record<string, string> = {
  '200': 'OK',
  '201': 'Created',
  '202': 'Accepted',
  '204': 'No Content',
  '301': 'Moved Permanently',
  '302': 'Found',
  '304': 'Not Modified',
  '400': 'Bad Request',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Not Found',
  '405': 'Method Not Allowed',
  '409': 'Conflict',
  '410': 'Gone',
  '413': 'Payload Too Large',
  '422': 'Unprocessable Entity',
  '429': 'Too Many Requests',
  '500': 'Internal Server Error',
  '502': 'Bad Gateway',
  '503': 'Service Unavailable',
  '504': 'Gateway Timeout',
  default: 'Default',
};

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const textEncoder = new TextEncoder();

/**
 * Same result as `new TextEncoder().encode(value).byteLength`, without allocating. Output accounting
 * calls this for every string and character of a specification, and this module also runs in browsers.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validates OpenAPI URLs (`servers[].url`, `externalDocs.url`, `info.*.url`).
 * Allows relative paths (e.g. `/api/v1`) and `http:` / `https:` URLs only.
 * Strictly blocks `javascript:`, `data:`, `vbscript:`, `file:`, protocol-relative `//`, and control chars.
 */
export function isSafeOpenApiUrl(url: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(url)) return false;
  const compact = url.replace(/[\u0000-\u0020]+/g, '');
  if (!compact) return false;
  if (compact.startsWith('//') || compact.startsWith('/\\') || compact.startsWith('\\')) {
    return false;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  return scheme === undefined || scheme === 'http' || scheme === 'https';
}

function assertSafeOpenApiUrl(url: string, label: string): string {
  const trimmed = url.trim();
  if (!isSafeOpenApiUrl(trimmed)) {
    throw new DocsError(
      'invalid_content',
      `Unsafe URL protocol in OpenAPI ${label}: "${trimmed.slice(0, 80)}"`,
      { reason: 'security' },
    );
  }
  return trimmed;
}

/** Recursively scans the parsed document to block any external or malformed `$ref`. */
function assertNoExternalRefs(root: unknown): void {
  const visited = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > 48 || node === null || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const record = node as Record<string, unknown>;
    if (Object.hasOwn(record, '$ref')) {
      const ref = record.$ref;
      if (typeof ref !== 'string' || !ref.startsWith('#/')) {
        throw new DocsError(
          'invalid_content',
          `External or unsupported $ref "${String(ref).slice(0, 100)}" is blocked; only local "#/" references are permitted`,
          { reason: 'security' },
        );
      }
    }

    for (const value of Object.values(record)) {
      walk(value, depth + 1);
    }
  };

  walk(root, 0);
}

/** Reject actual YAML alias cycles before any normalization traversals run. */
function assertNoCyclicYaml(root: unknown): void {
  // Use an explicit DFS stack so deeply nested input cannot overflow the JS
  // call stack before the normal document-line limit is reached.
  const visited = new WeakSet<object>();
  const active = new WeakSet<object>();
  const stack: Array<{ node: unknown; exiting: boolean }> = [{ node: root, exiting: false }];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const node = entry.node;
    if (node === null || typeof node !== 'object') continue;
    if (entry.exiting) {
      active.delete(node);
      continue;
    }
    if (active.has(node)) {
      throw new DocsError(
        'invalid_content',
        'Cyclic YAML aliases are not supported in OpenAPI blocks',
        { reason: 'limit' },
      );
    }
    if (visited.has(node)) continue;
    visited.add(node);
    active.add(node);
    stack.push({ node, exiting: true });
    const children = Array.isArray(node)
      ? node
      : Object.values(node as Record<string, unknown>);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: children[index], exiting: false });
    }
  }
}

export interface OpenApiOutputBudget {
  outputBytes: number;
  documentBytes: number;
}

export function createOpenApiOutputBudget(): OpenApiOutputBudget {
  return { outputBytes: 0, documentBytes: 0 };
}

interface RefContext {
  root: Record<string, unknown>;
  resolutions: number;
  schemaNodes: number;
  output: OpenApiOutputBudget;
  rows: number;
  branches: number;
}

function htmlEscapedBytes(value: string): number {
  let bytes = 0;
  for (const character of value) {
    if (character === '&') bytes += 5; // &amp;
    else if (character === '<' || character === '>') bytes += 4; // &lt; / &gt;
    else if (character === '"') bytes += 6; // &quot;
    else if (character === "'") bytes += 6; // &#x27;
    else bytes += outputStringBytes(character);
  }
  return bytes;
}

function consumeOutputRows(ctx: RefContext, count: number): void {
  if (!Number.isFinite(count) || count <= 0) return;
  ctx.rows += count;
  if (ctx.rows > MAX_OPENAPI_DOCUMENT_ROWS) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI document exceeds maximum of ${MAX_OPENAPI_DOCUMENT_ROWS} rendered rows`,
      { reason: 'limit', limit: MAX_OPENAPI_DOCUMENT_ROWS },
    );
  }
}

function consumeSchemaBranches(ctx: RefContext, count: number): void {
  if (!Number.isFinite(count) || count <= 0) return;
  ctx.branches += count;
  if (ctx.branches > MAX_OPENAPI_SCHEMA_BRANCHES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI schema traversal exceeds maximum branch budget of ${MAX_OPENAPI_SCHEMA_BRANCHES}`,
      { reason: 'limit', limit: MAX_OPENAPI_SCHEMA_BRANCHES },
    );
  }
}

function consumeSchemaNode(ctx: RefContext): void {
  ctx.schemaNodes += 1;
  if (ctx.schemaNodes > MAX_OPENAPI_SCHEMA_NODES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI schema traversal exceeds maximum node budget of ${MAX_OPENAPI_SCHEMA_NODES}`,
      { reason: 'limit', limit: MAX_OPENAPI_SCHEMA_NODES },
    );
  }
}

function consumeOutputBytes(ctx: RefContext, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  ensureOutputBytes(ctx, bytes);
  ctx.output.outputBytes += bytes;
  // Numeric estimates represent generated text whose exact characters are not
  // available. They are charged at their UTF-8 size. Callers with the original
  // string use consumeOutputText below for exact HTML escaping.
  ctx.output.documentBytes += bytes;
}

function consumeOutputText(ctx: RefContext, value: string): void {
  const bytes = outputStringBytes(value);
  ensureOutputBytes(ctx, bytes);
  ctx.output.outputBytes += bytes;
  ctx.output.documentBytes += htmlEscapedBytes(value);
  if (ctx.output.documentBytes > MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI document rendered output exceeds maximum byte budget of ${MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES}`,
      { reason: 'limit', limit: MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES },
    );
  }
}

function ensureOutputBytes(ctx: RefContext, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  if (bytes > MAX_OPENAPI_OUTPUT_BYTES - ctx.output.outputBytes) {
    ctx.output.outputBytes = MAX_OPENAPI_OUTPUT_BYTES + 1;
    throw new DocsError(
      'invalid_content',
      `OpenAPI normalized output exceeds maximum byte budget of ${MAX_OPENAPI_OUTPUT_BYTES}`,
      { reason: 'limit', limit: MAX_OPENAPI_OUTPUT_BYTES },
    );
  }
  if (bytes > MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES - ctx.output.documentBytes) {
    ctx.output.documentBytes = MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES + 1;
    throw new DocsError(
      'invalid_content',
      `OpenAPI document rendered output exceeds maximum byte budget of ${MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES}`,
      { reason: 'limit', limit: MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES },
    );
  }
}

function outputStringBytes(value: string): number {
  return utf8ByteLength(value);
}

function reserveOutputString(ctx: RefContext, value: string, charge = true): string {
  ensureOutputBytes(ctx, outputStringBytes(value));
  if (charge) consumeOutputText(ctx, value);
  return value;
}

function reserveOptionalOutputString(ctx: RefContext, value: string | undefined): string | undefined {
  if (value !== undefined) consumeOutputText(ctx, value);
  return value;
}

function countOccurrences(value: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const index = value.indexOf(needle, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + needle.length;
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function estimateJsonStringBytes(value: string): number {
  let bytes = 2;
  for (const character of value) {
    bytes += outputStringBytes(JSON.stringify(character));
    if (bytes > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  return bytes;
}

function lookupJsonPointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref
    .slice(2)
    .split('/')
    .map((part) => {
      const unescaped = part.replace(/~1/g, '/').replace(/~0/g, '~');
      try {
        return decodeURIComponent(unescaped);
      } catch {
        return unescaped;
      }
    });

  let current: unknown = root;
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (!isPlainObject(current) && !Array.isArray(current)) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = current[segment];
    }
  }
  return current;
}

function resolveRefObject(
  node: unknown,
  ctx: RefContext,
  activeRefs: Set<string> = new Set(),
  depth = 0,
): unknown {
  if (!isPlainObject(node)) return node;
  if (!Object.hasOwn(node, '$ref') || typeof node.$ref !== 'string') return node;

  const ref = node.$ref;
  if (!ref.startsWith('#/')) {
    throw new DocsError(
      'invalid_content',
      `External or unsupported $ref "${ref.slice(0, 100)}" is blocked`,
      { reason: 'security' },
    );
  }
  if (depth >= MAX_OPENAPI_REF_DEPTH) {
    return { type: 'object', description: `Max $ref depth (${MAX_OPENAPI_REF_DEPTH}) reached: ${ref}` };
  }
  if (activeRefs.has(ref)) {
    const shortName = ref.split('/').pop() ?? ref;
    return { type: 'object', description: `Circular reference (${shortName})` };
  }
  ctx.resolutions += 1;
  if (ctx.resolutions > MAX_REF_RESOLUTIONS) {
    throw new DocsError(
      'invalid_content',
      'OpenAPI specification exceeds local $ref resolution limit',
      { reason: 'limit' },
    );
  }

  const target = lookupJsonPointer(ctx.root, ref);
  if (!isPlainObject(target)) {
    const shortName = ref.split('/').pop() ?? ref;
    return { type: 'object', description: `Unresolved local reference (${shortName})` };
  }

  const nextActive = new Set(activeRefs);
  nextActive.add(ref);
  const resolvedTarget = resolveRefObject(target, ctx, nextActive, depth + 1);
  if (!isPlainObject(resolvedTarget)) return resolvedTarget;

  // OpenAPI 3.1 allows sibling summary/description alongside $ref.
  const merged: Record<string, unknown> = { ...resolvedTarget };
  if (typeof node.description === 'string' && !merged.description) {
    merged.description = node.description;
  }
  if (typeof node.summary === 'string' && !merged.summary) {
    merged.summary = node.summary;
  }
  return merged;
}

function joinOutputStrings(ctx: RefContext, values: string[], separator: string, charge = true): string {
  const bytes = values.reduce((total, value) => total + outputStringBytes(value), 0) +
    Math.max(0, values.length - 1) * outputStringBytes(separator);
  ensureOutputBytes(ctx, bytes);
  const rendered = values.join(separator);
  if (charge) consumeOutputText(ctx, rendered);
  return rendered;
}

function concatenateOutputStrings(ctx: RefContext, values: string[], charge = true): string {
  const rendered = values.join('');
  if (charge) consumeOutputText(ctx, rendered);
  return rendered;
}

function formatSchemaType(
  rawSchema: unknown,
  ctx: RefContext,
  activeRefs: Set<string>,
  depth: number,
  visitedObjects: Set<object> = new Set(),
  chargeOutput = true,
): string {
  if (!isPlainObject(rawSchema)) return reserveOutputString(ctx, 'any', chargeOutput);
  if (depth > MAX_OPENAPI_REF_DEPTH) return reserveOutputString(ctx, 'object', chargeOutput);
  if (visitedObjects.has(rawSchema)) return reserveOutputString(ctx, 'object', chargeOutput);
  consumeSchemaNode(ctx);

  const refStr =
    typeof rawSchema.$ref === 'string' && rawSchema.$ref.startsWith('#/')
      ? rawSchema.$ref
      : undefined;
  const refName = refStr ? refStr.split('/').pop() : undefined;
  if (refStr && activeRefs.has(refStr)) {
    return reserveOutputString(ctx, refName ?? 'object', chargeOutput);
  }

  const nextActive = refStr ? new Set(activeRefs).add(refStr) : activeRefs;
  const schema = resolveRefObject(rawSchema, ctx, activeRefs, depth);
  if (!isPlainObject(schema)) return reserveOutputString(ctx, 'any', chargeOutput);
  if (schema !== rawSchema && visitedObjects.has(schema)) {
    return reserveOutputString(ctx, refName ?? 'object', chargeOutput);
  }

  const nextVisited = new Set(visitedObjects);
  nextVisited.add(rawSchema);
  nextVisited.add(schema);

  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((item): item is string => typeof item === 'string');
    if (types.length > 0) return joinOutputStrings(ctx, types, ' | ', chargeOutput);
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    consumeSchemaBranches(ctx, Math.min(schema.oneOf.length, 4));
    return joinOutputStrings(ctx, schema.oneOf
      .slice(0, 4)
      .map((branch) => formatSchemaType(branch, ctx, nextActive, depth + 1, nextVisited, false)),
      ' | ',
      chargeOutput,
    );
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    consumeSchemaBranches(ctx, Math.min(schema.anyOf.length, 4));
    return joinOutputStrings(ctx, schema.anyOf
      .slice(0, 4)
      .map((branch) => formatSchemaType(branch, ctx, nextActive, depth + 1, nextVisited, false)),
      ' | ',
      chargeOutput,
    );
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return reserveOutputString(ctx, refName ?? 'object', chargeOutput);
  }

  const baseType = typeof schema.type === 'string' ? schema.type : undefined;
  const format = typeof schema.format === 'string' ? schema.format : undefined;

  if (baseType === 'array') {
    const itemType = schema.items
      ? formatSchemaType(schema.items, ctx, nextActive, depth + 1, nextVisited, false)
      : 'any';
    const label = itemType === 'any' ? 'array' : concatenateOutputStrings(ctx, [itemType, '[]'], false);
    return schema.nullable === true
      ? concatenateOutputStrings(ctx, [label, ' | null'], chargeOutput)
      : reserveOutputString(ctx, label, chargeOutput);
  }

  let label = baseType ?? (isPlainObject(schema.properties) ? 'object' : refName ?? 'any');
  if (format && (label === 'string' || label === 'integer' || label === 'number')) {
    label = concatenateOutputStrings(ctx, [label, '<', format, '>'], false);
  }
  if (schema.nullable === true) {
    label = concatenateOutputStrings(ctx, [label, ' | null'], false);
  }
  return reserveOutputString(ctx, label, chargeOutput);
}

function estimateJsonOutputBytes(
  value: unknown,
  active: Set<object> = new Set(),
  depth = 0,
  pretty = true,
): number | null {
  if (value === null) return 4;
  if (typeof value === 'string') return estimateJsonStringBytes(value);
  if (typeof value === 'number') return 32;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value !== 'object') return 0;
  if (active.has(value)) return null;

  active.add(value);
  let total = Array.isArray(value) ? 2 : 2;
  for (const [key, child] of Object.entries(value)) {
    const childBytes = estimateJsonOutputBytes(child, active, depth + 1, pretty);
    if (childBytes === null) return null;
    total += (Array.isArray(value) ? 0 : 2 + key.length * 6) + childBytes + (pretty ? 8 + depth * 2 : 1);
    if (total > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  active.delete(value);
  return total;
}

function safeJsonStringify(value: unknown, ctx?: RefContext): string | null {
  try {
    if (ctx) {
      const estimatedBytes = estimateJsonOutputBytes(value);
      if (estimatedBytes === null) return null;
      ensureOutputBytes(ctx, estimatedBytes);
    }
    const rendered = JSON.stringify(value, null, 2);
    if (rendered === undefined) return null;
    if (ctx) consumeOutputText(ctx, rendered);
    return rendered;
  } catch {
    return null;
  }
}

function stringifyScalar(value: unknown, ctx?: RefContext): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    if (ctx) consumeOutputText(ctx, value);
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    const rendered = String(value);
    if (ctx) consumeOutputText(ctx, rendered);
    return rendered;
  }
  try {
    const estimatedBytes = estimateJsonOutputBytes(value, new Set(), 0, false);
    if (estimatedBytes === null) return undefined;
    if (ctx) consumeOutputBytes(ctx, estimatedBytes);
    return JSON.stringify(value) ?? undefined;
  } catch {
    return undefined;
  }
}

function stringifyEnumValues(ctx: RefContext, values: unknown[]): string[] {
  return values.slice(0, 8).map((value) => {
    const rendered = String(value);
    return reserveOutputString(ctx, rendered);
  });
}

function extractSchemaFields(
  rawSchema: unknown,
  ctx: RefContext,
  activeRefs: Set<string> = new Set(),
  depth = 0,
  visitedObjects: Set<object> = new Set(),
): NormalizedSchemaField[] {
  if (!isPlainObject(rawSchema) || depth > MAX_OPENAPI_REF_DEPTH) return [];
  if (visitedObjects.has(rawSchema)) return [];
  consumeSchemaNode(ctx);

  const nextActive = new Set(activeRefs);
  if (typeof rawSchema.$ref === 'string') {
    if (nextActive.has(rawSchema.$ref)) return [];
    nextActive.add(rawSchema.$ref);
  }
  const schema = resolveRefObject(rawSchema, ctx, activeRefs, depth);
  if (!isPlainObject(schema)) return [];
  if (schema !== rawSchema && visitedObjects.has(schema)) return [];

  const nextVisited = new Set(visitedObjects);
  nextVisited.add(rawSchema);
  nextVisited.add(schema);

  const fieldsByName = new Map<string, NormalizedSchemaField>();

  const collectFromObject = (
    obj: Record<string, unknown>,
    curActive: Set<string>,
    curDepth: number,
    curVisited: Set<object>,
  ) => {
    if (curDepth > MAX_OPENAPI_REF_DEPTH) return;
    consumeSchemaNode(ctx);

    if (Array.isArray(obj.allOf)) {
      for (const branch of obj.allOf) {
        if (!isPlainObject(branch) || curVisited.has(branch)) continue;
        let branchActive = curActive;
        if (typeof branch.$ref === 'string') {
          if (curActive.has(branch.$ref)) continue;
          branchActive = new Set(curActive);
          branchActive.add(branch.$ref);
        }
        const resolvedBranch = resolveRefObject(branch, ctx, curActive, curDepth + 1);
        if (!isPlainObject(resolvedBranch)) continue;
        if (resolvedBranch !== branch && curVisited.has(resolvedBranch)) continue;
        const branchVisited = new Set(curVisited);
        branchVisited.add(branch);
        branchVisited.add(resolvedBranch);
        collectFromObject(resolvedBranch, branchActive, curDepth + 1, branchVisited);
      }
    }

    const requiredSet = new Set(
      Array.isArray(obj.required)
        ? obj.required.filter((item): item is string => typeof item === 'string')
        : [],
    );

    if (isPlainObject(obj.properties)) {
      for (const [propName, propSchemaRaw] of Object.entries(obj.properties)) {
        if (fieldsByName.size >= MAX_SCHEMA_FIELDS) break;
        const propSchema = resolveRefObject(propSchemaRaw, ctx, curActive, curDepth + 1);
        const type = formatSchemaType(propSchemaRaw, ctx, curActive, curDepth + 1, curVisited);
        const description = isPlainObject(propSchema)
          ? asTrimmedString(propSchema.description) ?? asTrimmedString(propSchema.title)
          : undefined;
        reserveOutputString(ctx, propName);
        reserveOptionalOutputString(ctx, description);
        const example = isPlainObject(propSchema)
          ? stringifyScalar(
              propSchema.example ?? (Array.isArray(propSchema.examples) ? propSchema.examples[0] : undefined),
              ctx,
            )
          : undefined;
        const defaultValue = isPlainObject(propSchema) ? stringifyScalar(propSchema.default, ctx) : undefined;
        const enumValues =
          isPlainObject(propSchema) && Array.isArray(propSchema.enum)
            ? stringifyEnumValues(ctx, propSchema.enum)
            : undefined;

        fieldsByName.set(propName, {
          name: propName,
          type,
          required: requiredSet.has(propName),
          description,
          example,
          defaultValue,
          enumValues,
        });
      }
    }
  };

  if (schema.type === 'array' && schema.items) {
    return extractSchemaFields(schema.items, ctx, nextActive, depth + 1, nextVisited);
  }

  collectFromObject(schema, nextActive, depth, nextVisited);
  return Array.from(fieldsByName.values());
}

function synthesizeExample(
  rawSchema: unknown,
  ctx: RefContext,
  activeRefs: Set<string> = new Set(),
  depth = 0,
  visitedObjects: Set<object> = new Set(),
): unknown {
  if (!isPlainObject(rawSchema) || depth > MAX_SYNTH_DEPTH || depth > MAX_OPENAPI_REF_DEPTH) {
    return undefined;
  }
  if (visitedObjects.has(rawSchema)) return {};
  consumeSchemaNode(ctx);

  const nextActive = new Set(activeRefs);
  if (typeof rawSchema.$ref === 'string') {
    if (nextActive.has(rawSchema.$ref)) return {};
    nextActive.add(rawSchema.$ref);
  }

  const schema = resolveRefObject(rawSchema, ctx, activeRefs, depth);
  if (!isPlainObject(schema)) return undefined;
  if (schema !== rawSchema && visitedObjects.has(schema)) return {};

  const nextVisited = new Set(visitedObjects);
  nextVisited.add(rawSchema);
  nextVisited.add(schema);

  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const merged: Record<string, unknown> = {};
    for (const branch of schema.allOf) {
      const sample = synthesizeExample(branch, ctx, nextActive, depth + 1, nextVisited);
      if (isPlainObject(sample)) {
        for (const [key, val] of Object.entries(sample)) {
          if (!FORBIDDEN_SEGMENTS.has(key)) {
            merged[key] = val;
          }
        }
      }
    }
    if (Object.keys(merged).length > 0) return merged;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return synthesizeExample(schema.oneOf[0], ctx, nextActive, depth + 1, nextVisited);
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return synthesizeExample(schema.anyOf[0], ctx, nextActive, depth + 1, nextVisited);
  }

  const primaryType = Array.isArray(schema.type)
    ? schema.type.find((t) => typeof t === 'string' && t !== 'null')
    : typeof schema.type === 'string'
      ? schema.type
      : isPlainObject(schema.properties)
        ? 'object'
        : undefined;

  switch (primaryType) {
    case 'object': {
      const out: Record<string, unknown> = {};
      if (isPlainObject(schema.properties)) {
        let count = 0;
        for (const [key, propSchema] of Object.entries(schema.properties)) {
          if (FORBIDDEN_SEGMENTS.has(key)) continue;
          if (count >= 24) break;
          const val = synthesizeExample(propSchema, ctx, nextActive, depth + 1, nextVisited);
          out[key] = val !== undefined ? val : null;
          count += 1;
        }
      }
      return out;
    }
    case 'array': {
      const itemSample = schema.items
        ? synthesizeExample(schema.items, ctx, nextActive, depth + 1, nextVisited)
        : undefined;
      return itemSample !== undefined ? [itemSample] : [];
    }
    case 'integer':
      return 1;
    case 'number':
      return 1.0;
    case 'boolean':
      return true;
    case 'string': {
      const fmt = typeof schema.format === 'string' ? schema.format : '';
      if (fmt === 'date-time') return '2026-01-01T00:00:00Z';
      if (fmt === 'date') return '2026-01-01';
      if (fmt === 'email') return 'dev@example.com';
      if (fmt === 'uuid') return '550e8400-e29b-41d4-a716-446655440000';
      if (fmt === 'uri' || fmt === 'url') return 'https://example.com';
      return 'string';
    }
    default:
      return undefined;
  }
}

function extractMediaExample(mediaObj: Record<string, unknown>, ctx: RefContext): string | null {
  if (mediaObj.example !== undefined) {
    return typeof mediaObj.example === 'string'
      ? reserveOutputString(ctx, mediaObj.example)
      : safeJsonStringify(mediaObj.example, ctx);
  }

  if (isPlainObject(mediaObj.examples)) {
    for (const rawExample of Object.values(mediaObj.examples)) {
      const resolved = resolveRefObject(rawExample, ctx);
      if (isPlainObject(resolved) && resolved.value !== undefined) {
        return typeof resolved.value === 'string'
          ? reserveOutputString(ctx, resolved.value)
          : safeJsonStringify(resolved.value, ctx);
      }
    }
  }

  if (isPlainObject(mediaObj.schema)) {
    const synthesized = synthesizeExample(mediaObj.schema, ctx);
    if (synthesized !== undefined) {
      return safeJsonStringify(synthesized, ctx);
    }
  }

  return null;
}

function pickMediaEntry(
  content: unknown,
): { contentType: string; media: Record<string, unknown> } | null {
  if (!isPlainObject(content)) return null;
  const preferred = ['application/json', 'application/problem+json', 'multipart/form-data', 'text/plain'];
  for (const key of preferred) {
    if (Object.hasOwn(content, key) && isPlainObject(content[key])) {
      return { contentType: key, media: content[key] as Record<string, unknown> };
    }
  }
  for (const [key, value] of Object.entries(content)) {
    if (isPlainObject(value)) {
      return { contentType: key, media: value };
    }
  }
  return null;
}

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u2028\u2029]/g;

const URL_UNSAFE_CHARS_RE = /['"\\ <>`$]/g;
const URL_PERCENT_MAP: Record<string, string> = {
  "'": '%27',
  '"': '%22',
  '\\': '%5C',
  ' ': '%20',
  '<': '%3C',
  '>': '%3E',
  '`': '%60',
  $: '%24',
};

const JSON_UNSAFE_FOR_CURL_RE =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C']/g;

function stripControlAndBidi(value: string): string {
  return value.replace(CONTROL_AND_BIDI_RE, '');
}

function sanitizeHttpMethod(method: string): string {
  const cleaned = stripControlAndBidi(String(method ?? '')).trim().toUpperCase();
  return /^[A-Z]+$/.test(cleaned) ? cleaned : 'GET';
}

function sanitizeCurlUrl(rawUrl: string): string {
  return stripControlAndBidi(rawUrl).replace(
    URL_UNSAFE_CHARS_RE,
    (ch) => URL_PERCENT_MAP[ch] ?? '',
  );
}

function sanitizeHeaderName(name: string): string {
  return stripControlAndBidi(name).replace(/[^A-Za-z0-9\-_.~!#%&*+^|]/g, '');
}

function sanitizeHeaderValue(value: string): string {
  return stripControlAndBidi(value).replace(/'/g, '%27').replace(/\\/g, '%5C');
}

function serializeSafeCurlJsonBody(parsedJson: unknown): string {
  const compact = JSON.stringify(parsedJson);
  // Replace escaped `\\` pairs with `\u005c` so `fish` single-quoted strings never
  // collapse `\\` or misinterpret `\'`, while keeping 100% equivalent valid JSON.
  const noDoubleBackslash = compact.replace(/\\(.)/g, (match, next: string) =>
    next === '\\' ? '\\u005c' : match,
  );
  return noDoubleBackslash.replace(
    JSON_UNSAFE_FOR_CURL_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function sanitizePlainCurlBody(rawBody: string): string {
  return stripControlAndBidi(rawBody).replace(/'/g, '%27').replace(/\\/g, '%5C');
}

function estimateEncodedURIComponentBytes(value: string): number {
  let bytes = 0;
  for (const character of value) {
    bytes += outputStringBytes(encodeURIComponent(character));
    if (bytes > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  return bytes;
}

function estimateSanitizedCurlUrlBytes(value: string): number {
  let bytes = 0;
  for (const character of stripControlAndBidi(value)) {
    bytes += outputStringBytes(URL_PERCENT_MAP[character] ?? character);
    if (bytes > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  return bytes;
}

function estimateSanitizedHeaderValueBytes(value: string): number {
  let bytes = 0;
  for (const character of stripControlAndBidi(value)) {
    bytes += outputStringBytes(character === "'" || character === '\\' ? `%${character === "'" ? '27' : '5C'}` : character);
    if (bytes > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  return bytes;
}

function estimatePlainCurlBodyBytes(value: string): number {
  let bytes = 0;
  for (const character of stripControlAndBidi(value)) {
    bytes += outputStringBytes(character === "'" || character === '\\' ? `%${character === "'" ? '27' : '5C'}` : character);
    if (bytes > MAX_OPENAPI_OUTPUT_BYTES) return MAX_OPENAPI_OUTPUT_BYTES + 1;
  }
  return bytes;
}

/**
 * Generates a single-line, cross-shell-safe `curl` command (POSIX sh/bash/zsh, fish,
 * and Windows PowerShell) with zero single-quote escape sequences and zero raw newlines.
 */
export function buildCurlCommand(
  operation: Pick<NormalizedOpenApiOperation, 'method' | 'path' | 'parameters' | 'requestBody'>,
  baseUrl?: string,
  ctx?: RefContext,
): string {
  const safeMethod = sanitizeHttpMethod(operation.method);
  const rawPath = stripControlAndBidi(operation.path);
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

  // Substitute path parameters with example/default values when provided.
  const pathParamMap = new Map<string, string>();
  for (const param of operation.parameters) {
    if (param.in === 'path') {
      const val = param.example ?? param.defaultValue ?? param.enumValues?.[0];
      if (val !== undefined) {
        const sanitized = stripControlAndBidi(val);
        const encodedBytes = estimateEncodedURIComponentBytes(sanitized);
        if (ctx) ensureOutputBytes(ctx, encodedBytes);
        pathParamMap.set(param.name, encodeURIComponent(sanitized));
      }
    }
  }
  if (ctx) ensureOutputBytes(ctx, outputStringBytes(normalizedPath));
  let renderedPath = normalizedPath;
  let projectedPathBytes = outputStringBytes(normalizedPath);
  let scannedPath = 0;
  let unmatchedOpeningBraces = 0;
  renderedPath = renderedPath.replace(/\{([^{}]+)\}/g, (token, name: string, offset: number) => {
    while (scannedPath < offset) {
      if (renderedPath[scannedPath] === '{') unmatchedOpeningBraces += 1;
      else if (renderedPath[scannedPath] === '}' && unmatchedOpeningBraces > 0) unmatchedOpeningBraces -= 1;
      scannedPath += 1;
    }
    scannedPath = offset + token.length;
    if (unmatchedOpeningBraces > 0) return token;
    const encodedValue = pathParamMap.get(name);
    if (encodedValue === undefined) return token;
    const delta = outputStringBytes(encodedValue) - outputStringBytes(token);
    projectedPathBytes += delta;
    if (ctx) ensureOutputBytes(ctx, projectedPathBytes);
    return encodedValue;
  });

  // Append query parameters (required ones or those carrying examples/defaults).
  const queryPairs: string[] = [];
  for (const param of operation.parameters) {
    if (param.in !== 'query') continue;
    const val = param.example ?? param.defaultValue ?? param.enumValues?.[0];
    if (val !== undefined || param.required) {
      const sampleVal =
        val ??
        (param.type.startsWith('integer') || param.type.startsWith('number')
          ? '1'
          : param.type.startsWith('boolean')
            ? 'true'
            : 'value');
      const sanitizedName = stripControlAndBidi(param.name);
      const sanitizedValue = stripControlAndBidi(sampleVal);
      if (ctx) {
        ensureOutputBytes(
          ctx,
          estimateEncodedURIComponentBytes(sanitizedName) + estimateEncodedURIComponentBytes(sanitizedValue) + 1,
        );
      }
      const encodedName = encodeURIComponent(sanitizedName);
      const encodedValue = encodeURIComponent(sanitizedValue);
      const pair = `${encodedName}=${encodedValue}`;
      if (ctx) ensureOutputBytes(ctx, outputStringBytes(pair));
      queryPairs.push(pair);
    }
  }

  const trimmedBase = trimTrailingSlashes(stripControlAndBidi(baseUrl ?? '').trim());
  const origin = trimmedBase || 'https://api.example.com';
  if (ctx) {
    ensureOutputBytes(
      ctx,
      queryPairs.reduce((total, pair) => total + outputStringBytes(pair), 0) + Math.max(0, queryPairs.length - 1),
    );
  }
  const queryString = queryPairs.join('&');
  const rawUrlBytes = outputStringBytes(origin) + outputStringBytes(renderedPath) +
    (queryString ? outputStringBytes(queryString) + 1 : 0);
  if (ctx) ensureOutputBytes(ctx, rawUrlBytes);
  const rawUrl = `${origin}${renderedPath}${queryString ? `?${queryString}` : ''}`;
  if (ctx) ensureOutputBytes(ctx, estimateSanitizedCurlUrlBytes(rawUrl));
  const safeUrl = sanitizeCurlUrl(rawUrl);

  const parts: string[] = [`curl -g -X ${safeMethod} '${safeUrl}'`];

  // Header parameters
  const seenHeaders = new Set<string>();
  for (const param of operation.parameters) {
    if (param.in !== 'header') continue;
    const safeName = sanitizeHeaderName(param.name);
    if (!safeName) continue;
    const lower = safeName.toLowerCase();
    if (seenHeaders.has(lower)) continue;
    seenHeaders.add(lower);
    const rawVal = param.example ?? param.defaultValue ?? `<${safeName}>`;
    if (ctx) ensureOutputBytes(ctx, outputStringBytes(rawVal));
    if (ctx) ensureOutputBytes(ctx, outputStringBytes(safeName) + estimateSanitizedHeaderValueBytes(rawVal) + 5);
    const safeVal = sanitizeHeaderValue(rawVal);
    parts.push(`-H '${safeName}: ${safeVal}'`);
  }

  if (!seenHeaders.has('authorization')) {
    parts.push(`-H 'Authorization: Bearer <YOUR_API_KEY>'`);
  }

  if (operation.requestBody) {
    if (!seenHeaders.has('content-type')) {
      const safeContentType = sanitizeHeaderValue(operation.requestBody.contentType);
      if (ctx) ensureOutputBytes(ctx, outputStringBytes(safeContentType) + 15);
      parts.push(`-H 'Content-Type: ${safeContentType}'`);
    }
    if (operation.requestBody.exampleJson) {
      let safeBody: string;
      try {
        const parsedJson = JSON.parse(operation.requestBody.exampleJson);
        if (ctx) {
          const estimatedBodyBytes = estimateJsonOutputBytes(parsedJson);
          if (estimatedBodyBytes === null) throw new Error('cyclic curl JSON body');
          ensureOutputBytes(ctx, estimatedBodyBytes);
        }
        safeBody = serializeSafeCurlJsonBody(parsedJson);
      } catch {
        if (ctx) ensureOutputBytes(ctx, estimatePlainCurlBodyBytes(operation.requestBody.exampleJson));
        safeBody = sanitizePlainCurlBody(operation.requestBody.exampleJson);
      }
      parts.push(`-d '${safeBody}'`);
    }
  }

  if (ctx) {
    consumeOutputText(ctx, parts.join(' '));
  }
  return parts.join(' ');
}

function expandServerUrl(rawServer: Record<string, unknown>, ctx: RefContext): string | undefined {
  const rawUrl = asTrimmedString(rawServer.url);
  if (!rawUrl) return undefined;
  assertSafeOpenApiUrl(rawUrl, 'servers[].url');

  let expanded = rawUrl;
  if (isPlainObject(rawServer.variables)) {
    for (const [varName, varDef] of Object.entries(rawServer.variables)) {
      if (isPlainObject(varDef) && typeof varDef.default === 'string') {
        const token = `{${varName}}`;
        const delta = countOccurrences(expanded, token) * (outputStringBytes(varDef.default) - outputStringBytes(token));
        if (delta > 0) ensureOutputBytes(ctx, outputStringBytes(expanded) + delta);
        expanded = expanded.replaceAll(token, () => varDef.default as string);
      }
    }
  }
  assertSafeOpenApiUrl(expanded, 'servers[].url');
  consumeOutputText(ctx, expanded);
  return expanded;
}

function normalizeServers(rawSpec: Record<string, unknown>, ctx: RefContext): NormalizedOpenApiServer[] {
  const servers: NormalizedOpenApiServer[] = [];

  if (Array.isArray(rawSpec.servers)) {
    if (rawSpec.servers.length > MAX_OPENAPI_SERVERS) {
      throw new DocsError(
        'invalid_content',
        `OpenAPI specification exceeds maximum of ${MAX_OPENAPI_SERVERS} servers`,
        { reason: 'limit', limit: MAX_OPENAPI_SERVERS },
      );
    }
    for (const entry of rawSpec.servers) {
      if (!isPlainObject(entry)) continue;
      const url = expandServerUrl(entry, ctx);
      if (url) {
        const description = asTrimmedString(entry.description);
        if (description) consumeOutputText(ctx, description);
        servers.push({ url, description });
      }
    }
  } else if (rawSpec.swagger === '2.0') {
    const host = asTrimmedString(rawSpec.host);
    const basePath = asTrimmedString(rawSpec.basePath) ?? '';
    const scheme =
      Array.isArray(rawSpec.schemes) && typeof rawSpec.schemes[0] === 'string'
        ? rawSpec.schemes[0].trim().toLowerCase()
        : 'https';
    if (host) {
      const combined = `${scheme}://${host}${basePath.startsWith('/') || !basePath ? basePath : `/${basePath}`}`;
      const url = assertSafeOpenApiUrl(combined, 'swagger host/basePath');
      reserveOutputString(ctx, url);
      servers.push({ url });
    } else if (basePath) {
      const url = assertSafeOpenApiUrl(basePath, 'swagger basePath');
      reserveOutputString(ctx, url);
      servers.push({ url });
    }
  }

  return servers;
}

function normalizeParameter(
  rawParam: unknown,
  ctx: RefContext,
): { param?: NormalizedOpenApiParameter; swaggerBody?: NormalizedOpenApiRequestBody } {
  const resolved = resolveRefObject(rawParam, ctx);
  if (!isPlainObject(resolved)) return {};

  const location = asTrimmedString(resolved.in)?.toLowerCase();
  const name = asTrimmedString(resolved.name);

  // Swagger 2.0 body parameter support
  if (location === 'body' && isPlainObject(resolved.schema)) {
    const fields = extractSchemaFields(resolved.schema, ctx);
    const sample = synthesizeExample(resolved.schema, ctx);
    const description = asTrimmedString(resolved.description);
    reserveOptionalOutputString(ctx, description);
    reserveOutputString(ctx, 'application/json');
    return {
      swaggerBody: {
        required: resolved.required === true,
        description,
        contentType: 'application/json',
        fields,
        exampleJson: sample !== undefined ? safeJsonStringify(sample, ctx) : null,
      },
    };
  }

  if (!name || (location !== 'path' && location !== 'query' && location !== 'header' && location !== 'cookie')) {
    return {};
  }

  const schemaSource = isPlainObject(resolved.schema) ? resolved.schema : resolved;
  const resolvedSchema = resolveRefObject(schemaSource, ctx);
  const type = formatSchemaType(schemaSource, ctx, new Set(), 0);
  const example =
    stringifyScalar(resolved.example, ctx) ??
    (isPlainObject(resolvedSchema) ? stringifyScalar(resolvedSchema.example, ctx) : undefined);
  const defaultValue = isPlainObject(resolvedSchema)
    ? stringifyScalar(resolvedSchema.default, ctx)
    : undefined;
  const enumValues =
    isPlainObject(resolvedSchema) && Array.isArray(resolvedSchema.enum)
      ? stringifyEnumValues(ctx, resolvedSchema.enum)
      : undefined;
  reserveOutputString(ctx, name);
  const description = asTrimmedString(resolved.description);
  reserveOptionalOutputString(ctx, description);

  return {
    param: {
      name,
      in: location,
      required: location === 'path' ? true : resolved.required === true,
      type,
      description,
      example,
      defaultValue,
      enumValues,
    },
  };
}

function chargeRepeatedItem(
  ctx: RefContext,
  item: NormalizedOpenApiParameter | NormalizedSchemaField,
): void {
  reserveOutputString(ctx, item.name);
  reserveOutputString(ctx, item.type);
  reserveOptionalOutputString(ctx, item.description);
  reserveOptionalOutputString(ctx, item.example);
  reserveOptionalOutputString(ctx, item.defaultValue);
  for (const value of item.enumValues ?? []) reserveOutputString(ctx, value);
}

function normalizeRequestBody(
  rawBody: unknown,
  ctx: RefContext,
): NormalizedOpenApiRequestBody | null {
  const resolved = resolveRefObject(rawBody, ctx);
  if (!isPlainObject(resolved)) return null;

  const picked = pickMediaEntry(resolved.content);
  if (!picked) return null;

  const fields = isPlainObject(picked.media.schema)
    ? extractSchemaFields(picked.media.schema, ctx)
    : [];
  const exampleJson = extractMediaExample(picked.media, ctx);
  const description = asTrimmedString(resolved.description);
  reserveOptionalOutputString(ctx, description);
  reserveOutputString(ctx, picked.contentType);

  return {
    required: resolved.required === true,
    description,
    contentType: picked.contentType,
    fields,
    exampleJson,
  };
}

function normalizeResponses(
  rawResponses: unknown,
  ctx: RefContext,
): NormalizedOpenApiResponse[] {
  if (!isPlainObject(rawResponses)) return [];
  const out: NormalizedOpenApiResponse[] = [];
  const responseEntries = Object.entries(rawResponses);
  if (responseEntries.length > MAX_OPENAPI_RESPONSES_PER_OPERATION) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI operation exceeds maximum of ${MAX_OPENAPI_RESPONSES_PER_OPERATION} responses`,
      { reason: 'limit', limit: MAX_OPENAPI_RESPONSES_PER_OPERATION },
    );
  }

  for (const [statusKey, rawResponse] of responseEntries) {
    const status = statusKey.trim();
    reserveOutputString(ctx, status);
    const resolved = resolveRefObject(rawResponse, ctx);
    if (!isPlainObject(resolved)) continue;

    const picked = pickMediaEntry(resolved.content);
    let contentType: string | undefined;
    let fields: NormalizedSchemaField[] = [];
    let exampleJson: string | null = null;

    if (picked) {
      contentType = picked.contentType;
      reserveOutputString(ctx, contentType);
      if (isPlainObject(picked.media.schema)) {
        fields = extractSchemaFields(picked.media.schema, ctx);
      }
      exampleJson = extractMediaExample(picked.media, ctx);
    } else if (isPlainObject(resolved.schema)) {
      // Swagger 2.0 response schema
      contentType = 'application/json';
      fields = extractSchemaFields(resolved.schema, ctx);
      if (isPlainObject(resolved.examples) && resolved.examples['application/json'] !== undefined) {
        exampleJson = safeJsonStringify(resolved.examples['application/json'], ctx);
      } else {
        const sample = synthesizeExample(resolved.schema, ctx);
        exampleJson = sample !== undefined ? safeJsonStringify(sample, ctx) : null;
      }
    }

    if (contentType && !picked) reserveOutputString(ctx, contentType);
    const description = asTrimmedString(resolved.description);
    reserveOptionalOutputString(ctx, description);
    const statusText = HTTP_STATUS_TEXT[status] ?? '';
    reserveOutputString(ctx, statusText);
    out.push({
      status,
      statusText,
      description,
      contentType,
      fields,
      exampleJson,
    });
  }

  return out;
}

/**
 * Safely parses and normalizes an inline OpenAPI 3.0.x / 3.1.x (or basic Swagger 2.0)
 * YAML or JSON specification.
 *
 * Security invariants:
 * - Zero remote network fetching (external `$ref` is strictly rejected).
 * - YAML alias expansion capped at `MAX_OPENAPI_ALIAS_COUNT` (25) against YAML bombs.
 * - Size capped at `MAX_OPENAPI_BLOCK_BYTES` (64 KiB), normalized output capped at 1 MiB,
 *   and operations capped at 100.
 * - Unsafe URL protocols (`javascript:`, `data:`, `vbscript:`, etc.) strictly rejected.
 */
export function parseOpenApiSpec(raw: string, outputBudget: OpenApiOutputBudget = createOpenApiOutputBudget()): NormalizedOpenApiSpec {
  outputBudget.outputBytes = 0;
  if (raw.includes('\0')) {
    throw new DocsError('invalid_content', 'OpenAPI specification must not contain NUL bytes', {
      reason: 'security',
    });
  }

  const byteLength = textEncoder.encode(raw).byteLength;
  if (byteLength > MAX_OPENAPI_BLOCK_BYTES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI block exceeds maximum size of ${MAX_OPENAPI_BLOCK_BYTES / 1024} KiB`,
      { reason: 'limit', limit: MAX_OPENAPI_BLOCK_BYTES },
    );
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DocsError('invalid_content', 'OpenAPI block is empty', { reason: 'syntax' });
  }
  if (trimmed.split(/\r?\n/).length > MAX_OPENAPI_DOCUMENT_LINES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI document exceeds maximum of ${MAX_OPENAPI_DOCUMENT_LINES} lines`,
      { reason: 'limit', limit: MAX_OPENAPI_DOCUMENT_LINES },
    );
  }

  let parsed: unknown;
  if (trimmed.startsWith('{')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      try {
        parsed = parseYaml(trimmed, { maxAliasCount: MAX_OPENAPI_ALIAS_COUNT });
      } catch (error) {
        const message = (error as Error).message || 'Invalid YAML/JSON syntax';
        const isAliasBomb = /alias/i.test(message);
        throw new DocsError(
          'invalid_content',
          isAliasBomb
            ? `YAML alias limit exceeded (max ${MAX_OPENAPI_ALIAS_COUNT}): ${message}`
            : `Invalid OpenAPI YAML/JSON: ${message}`,
          { reason: isAliasBomb ? 'security' : 'syntax' },
        );
      }
    }
  } else {
    try {
      parsed = parseYaml(trimmed, { maxAliasCount: MAX_OPENAPI_ALIAS_COUNT });
    } catch (error) {
      const message = (error as Error).message || 'Invalid YAML syntax';
      const isAliasBomb = /alias/i.test(message);
      throw new DocsError(
        'invalid_content',
        isAliasBomb
          ? `YAML alias limit exceeded (max ${MAX_OPENAPI_ALIAS_COUNT}): ${message}`
          : `Invalid OpenAPI YAML/JSON: ${message}`,
        { reason: isAliasBomb ? 'security' : 'syntax' },
      );
    }
  }

  if (!isPlainObject(parsed)) {
    throw new DocsError('invalid_content', 'OpenAPI specification root must be a YAML/JSON object', {
      reason: 'syntax',
    });
  }

  const openapiVersion = asTrimmedString(parsed.openapi);
  const swaggerVersion = asTrimmedString(parsed.swagger);
  const hasPaths = isPlainObject(parsed.paths);

  if (!openapiVersion && !swaggerVersion && !hasPaths) {
    throw new DocsError(
      'invalid_content',
      'OpenAPI specification must define "openapi", "swagger", or "paths"',
      { reason: 'syntax' },
    );
  }

  if (openapiVersion && !/^3\.\d+(\.\d+)?/.test(openapiVersion)) {
    throw new DocsError(
      'invalid_content',
      `Unsupported OpenAPI version "${openapiVersion}"; expected 3.0.x or 3.1.x`,
      { reason: 'syntax' },
    );
  }

  if (!openapiVersion && swaggerVersion && swaggerVersion !== '2.0') {
    throw new DocsError(
      'invalid_content',
      `Unsupported Swagger version "${swaggerVersion}"; expected 2.0 or OpenAPI 3.x`,
      { reason: 'syntax' },
    );
  }

  // Enforce zero external $ref across the entire document tree before resolving.
  assertNoExternalRefs(parsed);
  assertNoCyclicYaml(parsed);

  const ctx: RefContext = {
    root: parsed,
    resolutions: 0,
    schemaNodes: 0,
    rows: 0,
    branches: 0,
    output: outputBudget,
  };
  const servers = normalizeServers(parsed, ctx);

  // Validate top-level info & externalDocs URLs
  const rawInfo = isPlainObject(parsed.info) ? parsed.info : {};
  const infoTitle = asTrimmedString(rawInfo.title) ?? 'API Reference';
  const infoVersion = asTrimmedString(rawInfo.version);
  const infoDescription = asTrimmedString(rawInfo.description);
  reserveOutputString(ctx, infoTitle);
  reserveOptionalOutputString(ctx, infoVersion);
  reserveOptionalOutputString(ctx, infoDescription);
  const termsOfService = asTrimmedString(rawInfo.termsOfService)
    ? assertSafeOpenApiUrl(rawInfo.termsOfService as string, 'info.termsOfService')
    : undefined;
  reserveOptionalOutputString(ctx, termsOfService);
  const rawContact = isPlainObject(rawInfo.contact) ? rawInfo.contact : undefined;
  const contactUrl = rawContact && asTrimmedString(rawContact.url)
    ? assertSafeOpenApiUrl(rawContact.url as string, 'info.contact.url')
    : undefined;
  reserveOptionalOutputString(ctx, contactUrl);
  const rawLicense = isPlainObject(rawInfo.license) ? rawInfo.license : undefined;
  const licenseUrl = rawLicense && asTrimmedString(rawLicense.url)
    ? assertSafeOpenApiUrl(rawLicense.url as string, 'info.license.url')
    : undefined;
  reserveOptionalOutputString(ctx, licenseUrl);
  const licenseName = rawLicense ? asTrimmedString(rawLicense.name) : undefined;
  reserveOptionalOutputString(ctx, licenseName);

  let externalDocs: NormalizedOpenApiSpec['externalDocs'];
  if (isPlainObject(parsed.externalDocs) && asTrimmedString(parsed.externalDocs.url)) {
    const externalDocsUrl = assertSafeOpenApiUrl(parsed.externalDocs.url as string, 'externalDocs.url');
    const externalDocsDescription = asTrimmedString(parsed.externalDocs.description);
    reserveOutputString(ctx, externalDocsUrl);
    reserveOptionalOutputString(ctx, externalDocsDescription);
    externalDocs = {
      url: externalDocsUrl,
      description: externalDocsDescription,
    };
  }

  const operations: NormalizedOpenApiOperation[] = [];
  const defaultBaseUrl = servers[0]?.url;

  if (isPlainObject(parsed.paths)) {
    for (const [pathKey, rawPathItem] of Object.entries(parsed.paths)) {
      if (outputStringBytes(pathKey) > MAX_OPENAPI_PATH_LENGTH) {
        throw new DocsError(
          'invalid_content',
          `OpenAPI path exceeds maximum length of ${MAX_OPENAPI_PATH_LENGTH}`,
          { reason: 'limit', limit: MAX_OPENAPI_PATH_LENGTH },
        );
      }
      const pathItem = resolveRefObject(rawPathItem, ctx);
      if (!isPlainObject(pathItem)) continue;

      // Validate path-level servers if present
      let pathBaseUrl = defaultBaseUrl;
      if (Array.isArray(pathItem.servers)) {
        if (pathItem.servers.length > MAX_OPENAPI_SERVERS) {
          throw new DocsError(
            'invalid_content',
            `OpenAPI path item exceeds maximum of ${MAX_OPENAPI_SERVERS} servers`,
            { reason: 'limit', limit: MAX_OPENAPI_SERVERS },
          );
        }
        for (const srv of pathItem.servers) {
          if (isPlainObject(srv)) {
            const url = expandServerUrl(srv, ctx);
            if (url) pathBaseUrl = url;
          }
        }
      }

      const pathParams: NormalizedOpenApiParameter[] = [];
      let pathSwaggerBody: NormalizedOpenApiRequestBody | null = null;
      if (Array.isArray(pathItem.parameters)) {
        if (pathItem.parameters.length > MAX_OPENAPI_PARAMETERS_PER_OPERATION) {
          throw new DocsError(
            'invalid_content',
            `OpenAPI operation exceeds maximum of ${MAX_OPENAPI_PARAMETERS_PER_OPERATION} parameters`,
            { reason: 'limit', limit: MAX_OPENAPI_PARAMETERS_PER_OPERATION },
          );
        }
        for (const rawParam of pathItem.parameters) {
          const { param, swaggerBody } = normalizeParameter(rawParam, ctx);
          if (param) pathParams.push(param);
          if (swaggerBody && !pathSwaggerBody) pathSwaggerBody = swaggerBody;
        }
      }

      const firstOperationIndex = operations.length;
      for (const methodKey of HTTP_METHODS) {
        const rawOp = pathItem[methodKey];
        if (!isPlainObject(rawOp)) continue;

        if (operations.length >= MAX_OPENAPI_OPERATIONS) {
          throw new DocsError(
            'invalid_content',
            `OpenAPI specification exceeds maximum of ${MAX_OPENAPI_OPERATIONS} operations`,
            { reason: 'limit', limit: MAX_OPENAPI_OPERATIONS },
          );
        }

        // Validate operation-level servers & externalDocs URLs
        let opBaseUrl = pathBaseUrl;
        if (Array.isArray(rawOp.servers)) {
          if (rawOp.servers.length > MAX_OPENAPI_SERVERS) {
            throw new DocsError(
              'invalid_content',
              `OpenAPI operation exceeds maximum of ${MAX_OPENAPI_SERVERS} servers`,
              { reason: 'limit', limit: MAX_OPENAPI_SERVERS },
            );
          }
          for (const srv of rawOp.servers) {
            if (isPlainObject(srv)) {
              const url = expandServerUrl(srv, ctx);
              if (url) opBaseUrl = url;
            }
          }
        }
        if (isPlainObject(rawOp.externalDocs) && asTrimmedString(rawOp.externalDocs.url)) {
          assertSafeOpenApiUrl(rawOp.externalDocs.url as string, `paths.${pathKey}.${methodKey}.externalDocs.url`);
        }

        // Merge path-level and operation-level parameters (operation overrides same in+name)
        const paramMap = new Map<string, NormalizedOpenApiParameter>();
        for (const p of pathParams) {
          paramMap.set(`${p.in}:${p.name}`, p);
        }
        let opSwaggerBody: NormalizedOpenApiRequestBody | null = pathSwaggerBody;
        if (Array.isArray(rawOp.parameters)) {
          if (rawOp.parameters.length > MAX_OPENAPI_PARAMETERS_PER_OPERATION) {
            throw new DocsError(
              'invalid_content',
              `OpenAPI operation exceeds maximum of ${MAX_OPENAPI_PARAMETERS_PER_OPERATION} parameters`,
              { reason: 'limit', limit: MAX_OPENAPI_PARAMETERS_PER_OPERATION },
            );
          }
          for (const rawParam of rawOp.parameters) {
            const { param, swaggerBody } = normalizeParameter(rawParam, ctx);
            if (param) paramMap.set(`${param.in}:${param.name}`, param);
            if (swaggerBody) opSwaggerBody = swaggerBody;
          }
        }

        const parameters = Array.from(paramMap.values());
        if (parameters.length > MAX_OPENAPI_PARAMETERS_PER_OPERATION) {
          throw new DocsError(
            'invalid_content',
            `OpenAPI operation exceeds maximum of ${MAX_OPENAPI_PARAMETERS_PER_OPERATION} parameters`,
            { reason: 'limit', limit: MAX_OPENAPI_PARAMETERS_PER_OPERATION },
          );
        }
        const requestBody = normalizeRequestBody(rawOp.requestBody, ctx) ?? opSwaggerBody;
        if (operations.length > firstOperationIndex) {
          for (const param of pathParams) {
            if (paramMap.get(`${param.in}:${param.name}`) === param) chargeRepeatedItem(ctx, param);
          }
          if (requestBody && requestBody === pathSwaggerBody) {
            reserveOptionalOutputString(ctx, requestBody.description);
            reserveOptionalOutputString(ctx, requestBody.exampleJson ?? undefined);
            for (const field of requestBody.fields) chargeRepeatedItem(ctx, field);
          }
        }
        const responses = normalizeResponses(rawOp.responses, ctx);
        consumeOutputRows(
          ctx,
          parameters.length + (requestBody?.fields.length ?? 0) +
            responses.reduce((total, response) => total + response.fields.length, 0),
        );
        const method = methodKey.toUpperCase() as HttpMethod;
        const operationId = asTrimmedString(rawOp.operationId);

        const opBase = {
          id: operationId ?? `${method} ${pathKey}`,
          method,
          path: pathKey,
          summary: asTrimmedString(rawOp.summary),
          description: asTrimmedString(rawOp.description),
          operationId,
          tags: Array.isArray(rawOp.tags)
            ? rawOp.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            : [],
          deprecated: rawOp.deprecated === true,
          parameters,
          requestBody,
          responses,
          serverSelectable: !rawOp.servers && !pathItem.servers,
        };

        reserveOutputString(ctx, pathKey);
        reserveOptionalOutputString(ctx, opBase.summary);
        reserveOptionalOutputString(ctx, opBase.description);
        reserveOptionalOutputString(ctx, operationId);
        for (const tag of opBase.tags) reserveOutputString(ctx, tag);

        operations.push({
          ...opBase,
          curl: buildCurlCommand(opBase, opBaseUrl, ctx),
        });
      }
    }
  }

  return {
    specVersion: openapiVersion ?? swaggerVersion ?? '3.1.0',
    info: {
      title: infoTitle,
      version: infoVersion,
      description: infoDescription,
      termsOfService,
      contactUrl,
      licenseName,
      licenseUrl,
    },
    servers,
    externalDocs,
    operations,
  };
}

function textHtmlBytes(...values: (string | null | undefined)[]): number {
  let bytes = 0;
  for (const value of values) {
    if (value) bytes += htmlEscapedBytes(value);
  }
  return bytes;
}

function rowHtmlBytes(row: NormalizedOpenApiParameter | NormalizedSchemaField): number {
  return ROW_HTML_BYTES + textHtmlBytes(row.name, row.type, row.description, row.defaultValue, ...(row.enumValues ?? []));
}

function operationHtmlBytes(operation: NormalizedOpenApiOperation, expanded: boolean): number {
  const { path, summary, curl, description, parameters, requestBody, responses } = operation;
  const pathTokens = path.match(/\{[^{}]+\}/g)?.length ?? 0;
  let bytes = CARD_HTML_BYTES + pathTokens * ITEM_HTML_BYTES + 2 * textHtmlBytes(path, summary) + textHtmlBytes(curl);
  if (!expanded) return bytes;

  bytes += textHtmlBytes(description);
  const rows = [...parameters, ...(requestBody?.fields ?? [])];
  for (const row of rows) bytes += rowHtmlBytes(row);
  if (rows.length === 0) bytes += textHtmlBytes(requestBody?.exampleJson);

  bytes += responses.length * ITEM_HTML_BYTES;
  const shown = responses[0];
  if (shown) {
    bytes += 2 * textHtmlBytes(shown.description) + textHtmlBytes(shown.contentType, shown.exampleJson);
    if (!shown.exampleJson) {
      for (const field of shown.fields) bytes += rowHtmlBytes(field);
    }
  }
  return bytes;
}

export interface OpenApiServerRenderBudget {
  remaining: number;
}

export function createOpenApiServerRenderBudget(): OpenApiServerRenderBudget {
  return { remaining: MAX_OPENAPI_SERVER_HTML_BYTES };
}

/**
 * Decides how much of a block goes into server HTML. Returns `undefined` when the whole block fits,
 * otherwise the number of leading operations that do (0 means not even the header). Nothing is rejected:
 * the browser renders the rest.
 */
export function planOpenApiServerRender(
  spec: NormalizedOpenApiSpec,
  defaultExpanded: boolean | undefined,
  budget: OpenApiServerRenderBudget,
): number | undefined {
  let bytes =
    CARD_HTML_BYTES +
    textHtmlBytes(spec.info.title, spec.info.version, spec.info.description) +
    textHtmlBytes(spec.externalDocs?.url, spec.externalDocs?.description);
  for (const server of spec.servers) bytes += ITEM_HTML_BYTES + textHtmlBytes(server.url);

  let fitting = 0;
  for (const [index, operation] of spec.operations.entries()) {
    if (bytes > budget.remaining) break;
    bytes += operationHtmlBytes(operation, defaultExpanded ?? index === 0);
    if (bytes <= budget.remaining) fitting += 1;
  }

  if (fitting === spec.operations.length && bytes <= budget.remaining) {
    budget.remaining -= bytes;
    return undefined;
  }
  budget.remaining = 0;
  return fitting;
}

/**
 * Non-throwing wrapper used by `<OpenAPIBlock />` so malformed YAML/JSON degrades gracefully
 * to a formatted source view instead of crashing page rendering (zero 500s).
 */
export function safeParseOpenApiSpec(
  raw: string,
  outputBudget?: OpenApiOutputBudget,
): { ok: true; spec: NormalizedOpenApiSpec } | { ok: false; error: string } {
  try {
    return { ok: true, spec: parseOpenApiSpec(raw, outputBudget) };
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'Unable to parse OpenAPI specification';
    return { ok: false, error: message };
  }
}

const RAW_DANGEROUS_URL_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg|application\/javascript)/i;
const RAW_EXTERNAL_REF_RE = /['"]?\$ref['"]?\s*:\s*['"]?(?:https?:|file:|ftp:)/i;

/**
 * Document validation helper for `lib/docs/validate.ts`.
 * Strictly blocks security & resource-limit violations (NUL bytes, > 64 KiB, YAML alias bombs,
 * external `$ref`, dangerous URL schemes, > 100 operations), while permitting benign YAML/JSON
 * syntax typos so drafts can be saved and gracefully degraded in `<OpenAPIBlock />`.
 */
export function validateOpenApiBlockInDocument(raw: string, outputBudget?: OpenApiOutputBudget): void {
  if (raw.includes('\0')) {
    throw new DocsError('bad_request', 'OpenAPI block must not contain NUL bytes');
  }
  const byteLength = textEncoder.encode(raw).byteLength;
  if (byteLength > MAX_OPENAPI_BLOCK_BYTES) {
    throw new DocsError(
      'invalid_content',
      `OpenAPI block exceeds maximum size of ${MAX_OPENAPI_BLOCK_BYTES / 1024} KiB`,
      { limit: MAX_OPENAPI_BLOCK_BYTES },
    );
  }

  try {
    parseOpenApiSpec(raw, outputBudget);
  } catch (error) {
    if (!(error instanceof DocsError)) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Unexpected runtime error while validating OpenAPI block';
      throw new DocsError('bad_request', `OpenAPI block validation failed: ${message}`);
    }
    const reason = error.details?.reason;
    if (reason === 'security' || reason === 'limit' || reason !== 'syntax') {
      throw error;
    }
    // Even if YAML/JSON syntax is incomplete/malformed, still reject explicit unsafe schemes or external $ref.
    if (RAW_DANGEROUS_URL_RE.test(raw)) {
      throw new DocsError(
        'invalid_content',
        'Unsafe URL protocol (javascript:/data:/vbscript:) is not allowed in OpenAPI blocks',
        { reason: 'security' },
      );
    }
    if (RAW_EXTERNAL_REF_RE.test(raw)) {
      throw new DocsError(
        'invalid_content',
        'External $ref URLs are not allowed in inline OpenAPI blocks',
        { reason: 'security' },
      );
    }
  }
}

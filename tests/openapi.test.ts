import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { OpenAPIBlock } from '@/components/openapi-block';
import { DocsError } from '@/lib/errors';
import { validateFolderMeta } from '@/lib/docs/meta-schema';
import {
  MAX_OPENAPI_BLOCK_BYTES,
  MAX_OPENAPI_BLOCKS_PER_DOC,
  MAX_OPENAPI_DOCUMENT_LINES,
  MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES,
  MAX_OPENAPI_DOCUMENT_ROWS,
  MAX_OPENAPI_OPERATIONS,
  MAX_OPENAPI_OUTPUT_BYTES,
  MAX_OPENAPI_PARAMETERS_PER_OPERATION,
  MAX_OPENAPI_PATH_LENGTH,
  MAX_OPENAPI_RESPONSES_PER_OPERATION,
  MAX_OPENAPI_SCHEMA_BRANCHES,
  MAX_OPENAPI_SCHEMA_NODES,
  MAX_OPENAPI_SERVER_HTML_BYTES,
  MAX_OPENAPI_SERVERS,
  buildCurlCommand,
  createOpenApiServerRenderBudget,
  parseOpenApiSpec,
  planOpenApiServerRender,
  safeParseOpenApiSpec,
  utf8ByteLength,
} from '@/lib/docs/openapi';
import { renderMarkdown } from '@/lib/docs/render';
import { splitFrontmatter, validateDocument } from '@/lib/docs/validate';

const page = (body: string) => `---\ntitle: OpenAPI Test\n---\n\n${body}\n`;

async function renderHtml(body: string, format: 'md' | 'mdx' = 'mdx'): Promise<string> {
  const { body: node } = await renderMarkdown(body, format);
  return renderToStaticMarkup(node);
}

const SAMPLE_YAML_SPEC = `
openapi: 3.1.0
info:
  title: NextStian Batch API
  version: 0.5.0
  description: Atomic document batch endpoints.
servers:
  - url: https://docs.example.com
paths:
  /api/mcp/batch:
    post:
      summary: 批量原子写入文档
      parameters:
        - $ref: '#/components/parameters/RequestId'
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/BatchWriteRequest'
      responses:
        '200':
          description: 批量写入成功
          content:
            application/json:
              example:
                ok: true
                applied: 3
                revision: v10
        '409':
          description: 乐观锁版本冲突
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/ErrorResponse'
  /api/spaces/{slug}/docs:
    get:
      summary: 列出空间文档
      parameters:
        - name: slug
          in: path
          required: true
          description: 空间标识
          schema:
            type: string
            example: main
        - name: limit
          in: query
          required: false
          description: 返回条数
          schema:
            type: integer
            default: 20
      responses:
        '200':
          description: 文档列表
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                    items:
                      type: string
components:
  parameters:
    RequestId:
      name: X-Request-Id
      in: header
      required: false
      description: 幂等追踪 ID
      schema:
        type: string
        example: req_01
  schemas:
    BatchWriteRequest:
      type: object
      required:
        - operations
      properties:
        operations:
          type: array
          description: 批量变更列表
          items:
            type: object
            properties:
              action:
                type: string
                example: create
        spaceSlug:
          type: string
          description: 目标空间
          example: main
        dryRun:
          type: boolean
          description: 仅校验不落库
          default: false
    ErrorResponse:
      type: object
      properties:
        error:
          type: string
          example: version_conflict
        message:
          type: string
          example: Version mismatch
`.trim();

describe('OpenAPI output byte counting', () => {
  it('counts the same bytes as TextEncoder, including unpaired surrogates', () => {
    const samples = ['', 'plain "ascii" & <tags>', 'é߿', '中文€', '😀𝄞', '\ud800', '\udc00', '\ud800a', '\ud800\ud800\udc00', 'a\udbff'];
    for (const sample of samples) {
      expect(utf8ByteLength(sample), JSON.stringify(sample)).toBe(new TextEncoder().encode(sample).byteLength);
    }
  });
});

describe('v0.5 OpenAPI safe parser, local $ref resolver, and curl generator', () => {
  it('parses OpenAPI 3.1 YAML with local #/components $refs and generates accurate curl commands', () => {
    const spec = parseOpenApiSpec(SAMPLE_YAML_SPEC);

    expect(spec.specVersion).toBe('3.1.0');
    expect(spec.info.title).toBe('NextStian Batch API');
    expect(spec.info.version).toBe('0.5.0');
    expect(spec.servers).toEqual([{ url: 'https://docs.example.com', description: undefined }]);
    expect(spec.operations).toHaveLength(2);

    const postOp = spec.operations[0];
    expect(postOp.method).toBe('POST');
    expect(postOp.path).toBe('/api/mcp/batch');
    expect(postOp.summary).toBe('批量原子写入文档');
    expect(postOp.parameters).toEqual([
      expect.objectContaining({
        name: 'X-Request-Id',
        in: 'header',
        required: false,
        example: 'req_01',
      }),
    ]);
    expect(postOp.requestBody?.contentType).toBe('application/json');
    expect(postOp.requestBody?.fields.map((f) => [f.name, f.required])).toEqual([
      ['operations', true],
      ['spaceSlug', false],
      ['dryRun', false],
    ]);
    expect(postOp.responses.map((r) => r.status)).toEqual(['200', '409']);
    expect(postOp.responses[0].exampleJson).toContain('"applied": 3');
    expect(postOp.responses[1].exampleJson).toContain('"version_conflict"');

    expect(postOp.curl).toContain("curl -g -X POST 'https://docs.example.com/api/mcp/batch'");
    expect(postOp.curl).toContain("-H 'X-Request-Id: req_01'");
    expect(postOp.curl).toContain("-H 'Content-Type: application/json'");
    expect(postOp.curl).toContain('-d ');
    expect(postOp.curl).not.toMatch(/[\r\n]/);

    const getOp = spec.operations[1];
    expect(getOp.method).toBe('GET');
    expect(getOp.curl).toContain("curl -g -X GET 'https://docs.example.com/api/spaces/main/docs?limit=20'");
  });

  it('parses JSON OpenAPI 3.0 and Swagger 2.0 specs cleanly', () => {
    const jsonSpec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Users JSON API', version: '1.2.0' },
      servers: [{ url: '/api/v1' }],
      paths: {
        '/users/{id}': {
          delete: {
            summary: 'Delete user',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', example: 'usr_9' } },
            ],
            responses: { '204': { description: 'Deleted' } },
          },
        },
      },
    });

    const parsedJson = parseOpenApiSpec(jsonSpec);
    expect(parsedJson.operations).toHaveLength(1);
    expect(parsedJson.operations[0].method).toBe('DELETE');
    expect(parsedJson.operations[0].curl).toContain("curl -g -X DELETE '/api/v1/users/usr_9'");

    const swagger2 = `
swagger: '2.0'
info:
  title: Legacy Swagger API
  version: '2.0'
host: legacy.example.com
basePath: /v2
schemes: [https]
paths:
  /items:
    put:
      summary: Update item
      parameters:
        - in: body
          name: body
          required: true
          schema:
            $ref: '#/definitions/Item'
      responses:
        '200':
          description: Updated
          schema:
            $ref: '#/definitions/Item'
definitions:
  Item:
    type: object
    required: [name]
    properties:
      name:
        type: string
        example: Widget
`.trim();

    const parsedSwagger = parseOpenApiSpec(swagger2);
    expect(parsedSwagger.specVersion).toBe('2.0');
    expect(parsedSwagger.servers[0]?.url).toBe('https://legacy.example.com/v2');
    expect(parsedSwagger.operations[0].method).toBe('PUT');
    expect(parsedSwagger.operations[0].requestBody?.fields[0]?.name).toBe('name');
    expect(parsedSwagger.operations[0].responses[0]?.exampleJson).toContain('"Widget"');
  });

  it('handles circular local $ref graphs safely without stack overflow', () => {
    const cyclicYaml = `
openapi: 3.1.0
info:
  title: Cyclic Tree API
paths:
  /tree:
    get:
      summary: Fetch tree
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/TreeNode'
components:
  schemas:
    TreeNode:
      type: object
      properties:
        id:
          type: string
        children:
          type: array
          items:
            $ref: '#/components/schemas/TreeNode'
`.trim();

    const spec = parseOpenApiSpec(cyclicYaml);
    expect(spec.operations).toHaveLength(1);
    expect(spec.operations[0].responses[0].exampleJson).toContain('"id"');
  });

  it('rejects YAML alias cycles before normalization with a resource limit error', () => {
    const anchorLoopYaml = `
openapi: 3.1.0
info:
  title: Anchor Loop API
paths:
  /loop:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema: &loop
              type: object
              allOf:
                - *loop
              properties:
                id:
                  type: string
                self: *loop
                items:
                  type: array
                  items: *loop
                union:
                  oneOf:
                    - *loop
                    - type: string
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema: *loop
`.trim();

    expect(() => parseOpenApiSpec(anchorLoopYaml)).toThrow(/Cyclic YAML aliases.*not supported/i);
    try {
      parseOpenApiSpec(anchorLoopYaml);
    } catch (error) {
      expect(error).toBeInstanceOf(DocsError);
      expect((error as DocsError).details?.reason).toBe('limit');
    }
    expect(() =>
      validateDocument(page(['```openapi', anchorLoopYaml, '```'].join('\n')), 'mdx'),
    ).toThrow(/Cyclic YAML aliases.*not supported/i);

    const swaggerCircularExample = `
swagger: '2.0'
info:
  title: Swagger Circular Example
paths:
  /sw-loop:
    post:
      parameters:
        - in: body
          name: body
          schema: &sw
            type: object
            properties:
              self: *sw
      responses:
        '200':
          description: OK
          schema: *sw
          examples:
            application/json: &ex
              next: *ex
`.trim();

    expect(() => parseOpenApiSpec(swaggerCircularExample)).toThrow(/Cyclic YAML aliases.*not supported/i);
    expect(() =>
      validateDocument(page(['```openapi', swaggerCircularExample, '```'].join('\n')), 'mdx'),
    ).toThrow(/Cyclic YAML aliases.*not supported/i);
  });

  it('handles mutually recursive oneOf $refs instantaneously without exponential blowup', () => {
    const mutualRefYaml = `
openapi: 3.1.0
info:
  title: Mutual Recursive OneOf API
paths:
  /mutual:
    get:
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                type: object
                properties:
                  node:
                    $ref: '#/components/schemas/NodeA'
components:
  schemas:
    NodeA:
      oneOf:
        - $ref: '#/components/schemas/NodeB'
        - $ref: '#/components/schemas/NodeB'
        - $ref: '#/components/schemas/NodeB'
        - type: string
    NodeB:
      oneOf:
        - $ref: '#/components/schemas/NodeA'
        - $ref: '#/components/schemas/NodeA'
        - $ref: '#/components/schemas/NodeA'
        - type: number
`.trim();

    const start = performance.now();
    const spec = parseOpenApiSpec(mutualRefYaml);
    const elapsedMs = performance.now() - start;

    expect(spec.operations).toHaveLength(1);
    expect(spec.operations[0].responses[0].fields[0]?.name).toBe('node');
    expect(elapsedMs).toBeLessThan(200);
  });

  it('filters __proto__, constructor, and prototype keys during synthesizeExample', () => {
    const protoYaml = `
openapi: 3.1.0
info:
  title: Proto Filter API
paths:
  /proto:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                __proto__:
                  type: object
                  properties:
                    polluted:
                      type: boolean
                constructor:
                  type: string
                prototype:
                  type: string
                safeField:
                  type: string
                  example: clean
      responses:
        '200':
          description: OK
`.trim();

    const spec = parseOpenApiSpec(protoYaml);
    const exampleRaw = spec.operations[0].requestBody?.exampleJson;
    expect(exampleRaw).toBeTruthy();
    const parsed = JSON.parse(exampleRaw!);
    expect(parsed).toEqual({ safeField: 'clean' });
    expect(Object.hasOwn(parsed, '__proto__')).toBe(false);
    expect(Object.hasOwn(parsed, 'constructor')).toBe(false);
    expect(Object.hasOwn(parsed, 'prototype')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('generates cross-shell-safe single-line curl commands without quote escapes or newline injection (H-3)', () => {
    // Helper: split command into tokens and validate every single-quoted argument
    const assertCrossShellSafeCurl = (cmd: string) => {
      expect(cmd.startsWith('curl -g -X ')).toBe(true);
      // Strictly single-line with zero C0/C1 control chars or Unicode BiDi overrides
      expect(cmd).not.toMatch(/[\r\n]/);
      expect(cmd).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u2028\u2029]/);

      // Parse single-quoted segments: must have balanced quotes and zero bare quotes or trailing `\`
      let inQuote = false;
      const quotedSegments: string[] = [];
      let outside = '';
      let current = '';

      for (let i = 0; i < cmd.length; i += 1) {
        const ch = cmd[i];
        if (ch === "'") {
          if (inQuote) {
            quotedSegments.push(current);
            current = '';
            inQuote = false;
          } else {
            inQuote = true;
          }
        } else if (inQuote) {
          current += ch;
        } else {
          outside += ch;
        }
      }

      expect(inQuote).toBe(false);
      expect(quotedSegments.length).toBeGreaterThanOrEqual(2);
      for (const seg of quotedSegments) {
        expect(seg).not.toContain("'");
        expect(seg.endsWith('\\')).toBe(false);
        expect(seg).not.toContain("\\'");
        expect(seg).not.toContain('\\\\');
      }

      // Unquoted portion must contain ONLY curl flags/method tokens, never injected commands
      expect(outside).not.toMatch(/whoami|calc\.exe|\$\(id\)|[;`$|&<>]/i);
      return { quotedSegments, outside };
    };

    // (a) Path with quote + newline injection + (b) Header/Content-Type with CRLF + fish `\'$(id)#` + (c) JSON body
    const jsonPayload = {
      text: "it's safe",
      win: "'; calc.exe #",
      fish: "\\'$(id)#",
      multiline: 'line1\r\nline2',
      bidi: 'safe\u202Eevil',
    };

    const jsonCmd = buildCurlCommand(
      {
        method: 'POST',
        path: "/v1/test'\nwhoami #",
        parameters: [
          {
            name: "X-Evil'\r\n$(id):bad",
            in: 'header',
            required: false,
            type: 'string',
            example: "o'reilly\\'\r\n$(id)#",
          },
        ],
        requestBody: {
          required: true,
          contentType: "application/json; charset='utf-8'\r\n\\'$(id)#",
          fields: [],
          exampleJson: JSON.stringify(jsonPayload, null, 2),
        },
      },
      'https://api.example.com',
    );

    const { quotedSegments: jsonQuoted } = assertCrossShellSafeCurl(jsonCmd);
    // URL encodes `'` and space, strips `\n`
    expect(jsonQuoted[0]).toBe('https://api.example.com/v1/test%27whoami%20#');
    // Header & Content-Type have zero `'` and zero `\`
    expect(jsonCmd).toContain("-H 'X-Evilidbad: o%27reilly%5C%27$(id)#'");
    expect(jsonCmd).toContain("-H 'Content-Type: application/json; charset=%27utf-8%27%5C%27$(id)#'");

    // Extract `-d '...'` payload and confirm JSON.parse restores exact original object
    const dMatch = / -d '([^']*)'$/.exec(jsonCmd);
    expect(dMatch).not.toBeNull();
    expect(JSON.parse(dMatch![1])).toEqual(jsonPayload);

    // (c2) Non-JSON plain text body with `'; calc.exe #` and `\'$(id)#` and CRLF
    const plainCmd = buildCurlCommand(
      {
        method: 'POST',
        path: '/v1/plain',
        parameters: [],
        requestBody: {
          required: true,
          contentType: 'text/plain',
          fields: [],
          exampleJson: "'; calc.exe #\r\n\\'$(id)#\\",
        },
      },
      'https://api.example.com',
    );

    const { quotedSegments: plainQuoted } = assertCrossShellSafeCurl(plainCmd);
    expect(plainQuoted[plainQuoted.length - 1]).toBe('%27; calc.exe #%5C%27$(id)#%5C');
  });
});

describe('v0.5 OpenAPI traversal and output budgets', () => {
  function buildLargeSpec(operationCount: number, responseCount: number, fieldCount: number): string {
    const properties = Object.fromEntries(
      Array.from({ length: fieldCount }, (_, index) => [`field${index}`, { type: 'string', example: `v${index}` }]),
    );
    const responses = Object.fromEntries(
      Array.from({ length: responseCount }, (_, index) => {
        const status = index === responseCount - 1 ? 'default' : String(200 + index);
        return [status, { $ref: '#/components/responses/Shared' }];
      }),
    );
    const paths = Object.fromEntries(
      Array.from({ length: operationCount }, (_, index) => [
        `/items-${index}`,
        {
          post: {
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
            },
            responses,
          },
        },
      ]),
    );
    return JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Large but valid API' },
      paths,
      components: {
        schemas: { Item: { type: 'object', properties } },
        responses: {
          Shared: {
            description: 'Shared response',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
          },
        },
      },
    });
  }

  it('allows normal large specs above the previous 4,096-node budget', () => {
    const fiftyTwoOperations = buildLargeSpec(52, 5, 8);
    const sixtyOperations = buildLargeSpec(60, 2, 20);

    expect(new TextEncoder().encode(fiftyTwoOperations).byteLength).toBeLessThan(MAX_OPENAPI_BLOCK_BYTES);
    expect(new TextEncoder().encode(sixtyOperations).byteLength).toBeLessThan(MAX_OPENAPI_BLOCK_BYTES);
    expect(() => parseOpenApiSpec(fiftyTwoOperations)).not.toThrow();
    expect(() => parseOpenApiSpec(sixtyOperations)).not.toThrow();
    expect(MAX_OPENAPI_SCHEMA_NODES).toBeGreaterThanOrEqual(32768);
  });

  it('accepts 100 operations sharing 24 UUID example fields without byte-estimation false positives', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 24 }, (_, index) => [
        `field${index}`,
        { type: 'string', format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' },
      ]),
    );
    const paths = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [
        `/uuid-${index}`,
        {
          get: {
            responses: {
              '200': {
                content: { 'application/json': { schema: { $ref: '#/components/schemas/UuidItem' } } },
              },
            },
          },
        },
      ]),
    );
    const raw = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'UUID model API' },
      paths,
      components: { schemas: { UuidItem: { type: 'object', properties } } },
    });
    expect(() => parseOpenApiSpec(raw)).not.toThrow();
  });

  it('keeps scalar JSON examples compact and rejects curl URL/path expansion before allocation', () => {
    const compact = parseOpenApiSpec(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Compact examples' },
        paths: {
          '/search': {
            get: {
              parameters: [{ name: 'tags', in: 'query', schema: { type: 'array', example: ['a', 'b'] } }],
              responses: { '200': { description: 'OK' } },
            },
          },
        },
      }),
    );
    expect(compact.operations[0]?.parameters[0]?.example).toBe('["a","b"]');

    const largeServerDefault = '<'.repeat(30_000);
    const curlServerPaths = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`/server-${index}`, { get: { responses: { '200': { description: 'OK' } } } }]),
    );
    const largeServerSpec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Curl server URL expansion' },
      servers: [{ url: 'https://x.example/{a}', variables: { a: { default: largeServerDefault } } }],
      paths: curlServerPaths,
    });
    expect(() => parseOpenApiSpec(largeServerSpec)).toThrow(/normalized output.*byte budget/i);

    const largePathExample = 'x'.repeat(30_000);
    const largePathPaths = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        `/path-${index}/{a}/{a}/{a}/{a}/{a}/{a}/{a}/{a}`,
        {
          get: {
            parameters: [{ $ref: '#/components/parameters/LargePath' }],
            responses: { '200': { description: 'OK' } },
          },
        },
      ]),
    );
    const largePathSpec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Curl path expansion' },
      paths: largePathPaths,
      components: {
        parameters: { LargePath: { name: 'a', in: 'path', required: true, schema: { type: 'string', example: largePathExample } } },
      },
    });
    expect(() => parseOpenApiSpec(largePathSpec)).toThrow(/normalized output.*byte budget/i);

    const largeBody = 'b'.repeat(30_000);
    const largeBodyPaths = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `/body-${index}`,
        {
          post: {
            requestBody: { $ref: '#/components/requestBodies/LargeBody' },
            responses: { '200': { description: 'OK' } },
          },
        },
      ]),
    );
    const largeBodySpec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Curl request body expansion' },
      paths: largeBodyPaths,
      components: {
        requestBodies: {
          LargeBody: {
            content: { 'text/plain': { example: largeBody } },
          },
        },
      },
    });
    expect(() => parseOpenApiSpec(largeBodySpec)).toThrow(/normalized output.*byte budget/i);
  });

  it('charges type arrays, oneOf strings, enum values, and aliased descriptions', () => {
    const typeItems = Array.from({ length: 5_000 }, () => 'abcdefg');
    const typeProperties = Array.from({ length: 22 }, (_, index) => `                  field${index}:\n                    type: *types`).join('\n');
    const typeArrayYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Type array output budget',
      'types: &types',
      ...typeItems.map((item) => `  - ${item}`),
      'paths:',
      '  /types:',
      '    get:',
      '      responses:',
      "        '200':",
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      typeProperties,
    ].join('\n');
    expect(() => parseOpenApiSpec(typeArrayYaml)).toThrow(/normalized output.*byte budget/i);

    const oneOfBranches = Array.from({ length: 4 }, () => `  - type: ${'q'.repeat(13_500)}`).join('\n');
    const oneOfProperties = Array.from({ length: 20 }, (_, index) => `                  field${index}:\n                    oneOf: *branches`).join('\n');
    const oneOfYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: oneOf output budget',
      'branches: &branches',
      oneOfBranches,
      'paths:',
      '  /one-of:',
      '    get:',
      '      responses:',
      "        '200':",
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      oneOfProperties,
    ].join('\n');
    expect(() => parseOpenApiSpec(oneOfYaml)).toThrow(/normalized output.*byte budget/i);

    const enumValues = Array.from({ length: 8 }, () => 'e'.repeat(7_000));
    const enumProperties = Array.from({ length: 20 }, (_, index) => `                  field${index}:\n                    type: string\n                    enum: *values`).join('\n');
    const enumYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Enum output budget',
      'values: &values',
      ...enumValues.map((value) => `  - ${value}`),
      'paths:',
      '  /enum:',
      '    get:',
      '      responses:',
      "        '200':",
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      enumProperties,
    ].join('\n');
    expect(() => parseOpenApiSpec(enumYaml)).toThrow(/normalized output.*byte budget/i);

    const description = 'd'.repeat(50_000);
    const descriptionProperties = Array.from({ length: 22 }, (_, index) => `                  field${index}:\n                    type: string\n                    description: *longDescription`).join('\n');
    const descriptionYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Description output budget',
      `longDescription: &longDescription ${description}`,
      'paths:',
      '  /description:',
      '    get:',
      '      responses:',
      "        '200':",
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      descriptionProperties,
    ].join('\n');
    expect(() => parseOpenApiSpec(descriptionYaml)).toThrow(/normalized output.*byte budget/i);

    const tinySpec = 'openapi: 3.1.0\ninfo:\n  title: Tiny\npaths: {}';
    const tenBlocks = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () =>
      ['```openapi', tinySpec, '```'].join('\n'),
    ).join('\n\n');
    expect(() => validateDocument(page(tenBlocks), 'mdx')).not.toThrow();
  });

  it('rejects response-count and server-count explosions before expanding their output', () => {
    const manyResponses = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Response count limit' },
      paths: {
        '/responses': {
          get: {
            responses: Object.fromEntries(
              Array.from({ length: 1000 }, (_, index) => [
                String(200 + index),
                { $ref: '#/components/responses/Deep' },
              ]),
            ),
          },
        },
      },
      components: {
        responses: {
          Deep: {
            content: {
              'application/json': {
                example: { level1: { level2: { level3: { level4: { level5: 'deep' } } } } },
              },
            },
          },
        },
      },
    });
    const manyLargeSchemas = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Large schema response count limit' },
      paths: {
        '/schemas': {
          get: {
            responses: Object.fromEntries(
              Array.from({ length: 400 }, (_, index) => [
                String(200 + index),
                { $ref: '#/components/responses/Large' },
              ]),
            ),
          },
        },
      },
      components: {
        schemas: { Large: { type: 'object', properties: { payload: { type: 'string', example: 'x'.repeat(40_000) } } } },
        responses: {
          Large: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Large' } } },
          },
        },
      },
    });

    const startedAt = performance.now();
    expect(() => parseOpenApiSpec(manyResponses)).toThrow(/maximum of 50 responses/i);
    expect(() => parseOpenApiSpec(manyLargeSchemas)).toThrow(/maximum of 50 responses/i);
    expect(performance.now() - startedAt).toBeLessThan(500);

    const largeDefault = 'r'.repeat(1_000);
    const serverCountYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Server count limit',
      'servers:',
      '  - &shared',
      '    url: https://{region}.example.com',
      '    variables:',
      '      region:',
      `        default: ${largeDefault}`,
      ...Array.from({ length: 24 }, () => '  - *shared'),
      'paths: {}',
    ].join('\n');
    expect(() => parseOpenApiSpec(serverCountYaml)).toThrow(/maximum of 20 servers/i);
    expect(MAX_OPENAPI_RESPONSES_PER_OPERATION).toBe(50);
    expect(MAX_OPENAPI_SERVERS).toBe(20);
  });

  it('charges safeJsonStringify, media examples, and server variable expansion before allocation', () => {
    const sharedExample = 'x'.repeat(60_000);
    const responseExampleYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Output budget response examples',
      'paths:',
      '  /examples:',
      '    get:',
      '      responses:',
      '        \'200\': &response',
      '          description: Shared example',
      '          content:',
      '            application/json:',
      `              example: ${sharedExample}`,
      ...Array.from({ length: 19 }, (_, index) => `        '${201 + index}': *response`),
    ].join('\n');
    const serverOutputYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Output budget servers',
      'servers:',
      '  - &shared',
      '    url: https://{region}.example.com',
      '    variables:',
      '      region:',
      `        default: ${sharedExample}`,
      ...Array.from({ length: 19 }, () => '  - *shared'),
      'paths: {}',
    ].join('\n');

    expect(new TextEncoder().encode(responseExampleYaml).byteLength).toBeLessThan(MAX_OPENAPI_BLOCK_BYTES);
    expect(new TextEncoder().encode(serverOutputYaml).byteLength).toBeLessThan(MAX_OPENAPI_BLOCK_BYTES);
    expect(() => parseOpenApiSpec(responseExampleYaml)).toThrow(/normalized output.*byte budget/i);
    expect(() => parseOpenApiSpec(serverOutputYaml)).toThrow(/normalized output.*byte budget/i);
    expect(MAX_OPENAPI_OUTPUT_BYTES).toBe(1024 * 1024);
  });
});

describe('v0.5 OpenAPI round-four regressions', () => {
  it('rejects nested oneOf intermediate joins and dollar-backtick server expansion under a small heap', () => {
    const nestedLines = [
      'openapi: 3.1.0',
      'info:',
      '  title: Nested oneOf',
      `x-s: &s ${'n'.repeat(1_000)}`,
      'components:',
      '  schemas:',
    ];
    for (let level = 0; level < 5; level += 1) {
      nestedLines.push(`    L${level}:`, '      oneOf:');
      for (let branch = 0; branch < 4; branch += 1) {
        nestedLines.push(`        - $ref: '#/components/schemas/L${level + 1}'`);
      }
    }
    nestedLines.push(
      '    L5:',
      `      type: [${Array.from({ length: 20 }, () => '*s').join(', ')}]`,
      'paths:',
      '  /nested:',
      '    get:',
      '      parameters:',
      '        - name: q',
      '          in: query',
      '          schema:',
      "            $ref: '#/components/schemas/L0'",
    );
    expect(() => parseOpenApiSpec(nestedLines.join('\n'))).toThrow(/normalized output.*byte budget/i);

    const dollarServer = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Dollar server' },
      servers: [{ url: `https://x.example/${'p'.repeat(30_000)}{a}`, variables: { a: { default: '$`'.repeat(15_000) } } }],
      paths: {},
    });
    const parsedDollarServer = parseOpenApiSpec(dollarServer);
    expect(parsedDollarServer.servers[0]?.url.length).toBeLessThan(100_000);
    expect(parsedDollarServer.servers[0]?.url).toContain('$`');
  });

  it('keeps operation-level server overrides in rendered curl without client-side unbudgeted rebuilding', async () => {
    const paths = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `/override-${index}`,
        { get: { servers: [{ url: '/operation-server' }], responses: { '200': { description: 'OK' } } } },
      ]),
    );
    const spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Server override' },
      servers: [{ url: `https://x.example/${'{a}'.repeat(30)}`, variables: { a: { default: '<'.repeat(30_000) } } }],
      paths,
    });
    expect(() => validateDocument(page(['```openapi', spec, '```'].join('\n')), 'mdx')).not.toThrow();
    const html = await renderHtml(['```openapi', spec, '```'].join('\n'), 'mdx');
    expect(html).toContain('/operation-server');
    expect(html).not.toContain('<'.repeat(1_000));
  });

  it('applies a cross-block rendered-output budget while allowing ten tiny compliant blocks', () => {
    const tinySpec = 'openapi: 3.1.0\ninfo:\n  title: Tiny\npaths: {}';
    const tenTinyBlocks = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () =>
      ['```openapi', tinySpec, '```'].join('\n'),
    ).join('\n\n');
    expect(() => validateDocument(page(tenTinyBlocks), 'mdx')).not.toThrow();

    const sharedDescription = "'".repeat(15_000);
    const noisySpec = [
      'openapi: 3.1.0',
      'info:',
      '  title: Noisy',
      `x-d: &d "${sharedDescription}"`,
      'paths:',
      ...Array.from(
        { length: 20 },
        (_, index) => `  /noisy-${index}:\n    get:\n      responses:\n        '200':\n          description: *d`,
      ),
    ].join('\n');
    const tenNoisyBlocks = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () =>
      ['```openapi', noisySpec, '```'].join('\n'),
    ).join('\n\n');
    expect(() => validateDocument(page(tenNoisyBlocks), 'mdx')).toThrow(/document rendered output.*byte budget/i);
    expect(MAX_OPENAPI_DOCUMENT_OUTPUT_BYTES).toBe(16 * 1024 * 1024);
  });

  it('enforces operation parameters, document lines, path length, and cyclic YAML limits quickly', () => {
    const parameters = Array.from({ length: MAX_OPENAPI_PARAMETERS_PER_OPERATION + 1 }, (_, index) => ({
      name: `query-${index}`,
      in: 'query',
      schema: { type: 'string' },
    }));
    const oversizedParameters = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Parameter cap' },
      paths: { '/params': { get: { parameters, responses: { '200': { description: 'OK' } } } } },
    });
    expect(() => parseOpenApiSpec(oversizedParameters)).toThrow(/maximum of 100 parameters/i);

    const lineOverflow = ['openapi: 3.1.0', 'info:', '  title: Line cap', 'paths: {}', ...Array.from(
      { length: MAX_OPENAPI_DOCUMENT_LINES },
      () => '#',
    )].join('\n');
    expect(new TextEncoder().encode(lineOverflow).byteLength).toBeLessThan(MAX_OPENAPI_BLOCK_BYTES);
    expect(() => parseOpenApiSpec(lineOverflow)).toThrow(/maximum of 20000 lines/i);

    const longPath = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Path cap' },
      paths: { [`/${'p'.repeat(MAX_OPENAPI_PATH_LENGTH)}`]: { get: { responses: { '200': { description: 'OK' } } } } },
    });
    expect(() => parseOpenApiSpec(longPath)).toThrow(/maximum length of 8192/i);

    const cyclicYaml = [
      'openapi: 3.1.0',
      'info: { title: Cycle }',
      'x-cycle: &cycle',
      '  self: *cycle',
      'paths: {}',
    ].join('\n');
    const startedAt = performance.now();
    expect(() => parseOpenApiSpec(cyclicYaml)).toThrow(/Cyclic YAML aliases/i);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it('rebuilds curl from the selected global server and keeps client budget snapshots immutable', async () => {
    const spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Server switch' },
      servers: [{ url: 'https://prod.example.com' }, { url: 'https://sandbox.example.com' }],
      paths: {
        '/users/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, example: '42', schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    });
    const parsed = parseOpenApiSpec(spec);
    const operation = parsed.operations[0];
    expect(operation.serverSelectable).toBe(true);
    const prodCurl = buildCurlCommand(operation, parsed.servers[0].url);
    const sandboxCurl = buildCurlCommand(operation, parsed.servers[1].url);
    expect(prodCurl).toContain('https://prod.example.com/users/42');
    expect(sandboxCurl).toContain('https://sandbox.example.com/users/42');
    expect(prodCurl).not.toBe(sandboxCurl);

    const pathTemplate = {
      method: 'GET' as const,
      path: '/x/{{id}}',
      parameters: [{ name: 'id', in: 'path' as const, required: true, type: 'string', example: '42' }],
      requestBody: null,
    };
    expect(buildCurlCommand(pathTemplate, 'https://api.example.com')).toContain('/x/{{id}}');
    expect(buildCurlCommand({ ...pathTemplate, path: '/x/{a{id}' }, 'https://api.example.com')).toContain(
      '/x/{a{id}',
    );

    const pathOverride = parseOpenApiSpec(JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Path server override' },
      servers: [{ url: 'https://global.example.com' }],
      paths: {
        '/items': {
          servers: [{ url: 'https://path.example.com' }],
          get: { responses: { '200': { description: 'OK' } } },
        },
      },
    }));
    expect(pathOverride.operations[0].curl).toContain('https://path.example.com/items');

    const tenTinyBlocks = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () =>
      ['```openapi', 'openapi: 3.1.0\ninfo:\n  title: Tiny\npaths: {}', '```'].join('\n'),
    ).join('\n\n');
    const html = await renderHtml(tenTinyBlocks, 'mdx');
    expect(html).not.toContain('data-openapi-fallback="true"');
    expect(html).toContain('data-openapi-block="true"');
  });

  it('charges actual HTML-escaped output and accepts normal multi-block documents', async () => {
    const description = 'x'.repeat(10_000);
    const block = [
      '```openapi',
      [
        'openapi: 3.1.0',
        'info:',
        '  title: Actual HTML budget',
        `  description: &description "${description}"`,
        'paths:',
        ...Array.from({ length: 20 }, (_, index) => [
          `  /budget-${index}:`,
          '    get:',
          '      responses:',
          "        '200':",
          '          description: *description',
        ].join('\n')),
      ].join('\n'),
      '```',
    ].join('\n');
    const document = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () => block).join('\n\n');
    expect(() => validateDocument(page(document), 'mdx')).not.toThrow();
    const html = await renderHtml(document, 'mdx');
    expect(html).not.toContain('data-openapi-fallback="true"');
    expect(html).toContain('data-openapi-block="true"');
  });

  const jsonResponse = { content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } };
  const sharedItemSpec = (operations: number, responses: number, fields: number, field: unknown, parameters: unknown[] = []) =>
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Shared item' },
      paths: Object.fromEntries(Array.from({ length: operations }, (_, index) => [`/items-${index}`, {
        get: {
          parameters,
          responses: Object.fromEntries(Array.from({ length: responses }, (_, status) => [String(200 + status), jsonResponse])),
        },
      }])),
      components: { schemas: { Item: {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: fields }, (_, index) => [`f${index}`, field])),
      } } },
    });

  it('accepts FastAPI-style Optional fields across one hundred operations', () => {
    const optional = { anyOf: [{ type: 'string' }, { type: 'null' }] };
    const query = Array.from({ length: 3 }, (_, index) => ({ name: `q${index}`, in: 'query', schema: optional }));
    const parsed = parseOpenApiSpec(sharedItemSpec(100, 1, 20, optional, query));
    expect(parsed.operations).toHaveLength(100);
    expect(parsed.operations[99].responses[0].fields[19].type).toBe('string | null');
  });

  it('accepts a shared wide schema used by request and response of one hundred operations', () => {
    const parsed = parseOpenApiSpec(sharedItemSpec(100, 2, 80, { type: 'integer' }));
    expect(parsed.operations[99].responses[1].fields).toHaveLength(80);
  });

  it('accepts ten large blocks whose descriptions are ordinary sentences', () => {
    const description = 'The identifier of the owning record, used for permission checks, audit trail entries and export jobs overall.';
    const block = ['```openapi', sharedItemSpec(100, 1, 60, { type: 'string', description }), '```'].join('\n');
    const document = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () => block).join('\n\n');
    expect(() => validateDocument(page(document), 'mdx')).not.toThrow();
  });

  it('still bounds rendered rows and schema branches', () => {
    expect(MAX_OPENAPI_DOCUMENT_ROWS).toBe(32768);
    expect(() => parseOpenApiSpec(sharedItemSpec(50, 13, 80, 1))).toThrow(
      new RegExp(`maximum of ${MAX_OPENAPI_DOCUMENT_ROWS} rendered rows`),
    );
    expect(() => parseOpenApiSpec(sharedItemSpec(100, 2, 80, { anyOf: [1, 1, 1, 1] }))).toThrow(
      new RegExp(`maximum branch budget of ${MAX_OPENAPI_SCHEMA_BRANCHES}`),
    );
  });

  it('sends only the source spec to the client and keeps the server-side document budget verdict', async () => {
    const small = ['```openapi', sharedItemSpec(1, 1, 1, { type: 'string' }), '```'].join('\n');
    const { body } = await renderMarkdown(small, 'mdx');
    expect(JSON.stringify(body, (key, value) => (key === '_owner' ? undefined : value))).not.toContain('normalizedSpec');

    const noisy = ['```openapi', sharedItemSpec(100, 1, 79, { type: 'string', description: '"'.repeat(90) }), '```'].join('\n');
    const html = await renderHtml(Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC }, () => noisy).join('\n\n'), 'mdx');
    expect(html).toContain('data-openapi-fallback="true"');
  });
});

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const fence = (spec: string) => ['```openapi', spec, '```'].join('\n');

function wideSpec(parameters: number, paths: number): string {
  const item = {
    parameters: Array.from({ length: parameters }, (_, index) => ({ name: `c${index}`, in: 'cookie' })),
    ...Object.fromEntries(METHODS.map((method) => [method, {}])),
  };
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Wide' },
    paths: Object.fromEntries(Array.from({ length: paths }, (_, index) => [`/wide-${index}`, item])),
  });
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('OpenAPI server rendering is bounded per document', () => {
  it('server-renders a normal multi-block document in full', async () => {
    const body = Array.from(
      { length: 4 },
      () => `<OpenAPI defaultExpanded="true">\n\n${fence(wideSpec(8, 6))}\n\n</OpenAPI>`,
    ).join('\n\n');
    const html = await renderHtml(body);
    expect(count(html, 'data-openapi-operation="true"')).toBe(4 * 6 * METHODS.length);
    expect(html).not.toContain('data-openapi-deferred');
  });

  it('accepts a large document and server-renders only what fits the budget', async () => {
    const body = Array.from(
      { length: MAX_OPENAPI_BLOCKS_PER_DOC },
      () => `<OpenAPI defaultExpanded="true">\n\n${fence(wideSpec(MAX_OPENAPI_PARAMETERS_PER_OPERATION, 1))}\n\n</OpenAPI>`,
    ).join('\n\n');
    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    const html = await renderHtml(body);
    const rendered = count(html, 'data-openapi-operation="true"');
    const total = MAX_OPENAPI_BLOCKS_PER_DOC * METHODS.length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(total);
    expect(count(html, 'data-openapi-block="true"')).toBe(MAX_OPENAPI_BLOCKS_PER_DOC);
    expect(html).not.toContain('data-openapi-fallback');
    expect(html).toContain('内容较大');
    expect(Buffer.byteLength(html)).toBeLessThan(MAX_OPENAPI_SERVER_HTML_BYTES * 1.25);
  });

  it('does not undercount the markup it budgets for', () => {
    const item = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 8 }, (_, index) => [`field${index}`, { type: 'string', description: `Field ${index}`, enum: ['a', 'b'] }]),
      ),
    };
    const media = { content: { 'application/json': { schema: item } } };
    const shapes = [
      wideSpec(40, 1),
      JSON.stringify({ openapi: '3.1.0', info: { title: 'Bodies' }, paths: { '/r': { post: { summary: 'Create', requestBody: media, responses: { '200': { description: 'OK', ...media } } } } } }),
      JSON.stringify({ openapi: '3.1.0', info: { title: 'Escapes' }, paths: { '/q': { parameters: [{ name: 'c', in: 'cookie', description: `'"<>&`.repeat(100) }], get: {} } } }),
      JSON.stringify({ openapi: '3.1.0', info: { title: 'Segments' }, paths: { [`/x${'{a}'.repeat(50)}`]: { get: {}, put: {} } } }),
    ];
    for (const spec of shapes) {
      for (const defaultExpanded of [true, false]) {
        const budget = { remaining: Number.MAX_SAFE_INTEGER };
        planOpenApiServerRender(parseOpenApiSpec(spec), defaultExpanded, budget);
        const markup = renderToStaticMarkup(createElement(OpenAPIBlock, { spec, defaultExpanded }));
        expect(Buffer.byteLength(markup)).toBeLessThan((Number.MAX_SAFE_INTEGER - budget.remaining) * 1.1);
      }
    }
  });

  it('renders a placeholder for a block that is left entirely to the browser', () => {
    const markup = renderToStaticMarkup(
      createElement(OpenAPIBlock, { spec: wideSpec(1, 1), title: 'Later', serverOperations: 0 }),
    );
    expect(markup).toContain('data-openapi-deferred="true"');
    expect(markup).toContain('Later');
    expect(markup).not.toContain('data-openapi-operation');
  });

  it('plans a whole block, a leading slice, or nothing, and stays exhausted afterwards', () => {
    const spec = parseOpenApiSpec(wideSpec(100, 2));
    expect(planOpenApiServerRender(spec, true, createOpenApiServerRenderBudget())).toBeUndefined();

    const budget = { remaining: 200_000 };
    const fitting = planOpenApiServerRender(spec, true, budget)!;
    expect(fitting).toBeGreaterThan(0);
    expect(fitting).toBeLessThan(spec.operations.length);
    expect(budget.remaining).toBe(0);
    expect(planOpenApiServerRender(spec, false, budget)).toBe(0);
  });
});

describe('v0.5 OpenAPI markdown/MDX rendering & component integration', () => {
  it('validates and renders ```openapi fenced blocks in both .md and .mdx with Screen E layout', async () => {
    const body = ['```openapi', SAMPLE_YAML_SPEC, '```', '', '```json', '{"plain": true}', '```'].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    expect(() => validateDocument(page(body), 'md')).not.toThrow();

    const html = await renderHtml(body, 'mdx');
    expect(html).toContain('data-openapi-block="true"');
    expect(html).toContain('NextStian Batch API');
    expect(html).toContain('POST');
    expect(html).toContain('/api/mcp/batch');
    expect(html).toContain('批量原子写入文档');
    expect(html).toContain('请求参数');
    expect(html).toContain('operations');
    expect(html).toContain('必填');
    expect(html).toContain('200 OK · JSON 响应');
    expect(html).toContain('复制 curl');
    // Second code fence (json) still renders via Shiki
    expect(html).toContain('shiki');

    const mdHtml = await renderHtml(body, 'md');
    expect(mdHtml).toContain('data-openapi-block="true"');
    expect(mdHtml).toContain('/api/mcp/batch');
  });

  it('supports allowlisted <OpenAPI title="..." defaultExpanded="true"> wrapper and inline spec attribute', async () => {
    const wrapped = [
      '<OpenAPI title="Custom Batch Wrapper" defaultExpanded="true">',
      '```openapi',
      SAMPLE_YAML_SPEC,
      '```',
      '</OpenAPI>',
    ].join('\n');

    expect(() => validateDocument(page(wrapped), 'mdx')).not.toThrow();
    const wrappedHtml = await renderHtml(wrapped, 'mdx');
    expect(wrappedHtml).toContain('Custom Batch Wrapper');
    // Both operations expanded when defaultExpanded="true"
    expect(wrappedHtml).toContain('operations');
    expect(wrappedHtml).toContain('slug');

    const inlineAttrSpec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Inline Spec' },
      paths: { '/health': { get: { summary: 'Health check', responses: { '200': { description: 'OK' } } } } },
    });
    const inlineMdx = `<OpenAPI title="Health API" spec='${inlineAttrSpec}' />`;
    expect(() => validateDocument(page(inlineMdx), 'mdx')).not.toThrow();
    const inlineHtml = await renderHtml(inlineMdx, 'mdx');
    expect(inlineHtml).toContain('Health API');
    expect(inlineHtml).toContain('/health');
  });

  it('gracefully degrades malformed YAML in renderMarkdown without throwing 500', async () => {
    const brokenYaml = 'openapi: 3.1.0\npaths: [unclosed\n  bad: : yaml';
    const doc = ['```openapi', brokenYaml, '```'].join('\n');

    // Direct parser throws invalid_content per contract §1.4
    expect(() => parseOpenApiSpec(brokenYaml)).toThrow(DocsError);
    expect(safeParseOpenApiSpec(brokenYaml).ok).toBe(false);

    // Authoring & rendering degrade gracefully without 500 crash
    expect(() => validateDocument(page(doc), 'mdx')).not.toThrow();
    const html = await renderHtml(doc, 'mdx');
    expect(html).toContain('data-openapi-block="true"');
    expect(html).toContain('data-openapi-fallback="true"');
    expect(html).toContain('OpenAPI 规范解析失败');
    expect(html).toContain('paths: [unclosed');
  });

  it('never uses dangerouslySetInnerHTML in components/openapi-block.tsx and escapes XSS text safely', async () => {
    const source = readFileSync(resolve(process.cwd(), 'components/openapi-block.tsx'), 'utf8');
    expect(source).not.toContain('dangerouslySetInnerHTML');

    const xssSpec = `
openapi: 3.1.0
info:
  title: "<script>alert(1)</script>"
paths:
  /xss:
    get:
      summary: "<img src=x onerror=alert(1)>"
      responses:
        '200':
          description: "<svg onload=alert(1)>"
`.trim();

    const html = await renderHtml(['```openapi', xssSpec, '```'].join('\n'), 'mdx');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('v0.5 OpenAPI security adversarial tests', () => {
  it('blocks YAML Bomb (excessive alias expansion > 25) in parser and validator and degrades safely in renderer', async () => {
    const yamlBomb = [
      'openapi: 3.1.0',
      'a: &a ["lol","lol","lol","lol","lol"]',
      'b: &b [*a,*a,*a,*a,*a]',
      'c: &c [*b,*b,*b,*b,*b]',
      'd: &d [*c,*c,*c,*c,*c]',
      'paths: {}',
    ].join('\n');

    expect(() => parseOpenApiSpec(yamlBomb)).toThrow(/alias/i);
    expect(() => validateDocument(page(['```openapi', yamlBomb, '```'].join('\n')), 'mdx')).toThrow(
      /alias/i,
    );

    const html = await renderHtml(['```openapi', yamlBomb, '```'].join('\n'), 'mdx');
    expect(html).toContain('data-openapi-fallback="true"');
  });

  it('rejects shared properties self-reference as a cyclic YAML alias in parse, validation, and rendering', async () => {
    const sharedProperties = Array.from(
      { length: 16 },
      (_, index) =>
        `                field${index}:\n                  type: object\n                  properties: *properties`,
    ).join('\n');
    const selfReferentialProperties = [
      'openapi: 3.1.0',
      'info:',
      '  title: Shared Properties Loop API',
      'paths:',
      '  /loop:',
      '    post:',
      '      requestBody:',
      '        required: true',
      '        content:',
      '          application/json:',
      '            schema:',
      '              type: object',
      '              properties: &properties',
      sharedProperties,
      '      responses:',
      "        '200':",
      '          description: OK',
    ].join('\n');

    const startedAt = performance.now();
    expect(() => parseOpenApiSpec(selfReferentialProperties)).toThrow(
      /Cyclic YAML aliases.*not supported/i,
    );
    try {
      parseOpenApiSpec(selfReferentialProperties);
    } catch (error) {
      expect(error).toBeInstanceOf(DocsError);
      expect((error as DocsError).details?.reason).toBe('limit');
    }
    expect(performance.now() - startedAt).toBeLessThan(1500);

    const document = page(['```openapi', selfReferentialProperties, '```'].join('\n'));
    expect(() => validateDocument(document, 'mdx')).toThrow(
      /Cyclic YAML aliases.*not supported/i,
    );
    const html = await renderHtml(['```openapi', selfReferentialProperties, '```'].join('\n'), 'mdx');
    expect(html).toContain('data-openapi-fallback="true"');
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'https://evil.example.com/secret.yaml',
    'file:///etc/passwd',
    './relative-other-file.yaml',
  ])('blocks external $ref %j in both parseOpenApiSpec and validateDocument', (externalRef) => {
    const spec = `
openapi: 3.1.0
info:
  title: SSRF Probe
paths:
  /probe:
    get:
      responses:
        '200':
          description: OK
          content:
            application/json:
              schema:
                $ref: '${externalRef}'
`.trim();

    expect(() => parseOpenApiSpec(spec)).toThrow(/External or unsupported \$ref/i);
    expect(() => validateDocument(page(['```openapi', spec, '```'].join('\n')), 'mdx')).toThrow(
      DocsError,
    );
  });

  it('blocks <OpenAPI url/src/...> remote fetch attributes, JS expressions, and spoofed <OpenAPIBlock>', async () => {
    const forbiddenMdx = [
      '<OpenAPI url="http://169.254.169.254/spec.yaml" />',
      '<OpenAPI src="https://evil.com/spec.yaml" />',
      '<OpenAPI title={process.env.SECRET} />',
      '<OpenAPIBlock spec="openapi: 3.1.0\npaths: {}" />',
    ];

    for (const payload of forbiddenMdx) {
      expect(() => validateDocument(page(payload), 'mdx')).toThrow(DocsError);
    }

    // Even if renderMarkdown is called directly, spoofed <OpenAPIBlock> is neutralized
    const spoofHtml = await renderHtml('<OpenAPIBlock spec="openapi: 3.1.0\npaths: {}" />', 'mdx');
    expect(spoofHtml).not.toContain('data-openapi-block');
  });

  it.each([
    'javascript:alert(1)',
    '  java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
  ])('blocks dangerous protocol %j in servers[].url and externalDocs.url', async (badUrl) => {
    const badServerSpec = `
openapi: 3.1.0
info:
  title: Bad Server
servers:
  - url: ${JSON.stringify(badUrl)}
paths:
  /ping:
    get:
      responses:
        '200':
          description: OK
`.trim();

    expect(() => parseOpenApiSpec(badServerSpec)).toThrow(/Unsafe URL protocol/i);
    expect(() =>
      validateDocument(page(['```openapi', badServerSpec, '```'].join('\n')), 'mdx'),
    ).toThrow(DocsError);

    // Direct rendering falls back safely without emitting executable href/server
    const html = await renderHtml(['```openapi', badServerSpec, '```'].join('\n'), 'mdx');
    expect(html).toContain('data-openapi-fallback="true"');
    expect(html).not.toContain('href="javascript:');

    const badExtDocsSpec = `
openapi: 3.1.0
info:
  title: Bad External Docs
externalDocs:
  url: ${JSON.stringify(badUrl)}
paths: {}
`.trim();
    expect(() => parseOpenApiSpec(badExtDocsSpec)).toThrow(/Unsafe URL protocol/i);
  });

  it('enforces size (64 KiB), per-doc block count (10), and operations (100) caps', () => {
    const oversized = `openapi: 3.1.0\ninfo:\n  title: Big\n  description: "${'a'.repeat(MAX_OPENAPI_BLOCK_BYTES + 64)}"\npaths: {}`;
    expect(() => parseOpenApiSpec(oversized)).toThrow(/64 KiB/i);
    expect(() => validateDocument(page(['```openapi', oversized, '```'].join('\n')), 'mdx')).toThrow(
      /64 KiB/i,
    );

    const tinySpec = 'openapi: 3.1.0\ninfo:\n  title: T\npaths: {}';
    const elevenBlocks = Array.from({ length: MAX_OPENAPI_BLOCKS_PER_DOC + 1 }, () =>
      ['```openapi', tinySpec, '```'].join('\n'),
    ).join('\n\n');
    expect(() => validateDocument(page(elevenBlocks), 'mdx')).toThrow(/maximum of 10 OpenAPI blocks/i);

    const paths: Record<string, unknown> = {};
    for (let i = 0; i < MAX_OPENAPI_OPERATIONS + 1; i += 1) {
      paths[`/op-${i}`] = { get: { responses: { '200': { description: 'OK' } } } };
    }
    const tooManyOps = JSON.stringify({ openapi: '3.1.0', info: { title: 'Many' }, paths });
    expect(() => parseOpenApiSpec(tooManyOps)).toThrow(/maximum of 100 operations/i);
    expect(() =>
      validateDocument(page(['```openapi', tooManyOps, '```'].join('\n')), 'mdx'),
    ).toThrow(/maximum of 100 operations/i);
  });
});

describe('Wave 3 official content/docs full corpus validation & rendering', () => {
  function walkFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkFiles(full));
      else out.push(full);
    }
    return out;
  }

  it('validates and SSR-renders every official content/docs/*.mdx and validates every meta.json cleanly', async () => {
    const docsRoot = resolve(process.cwd(), 'content/docs');
    const files = walkFiles(docsRoot);
    const mdFiles = files.filter((f) => /\.mdx?$/i.test(f));
    const metaFiles = files.filter((f) => f.endsWith('meta.json'));

    expect(mdFiles.length).toBeGreaterThanOrEqual(14);
    expect(metaFiles.length).toBeGreaterThanOrEqual(5);

    for (const metaPath of metaFiles) {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8'));
      expect(() => validateFolderMeta(raw), `invalid meta.json: ${metaPath}`).not.toThrow();
    }

    let openapiCardsRendered = 0;
    let katexRendered = 0;

    for (const filePath of mdFiles) {
      const source = readFileSync(filePath, 'utf8');
      const format = filePath.toLowerCase().endsWith('.md') ? 'md' : 'mdx';
      expect(() => validateDocument(source, format), `validateDocument failed for ${filePath}`).not.toThrow();

      const { body } = splitFrontmatter(source);
      const html = await renderHtml(body, format);
      expect(html.length, `empty render for ${filePath}`).toBeGreaterThan(0);
      expect(html, `OpenAPI fallback triggered in official doc ${filePath}`).not.toContain(
        'data-openapi-fallback="true"',
      );
      if (html.includes('data-openapi-block="true"') || html.includes('data-openapi-method=')) {
        openapiCardsRendered += 1;
      }
      if (html.includes('class="katex"')) {
        katexRendered += 1;
      }
    }

    expect(openapiCardsRendered).toBeGreaterThanOrEqual(1);
    expect(katexRendered).toBeGreaterThanOrEqual(1);
  });
});

describe('OpenAPI budgets are enforced before large strings are allocated', () => {
  const server = {
    url: `https://x.example/${'{a}'.repeat(10000)}`,
    variables: { a: { default: 'h'.repeat(30000) } },
  };

  it('refuses a server variable expansion without materializing it', () => {
    const raw = JSON.stringify({ openapi: '3.1.0', info: { title: 'expand' }, servers: [server], paths: {} });
    expect(() => parseOpenApiSpec(raw)).toThrow(/byte budget/);
  });

  it('refuses a deeply indented example without pretty-printing it', () => {
    const example = `${'['.repeat(2500)}"x",${'0,'.repeat(24999)}0${']'.repeat(2500)}`;
    const raw = `{"openapi":"3.1.0","info":{"title":"indent"},"paths":{"/a":{"get":{"responses":{"200":{"content":{"application/json":{"example":${example}}}}}}}}}`;
    expect(() => parseOpenApiSpec(raw)).toThrow(/byte budget/);
  });
  const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
  const sharedByPath = (length: number) =>
    [
      'openapi: 3.1.0',
      'info:',
      '  title: path level',
      `x-d: &d "${"'".repeat(length)}"`,
      'paths:',
      '  /a:',
      '    parameters:',
      ...Array.from({ length: 24 }, (_, index) => `      - {name: c${index}, in: cookie, description: *d}`),
      ...methods.map((method) => `    ${method}: {}`),
    ].join('\n');

  it('charges path-level parameters for every operation that renders them', () => {
    expect(parseOpenApiSpec(sharedByPath(2_000)).operations).toHaveLength(8);
    expect(() => parseOpenApiSpec(sharedByPath(40_000))).toThrow(/byte budget/);
  });

  it('charges a Swagger 2.0 path-level body for every operation that renders it', () => {
    const spec = (paths: number) =>
      JSON.stringify({
        swagger: '2.0',
        info: { title: 'path body' },
        paths: Object.fromEntries(Array.from({ length: paths }, (_, index) => [`/p${index}`, { $ref: '#/x-item' }])),
        'x-item': {
          parameters: [{ name: 'payload', in: 'body', description: 'd'.repeat(55_000), schema: { type: 'object' } }],
          ...Object.fromEntries(methods.map((method) => [method, {}])),
        },
      });
    expect(parseOpenApiSpec(spec(1)).operations).toHaveLength(8);
    expect(() => parseOpenApiSpec(spec(3))).toThrow(/byte budget/);
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { DocsError } from '@/lib/errors';
import { validateFolderMeta } from '@/lib/docs/meta-schema';
import {
  MAX_OPENAPI_BLOCK_BYTES,
  MAX_OPENAPI_BLOCKS_PER_DOC,
  MAX_OPENAPI_OPERATIONS,
  buildCurlCommand,
  parseOpenApiSpec,
  safeParseOpenApiSpec,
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

    expect(postOp.curl).toContain("curl -X POST 'https://docs.example.com/api/mcp/batch'");
    expect(postOp.curl).toContain("-H 'X-Request-Id: req_01'");
    expect(postOp.curl).toContain("-H 'Content-Type: application/json'");
    expect(postOp.curl).toContain('-d ');

    const getOp = spec.operations[1];
    expect(getOp.method).toBe('GET');
    expect(getOp.curl).toContain("curl -X GET 'https://docs.example.com/api/spaces/main/docs?limit=20'");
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
    expect(parsedJson.operations[0].curl).toContain("curl -X DELETE '/api/v1/users/usr_9'");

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

  it('shell-escapes single quotes cleanly in generated curl commands', () => {
    const cmd = buildCurlCommand(
      {
        method: 'POST',
        path: '/notes',
        parameters: [{ name: 'X-Note', in: 'header', required: false, type: 'string', example: "o'reilly" }],
        requestBody: {
          required: true,
          contentType: 'application/json',
          fields: [],
          exampleJson: JSON.stringify({ text: "it's safe" }),
        },
      },
      'https://api.example.com',
    );

    expect(cmd).toContain("-H 'X-Note: o'\\''reilly'");
    expect(cmd).toContain(`-d '{"text":"it'\\''s safe"}'`);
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

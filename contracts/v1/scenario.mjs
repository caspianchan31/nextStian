/**
 * Conformance run for contract version 1: drives every REST operation and every MCP tool through
 * the typed client and validates each real response against the contract.
 *
 * `tests/sdk-contract.test.ts` runs it against the route handlers and `scripts/sdk-contract.mjs`
 * against a running server with the packed client. The instance must have no users yet.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Webhook } from 'standardwebhooks';
import { documents, validate } from './validate.mjs';

export const BODY_MARKER = 'CONTRACT_BODY_MARKER';
export const QUERY_MARKER = 'CONTRACT_QUERY_MARKER';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const rest = documents['rest.json'];
const mcpResults = documents['mcp-results.json'];
const errorBody = { $ref: '#/components/schemas/ErrorBody' };

const operations = Object.entries(rest.paths).flatMap(([template, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    method: method.toUpperCase(),
    pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`),
    operation,
  })),
);

/** Wraps `fetch` so every REST exchange of the client is checked against `rest.json`. */
function checkedFetch(fetchImpl, mismatches, covered) {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const match = operations.find((entry) => entry.method === method && entry.pattern.test(url.pathname));
    if (!match) {
      mismatches.push(`${method} ${url.pathname}: not in rest.json`);
      return response;
    }
    const { operation } = match;
    const id = operation.operationId;
    const declared = new Set((operation.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name));
    for (const key of url.searchParams.keys()) {
      if (!declared.has(key)) mismatches.push(`${id}: query parameter "${key}" is not in the contract`);
    }
    if (init?.body) {
      const schema = operation.requestBody?.content['application/json'].schema;
      if (!schema) mismatches.push(`${id}: request body is not in the contract`);
      else mismatches.push(...validate(schema, JSON.parse(init.body), 'rest.json', `${id} request`));
    }
    const body = await response.clone().json().catch(() => undefined);
    const success = operation.responses[String(response.status)];
    if (response.ok && !success) mismatches.push(`${id}: status ${response.status} is not in the contract`);
    const schema = success ? success.content['application/json'].schema : errorBody;
    mismatches.push(...validate(schema, body, 'rest.json', `${id} ${response.status}`));
    if (response.ok) covered.add(id);
    return response;
  };
}

/** Wraps a connected MCP client so every tool result is checked against `mcp-results.json`. */
function checkedMcp(client, mismatches, covered) {
  return {
    async callTool(params) {
      const result = await client.callTool(params);
      const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
      let value = text;
      const schema = mcpResults.tools[params.name];
      if (result.isError || schema.type !== 'string') {
        try {
          value = JSON.parse(text);
        } catch {
          mismatches.push(`${params.name}: result is not JSON: ${text.slice(0, 300)}`);
          return result;
        }
      }
      if (result.isError) {
        mismatches.push(...validate(errorBody, value, 'rest.json', `${params.name} error`));
      } else {
        mismatches.push(...validate(schema, value, 'mcp-results.json', params.name));
        covered.add(params.name);
      }
      return result;
    },
  };
}

async function verifyOwnWebhook(sdk) {
  const secret = `whsec_${randomBytes(32).toString('hex')}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const id = `msg_${randomBytes(6).toString('hex')}`;
  const rawBody = JSON.stringify({ version: '1', id, event: 'webhook.ping', timestamp });
  const headers = {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': new Webhook(secret).sign(id, new Date(timestamp * 1000), rawBody),
  };
  const store = sdk.createMemoryReplayStore();
  const first = await sdk.verifyWebhook({ secret, headers, rawBody, store });
  assert.equal(first.status, 'new');
  assert.equal((await sdk.verifyWebhook({ secret, headers, rawBody, store })).status, 'in_progress');
  await first.complete();
  assert.equal((await sdk.verifyWebhook({ secret, headers, rawBody, store })).status, 'processed');
  await assert.rejects(sdk.verifyWebhook({ secret, headers, rawBody: `${rawBody} `, store }), {
    code: 'invalid_signature',
  });
}

/** Has the server send a test event to `receiver` and verifies what arrived. */
async function deliverToReceiver({ sdk, fetch, baseUrl, cookie, receiver }) {
  const post = (suffix, body) =>
    fetch(`${baseUrl}/api/admin/spaces/main/webhooks${suffix}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  // A custom secret that looks like base64 but does not decode strictly.
  const secret = 'whsec_abcdefghijklmnopqrstuvwxyz==';
  const created = await post('', { name: 'Contract', url: receiver.url, events: ['doc.updated'], secret });
  assert.equal(created.status, 201, `creating the webhook failed: ${await created.clone().text()}`);
  const tested = await post(`/${(await created.json()).webhook.id}/test`, {});
  assert.equal(tested.status, 200, `testing the webhook failed: ${await tested.clone().text()}`);
  const { delivery } = await tested.json();
  assert.equal(delivery.ok, true, `delivery failed: ${delivery.error}`);

  const { headers, rawBody } = receiver.requests.at(-1);
  const accepted = await sdk.verifyWebhook({ secret, headers, rawBody, store: sdk.createMemoryReplayStore() });
  assert.equal(accepted.envelope.event, 'webhook.ping');
}

/**
 * @param sdk        the client package (source or installed)
 * @param fetch      reaches the instance at `baseUrl`
 * @param connectMcp `(token) => Promise<{ callTool, close }>`, an official MCP client
 * @param receiver   optional `{ url, requests }`, a running webhook receiver the instance can reach
 */
export async function runContractScenario({ sdk, fetch, baseUrl, setupToken, connectMcp, receiver = undefined }) {
  const mismatches = [];
  const coveredOperations = new Set();
  const coveredTools = new Set();
  const connections = [];

  const setup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      setupToken,
      email: 'contract-owner@example.com',
      name: 'Contract Owner',
      password: `Contract!${randomBytes(12).toString('hex')}`,
    }),
  });
  assert.equal(setup.status, 201, `setup failed: ${await setup.clone().text()}`);
  const cookie = setup.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

  async function issueKey(name, scopes, writeMode = 'direct') {
    const response = await fetch(`${baseUrl}/api/admin/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name, scopes, pathPrefixes: ['*'], writeMode }),
    });
    assert.equal(response.status, 200, `issuing ${name} failed: ${await response.clone().text()}`);
    return (await response.json()).token;
  }
  const adminToken = await issueKey('contract-admin', ['read', 'write', 'tree', 'delete', 'admin']);
  const proposeToken = await issueKey('contract-propose', ['read', 'write'], 'propose');

  const restClient = (token) =>
    sdk.createRestClient({ baseUrl, token, fetch: checkedFetch(fetch, mismatches, coveredOperations) });
  const api = restClient(adminToken);
  const proposer = restClient(proposeToken);
  const anonymous = restClient(undefined);

  async function mcpTools(token) {
    const client = await connectMcp(token);
    connections.push(client);
    return sdk.createMcpTools(checkedMcp(client, mismatches, coveredTools));
  }

  try {
    const body = `## Section\n\n${BODY_MARKER} ${QUERY_MARKER}\n`;

    // REST
    const meta = await api.getMeta();
    assert.equal(meta.apiVersion, '1');

    const parent = await api.createPage({ title: 'Contract Parent', description: 'contract', content: body });
    assert.equal(parent.generatedPath, true);
    const child = await api.createPage({ title: 'Contract Child', parentId: parent.docId, content: 'Child' });
    const proposed = await proposer.createPage({ title: 'Contract Proposed', content: 'Proposed' });
    assert.equal(proposed.proposed, true);

    const list = await api.listPages({ space: 'main', folder: '' });
    assert.ok(list.pages.some((page) => page.docId === parent.docId));
    const { page } = await api.getPage(parent.docId, { space: 'main' });
    assert.ok(page.content.includes(BODY_MARKER));

    const updated = await api.updatePage(parent.docId, {
      content: `${page.content}\nMore\n`,
      expectedVersion: page.version,
      summary: 'contract',
    });
    assert.equal(updated.apiVersion, '1');
    const proposedUpdate = await proposer.updatePage(parent.docId, {
      content: `${page.content}\nSuggested\n`,
      expectedVersion: updated.version,
    });
    assert.equal(proposedUpdate.proposed, true);

    await assert.rejects(api.updatePage(parent.docId, { content: page.content, expectedVersion: 999 }), {
      status: 409,
      code: 'version_conflict',
    });
    await assert.rejects(anonymous.createPage({ title: 'Nope', content: 'Nope' }), { status: 401 });
    await assert.rejects(api.getPage('doc_contract_missing'), { status: 404, code: 'not_found' });

    await api.search({ query: QUERY_MARKER });
    assert.ok((await api.search({ query: 'Contract', space: 'main', limit: 5 })).length > 0);
    assert.ok((await api.searchPaged({ query: 'Contract', page: 1, pageSize: 1 })).results.length > 0);
    const filtered = await api.searchPaged({
      query: 'Contract',
      facets: '1',
      ancestor: parent.docId,
      contentType: ['text'],
      updatedAfter: '2000-01-01',
      updatedBefore: '2999-01-01',
    });
    assert.ok(filtered.results.length > 0 && filtered.facets.space.length > 0);
    await anonymous.search({ query: 'Contract' });

    const { actions } = await api.listPageActions(parent.docId, { space: 'main' });
    const readAction = actions.find((action) => action.requires === 'read');
    if (readAction) await api.runPageAction(parent.docId, readAction.id, { space: 'main' });
    await assert.rejects(api.runPageAction(parent.docId, 'contract-missing'), { status: 404 });

    const removed = await api.deletePage(child.docId, { space: 'main', expectedVersion: child.version });
    assert.equal(removed.deleted, true);

    // MCP
    const mcp = await mcpTools(adminToken);
    const proposingMcp = await mcpTools(proposeToken);
    const space = 'main';

    const created = await mcp.call('create_doc', { space, title: 'Contract MCP', content: body });
    const path = created.path;
    await proposingMcp.call('create_doc', { space, title: 'Contract MCP Proposed', content: 'Proposed' });

    await mcp.call('get_tree', { space });
    await mcp.call('get_doc_outline', { space, path });
    let doc = await mcp.call('read_doc', { space, path });
    await mcp.call('read_section', { space, path, heading: 'section' });
    await mcp.call('search_docs', { query: QUERY_MARKER });
    assert.ok((await mcp.call('search_docs', { query: 'Contract', space })).hits.length > 0);
    assert.equal(typeof (await mcp.call('list_pages')), 'string');
    await mcp.call('list_pages', { space });
    assert.ok((await mcp.call('get_page', { url: created.url })).includes(BODY_MARKER));

    const patched = await mcp.call('patch_section', {
      space,
      path,
      heading: 'section',
      content: `${BODY_MARKER} patched`,
      expectedVersion: doc.version,
    });
    await proposingMcp.call('patch_section', {
      space,
      path,
      heading: 'section',
      content: 'Suggested',
      expectedVersion: patched.version,
    });
    const replaced = await mcp.call('replace_doc', {
      space,
      path,
      content: `---\ntitle: Contract MCP\n---\n\n${body}`,
      expectedVersion: patched.version,
    });
    await mcp.call('update_frontmatter', {
      space,
      path,
      set: { description: 'contract' },
      expectedVersion: replaced.version,
    });

    const batchPath = 'contract-batch/one.mdx';
    const batch = await mcp.call('batch_write', {
      space,
      operations: [{ action: 'create', path: batchPath, title: 'Contract Batch', content: 'One' }],
    });
    assert.equal(batch.mode, 'direct');
    const proposedBatch = await proposingMcp.call('batch_write', {
      space,
      operations: [
        { action: 'replace', path: batchPath, content: '---\ntitle: Contract Batch\n---\n\nTwo\n', expectedVersion: 1 },
      ],
    });
    assert.equal(proposedBatch.mode, 'propose');
    assert.ok((await mcp.call('list_proposals', { space })).proposals.length > 0);
    const directWrite = await proposingMcp.call('request_direct_write', {
      space,
      folder: 'contract-batch',
      reason: 'Contract check',
    });
    assert.equal(directWrite.status, 'pending');

    const history = await mcp.call('list_revisions', { space, path });
    const restored = await mcp.call('restore_revision', {
      space,
      path,
      version: created.version,
      expectedVersion: history.currentVersion,
    });
    const moved = await mcp.call('move_doc', {
      space,
      from: path,
      to: 'contract-moved.mdx',
      expectedVersion: restored.version,
    });
    assert.equal(moved.path, 'contract-moved.mdx');
    await mcp.call('reorder_tree', { space, folder: '', pages: ['contract-moved'] });

    const upload = await mcp.call('create_asset_upload', { space, filename: 'contract.png' });
    const uploaded = await fetch(new URL(upload.uploadUrl, baseUrl).href, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: PNG,
    });
    assert.equal(uploaded.status, 201, `upload failed: ${await uploaded.clone().text()}`);
    assert.ok((await mcp.call('list_assets', { space })).assets.length > 0);

    await mcp.call('delete_doc', { space, path: batchPath });
    await assert.rejects(mcp.call('read_doc', { space, path: 'contract-missing.mdx' }), { code: 'not_found' });
    doc = await mcp.call('read_doc', { space, path: moved.path });
    assert.ok(doc.content.includes(BODY_MARKER));

    await verifyOwnWebhook(sdk);
    if (receiver) await deliverToReceiver({ sdk, fetch, baseUrl, cookie, receiver });
  } catch (error) {
    if (mismatches.length > 0) error.message += `\nContract mismatches:\n  ${mismatches.join('\n  ')}`;
    throw error;
  } finally {
    await Promise.allSettled(connections.map((client) => client.close()));
  }

  assert.deepEqual(mismatches, [], `Contract mismatches:\n  ${mismatches.join('\n  ')}`);
  const missingTools = Object.keys(mcpResults.tools).filter((name) => !coveredTools.has(name));
  assert.deepEqual(missingTools, [], 'every MCP tool must succeed at least once');
  const optional = coveredOperations.has('runPageAction') ? [] : ['runPageAction'];
  const missingOperations = operations
    .map((entry) => entry.operation.operationId)
    .filter((id) => !coveredOperations.has(id) && !optional.includes(id));
  assert.deepEqual(missingOperations, [], 'every REST operation must succeed at least once');
  return { operations: coveredOperations, tools: coveredTools };
}

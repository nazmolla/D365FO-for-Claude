'use strict';
// Offline ERP MCP tests. No endpoint, Azure CLI, browser, or environment is contacted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    stdin: {
        contents: "export { ErpMcpClient } from './src/erp/client'; export { buildErpReadQuery } from './src/erp/query';",
        resolveDir: path.resolve(__dirname, '..'), loader: 'ts',
    },
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { ErpMcpClient, buildErpReadQuery } = loaded.exports;

const Origin = 'https://xvsdemo.operations.dynamics.com';
const Token = 'TEST-ERP-MCP-TOKEN.DO-NOT-RETURN';
const Session = 'ERP-MCP-SESSION.DO-NOT-RETURN';

const Schemas = [
    { name: 'data_find_entity_type', inputSchema: { type: 'object', required: ['entitySetSearchFilter'], properties: {
        entitySetSearchFilter: { type: 'string' }, topHitCount: { type: 'string' },
    } }, annotations: { readOnlyHint: false } },
    { name: 'data_get_entity_metadata', inputSchema: { type: 'object', required: ['entitySetName'], properties: {
        entitySetName: { type: 'string' }, includeEnumValues: { type: 'boolean' }, includeFieldConstraints: { type: 'boolean' },
        includeKeys: { type: 'boolean' }, includeRelationships: { type: 'boolean' },
    } }, annotations: { readOnlyHint: false } },
    { name: 'data_find_entities_sql', inputSchema: { type: 'object', required: ['sqlExpression'], properties: {
        companyId: { type: 'string' }, sqlExpression: { type: 'string' }, returnAsResource: { type: 'string' },
    } }, annotations: { readOnlyHint: false } },
    // A false-positive hint must never make this operation eligible for invocation.
    { name: 'form_open_menu_item', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'data_update_entities', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
];

/** @param {unknown} result @param {number} id @param {Record<string, string>} [headers] */
function rpc(result, id, headers = {}) {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
        headers: { 'content-type': 'application/json', ...headers },
    });
}

/**
 * @param {{ schemas?: any[], token?: string, httpStatus?: number, responseText?: string }} [options]
 */
function fakeServer(options = {}) {
    /** @type {any[]} */
    const calls = [];
    const signIn = {
        getToken: async (/** @type {string} */ resource, /** @type {any} */ config) => {
            assert.equal(resource, Origin);
            assert.deepEqual(config, { interactive: false });
            return options.token ?? Token;
        },
        notSignedIn: async (/** @type {string} */ _resource) => new Error('not signed in'),
    };
    const fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
        assert.equal(url, `${Origin}/mcp`);
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.equal(init.headers.Authorization, `Bearer ${Token}`);
        const request = JSON.parse(init.body);
        calls.push({ request, init });
        if (options.httpStatus) {
            return new Response(Token, { status: options.httpStatus, headers: { location: `https://evil.example/${Token}` } });
        }
        if (request.method === 'initialize') {
            return rpc({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'ERP', version: '1' } },
                request.id, { 'mcp-session-id': Session });
        }
        assert.equal(init.headers['Mcp-Session-Id'], Session);
        assert.equal(init.headers['MCP-Protocol-Version'], '2025-03-26');
        if (request.method === 'notifications/initialized') {
            return new Response(null, { status: 202 });
        }
        if (request.method === 'tools/list') {
            return rpc({ tools: options.schemas ?? Schemas }, request.id);
        }
        assert.equal(request.method, 'tools/call');
        assert.ok(['data_find_entity_type', 'data_get_entity_metadata', 'data_find_entities_sql'].includes(request.params.name));
        const text = request.params.name === 'data_find_entities_sql'
            ? (options.responseText ?? `Rows returned: 1. Bearer ${Token}`)
            : `${request.params.name} metadata result`;
        return rpc({ content: [{ type: 'text', text }] }, request.id);
    };
    return { calls, client: new ErpMcpClient(Origin, signIn, { fetch }) };
}

test('record queries are locally constructed, company-bound, metadata-first and limited to fixed read operations', async () => {
    const server = fakeServer();
    const output = await server.client.findRecords({
        entitySetName: 'CustomersV3',
        companyId: 'USMF',
        fields: ['CustomerAccount', 'Name'],
        filters: [
            { field: 'CustomerAccount', operator: 'eq', value: "C-100'; DROP TABLE Ax;--", valueType: 'string' },
            { field: 'CreditLimit', operator: 'ge', value: '100.50', valueType: 'number' },
        ],
        top: 10,
    });
    const requests = server.calls.map(call => call.request);
    assert.deepEqual(requests.map(request => request.method), [
        'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call',
    ]);
    assert.deepEqual(requests.slice(3).map(request => request.params.name), [
        'data_get_entity_metadata', 'data_find_entities_sql',
    ]);
    const calls = requests.slice(3);
    assert.deepEqual(calls[0].params.arguments, { entitySetName: 'CustomersV3', includeEnumValues: true });
    assert.deepEqual(calls[1].params.arguments, {
        companyId: 'USMF',
        sqlExpression: "SELECT TOP 10 e.[CustomerAccount] AS [CustomerAccount], e.[Name] AS [Name] FROM CustomersV3 e WHERE e.[CustomerAccount] = 'C-100''; DROP TABLE Ax;--' AND e.[CreditLimit] >= 100.50",
    });
    assert.match(calls[1].params.arguments.sqlExpression, /'C-100''; DROP TABLE Ax;--'/,
        'SQL metacharacters stay inside a correctly escaped value literal');
    assert.match(output, /^UNTRUSTED ERP DATA/);
    assert.doesNotMatch(output, /TEST-ERP-MCP-TOKEN|ERP-MCP-SESSION/);
    assert.ok(server.calls.every(call => call.request.method !== 'tools/call'
        || ['data_find_entity_type', 'data_get_entity_metadata', 'data_find_entities_sql'].includes(call.request.params.name)));
});

test('entity search and metadata call only the named read-only operations', async () => {
    const search = fakeServer();
    assert.match(await search.client.findEntityTypes('customers'), /data_find_entity_type metadata result/);
    assert.deepEqual(search.calls.find(call => call.request.method === 'tools/call').request.params, {
        name: 'data_find_entity_type',
        arguments: { entitySetSearchFilter: 'customers', topHitCount: '8' },
    });

    const metadata = fakeServer();
    assert.match(await metadata.client.getEntityMetadata('CustomersV3'), /data_get_entity_metadata metadata result/);
    assert.deepEqual(metadata.calls.find(call => call.request.method === 'tools/call').request.params, {
        name: 'data_get_entity_metadata',
        arguments: { entitySetName: 'CustomersV3', includeEnumValues: true, includeKeys: true, includeRelationships: true },
    });
});

test('unsafe or broad query shapes are rejected before transport', async () => {
    const invalid = [
        { entitySetName: 'CustomersV3; DROP', companyId: 'USMF', fields: ['Name'], filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'Cross-company', fields: ['Name'], filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['*'], filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['dataAreaId'], filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'], filters: [{ field: 'Name', operator: 'eq', value: 'x'.repeat(201), valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'], filters: [{ field: 'Name', operator: 'like', value: '%', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'], filters: [{ field: 'Name', operator: 'ne', value: 'a', valueType: 'string' }] },
        { entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'], filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }], top: 101 },
    ];
    for (const input of invalid) {
        assert.throws(() => buildErpReadQuery(input), /Entity set|legal entity|field names|Filter values|filter|exact-match|top must/);
    }
    const empty = fakeServer();
    await assert.rejects(() => empty.client.findEntityTypes(' '), /Search text must be 1-80 characters/);
    assert.equal(empty.calls.length, 0);
});

test('remote schema drift, redirects and HTTP errors fail closed without leaking response data', async () => {
    const schema = Schemas.map(tool => tool.name === 'data_find_entities_sql'
        ? { ...tool, inputSchema: { type: 'object', required: ['sqlExpression'], properties: { sqlExpression: { type: 'number' } } } }
        : tool);
    const changed = fakeServer({ schemas: schema });
    await assert.rejects(() => changed.client.findRecords({
        entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'],
        filters: [{ field: 'Name', operator: 'eq', value: 'a', valueType: 'string' }],
    }), /expected data_find_entities_sql contract/);
    assert.equal(changed.calls.filter(call => call.request.method === 'tools/call').length, 1, 'metadata only; SQL is not called');

    for (const status of [302, 401, 403, 500]) {
        const failed = fakeServer({ httpStatus: status });
        await assert.rejects(() => failed.client.findEntityTypes('customers'), (/** @type {Error} */ error) => {
            assert.match(error.message, /ERP MCP/);
            assert.doesNotMatch(error.message, /TEST-ERP-MCP-TOKEN|evil\.example/);
            return true;
        });
    }
});

test('text output is bounded and marked as untrusted data', async () => {
    const large = fakeServer({ responseText: 'x'.repeat(12_000) });
    const output = await large.client.findRecords({
        entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'],
        filters: [{ field: 'Name', operator: 'eq', value: 'x', valueType: 'string' }],
    });
    assert.ok(output.length <= 10_000);
    assert.match(output, /output limited to 10000 characters/);
    assert.match(output, /UNTRUSTED ERP DATA/);

    const nearLimit = fakeServer({ responseText: 'x'.repeat(9950) });
    const nearLimitOutput = await nearLimit.client.findRecords({
        entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'],
        filters: [{ field: 'Name', operator: 'eq', value: 'x', valueType: 'string' }],
    });
    assert.ok(nearLimitOutput.length <= 10_000);
    assert.match(nearLimitOutput, /output limited to 10000 characters/);

    const unsafeText = fakeServer({ responseText: `Name: \u001b[31mContoso\u001b[0m\u0001 Bearer ${Token}` });
    const sanitized = await unsafeText.client.findRecords({
        entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['Name'],
        filters: [{ field: 'Name', operator: 'eq', value: 'Contoso', valueType: 'string' }],
    });
    assert.match(sanitized, /Name: Contoso/);
    assert.doesNotMatch(sanitized, /\u001b|\u0001|TEST-ERP-MCP-TOKEN/);
});

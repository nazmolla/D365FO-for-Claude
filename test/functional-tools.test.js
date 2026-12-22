'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    stdin: {
        contents: "export * from './src/functional/tools'; export * from './src/cloud/mcp';",
        resolveDir: path.resolve(__dirname, '..'), loader: 'ts',
    },
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { functionalTools, McpServer } = loaded.exports;

test('functional tools are callable without an environment and report invalid input', async () => {
    /** @type {any[]} */
    const messages = [];
    const server = new McpServer({ name: 'test', version: '1', instructions: '' }, functionalTools,
        (/** @type {string} */ line) => messages.push(JSON.parse(line)));
    const args = {
        entity: 'XvsSetup', keyFields: [], compareFields: ['Enabled'],
        baseline: { source: 'Test A', rows: [{ Enabled: true }] },
        candidate: { source: 'Test B', rows: [{ Enabled: false }] },
    };
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'xpp_compare_setup', arguments: args } }));
    assert.equal(JSON.parse(messages[0].result.content[0].text).summary.changed, 1);
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'xpp_compare_setup', arguments: { ...args, compareFields: [] } } }));
    assert.equal(messages[1].result.isError, true);
    assert.match(messages[1].result.content[0].text, /^INVALID INPUT:/);
});

test('migration tool validates supplied records without returning their values', async () => {
    const tool = functionalTools().find((/** @type {any} */ entry) => entry.name === 'xpp_validate_migration_data');
    const result = await tool.run({
        entity: 'XvsEntity', ruleSource: 'Test mapping', keyFields: ['Code'],
        fields: [{ name: 'Code', type: 'string', required: true, maxLength: 2 }],
        rows: [{ Code: 'private-value' }],
    }, { signal: new AbortController().signal, progress: () => {} });
    assert.match(result, /maxLength/);
    assert.doesNotMatch(result, /private-value/);
});

test('Playwright tool generates only a skipped draft from explicit observed steps', async () => {
    const tool = functionalTools().find((/** @type {any} */ entry) => entry.name === 'xpp_draft_playwright_test');
    const result = await tool.run({
        title: 'Review setup',
        steps: [{ action: 'assertVisible', target: { by: 'role', role: 'heading', name: 'Parameters' } }],
    }, { signal: new AbortController().signal, progress: () => {} });
    assert.match(result, /test\.skip\("Review setup"/);
    assert.match(result, /toBeVisible/);
});

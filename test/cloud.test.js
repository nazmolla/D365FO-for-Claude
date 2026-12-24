'use strict';
// Unit tests of fno-cloud, run against the committed bundle (what the plugin ships). No live calls: sign-in is a fake
// Azure CLI (never the real one), no PowerShell or DPAPI, HTTP is replayed from recorded responses (test/fixtures/cloud and the core's own
// fixtures), the private F&O Studio server is a node stand-in, the registry is a map.
const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const cloud = require('../plugins/fno-studio/cloud/cloud.js');
const launcher = require('../plugins/fno-studio/launcher/launcher.js');
// Loaded by a computed path: the core's helpers are plain JS outside this project's type checking.
const { replay } = require(path.join(__dirname, '..', 'upstream', 'xpp-vscode', 'core', 'test', 'helpers.js'));

const Fixtures = path.join(__dirname, 'fixtures', 'cloud');
const CoreFixtures = path.join(__dirname, '..', 'upstream', 'xpp-vscode', 'core', 'test', 'fixtures');
/** @param {string} name */
const fixture = name => JSON.parse(fs.readFileSync(path.join(Fixtures, name), 'utf8'));
/** @param {string} name */
const coreFixture = name => JSON.parse(fs.readFileSync(path.join(CoreFixtures, name), 'utf8'));

const Token = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.TEST-ACCESS-TOKEN-payload.signature-part-SHOULD-NOT-LEAK';
const Dataverse = 'https://contoso.crm.dynamics.com';
const Secrets = [Token, 'JIT-PASSWORD-SHOULD-NOT-LEAK', 'JIT-USER-NAME-SHOULD-NOT-LEAK', 'SHOULD-NOT-LEAK'];

const tmpRoot = path.join(__dirname, '.tmp', `cloud-${process.pid}`);
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA };
/** @type {string[]} */
let stderr = [];
const originalWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
    stderr = [];
    // @ts-ignore: captured to check that no secret reaches a log
    process.stderr.write = (chunk, ...rest) => {
        stderr.push(String(chunk));
        return true;
    };
});
afterEach(() => {
    process.stderr.write = originalWrite;
    process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
});
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/**
 * A fake Azure CLI: records every az command; signed in as dev@contoso.example unless told otherwise.
 * @param {{ state?: 'signed-in' | 'not-signed-in' | 'missing', token?: (resource: string) => string | undefined, expiresInSeconds?: number }} [o]
 */
function fakeAz(o = {}) {
    /** @type {string[][]} */
    const runs = [];
    const state = o.state ?? 'signed-in';
    const az = cloud.azureCli(async (/** @type {string[]} */ args) => {
        runs.push(args);
        assert.ok(cloud.isAllowedAzCommand(args), `only allowed az commands run: ${args.join(' ')}`);
        if (state === 'missing') return { ok: false, stdout: '', missing: true };
        if (args[1] === 'show') {
            return state === 'signed-in' ? { ok: true, stdout: JSON.stringify({ user: { name: 'dev@contoso.example' }, tenantId: '11111111-2222-3333-4444-555555555555' }) } : { ok: false, stdout: '' };
        }
        const resource = args[args.indexOf('--resource') + 1];
        const token = o.token ? o.token(resource) : Token;
        return token ? { ok: true, stdout: JSON.stringify({ accessToken: token, expires_on: Math.floor(Date.now() / 1000) + (o.expiresInSeconds ?? 3600), tenant: 't' }) } : { ok: false, stdout: '' };
    });
    return Object.assign(az, { runs });
}

/**
 * A sandbox: LOCALAPPDATA with an XPPConfig configuration of a unified environment (contoso), a built package, an X++
 * project, and fno-cloud's services with fakes.
 * @param {{ allowData?: boolean, config?: boolean, mode?: string, az?: any, local?: boolean, overrides?: any, registry?: Map<string,string> }} [o]
 */
function sandbox(o = {}) {
    const dir = path.join(tmpRoot, `t${Math.random().toString(36).slice(2, 8)}`);
    const localAppData = path.join(dir, 'LocalAppData');
    const xppConfig = path.join(localAppData, 'Microsoft', 'Dynamics365', 'XPPConfig');
    const pld = path.join(dir, 'PackagesLocalDirectory');
    const custom = path.join(dir, 'Custom');
    fs.mkdirSync(path.join(pld, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(custom, 'XvsPkg', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(custom, 'XvsPkg', 'Descriptor'), { recursive: true });
    fs.writeFileSync(path.join(custom, 'XvsPkg', 'bin', 'Dynamics.AX.XvsPkg.dll'), 'dll');
    fs.writeFileSync(path.join(custom, 'XvsPkg', 'Descriptor', 'XvsModel.xml'), '<AxModelInfo/>');
    fs.mkdirSync(xppConfig, { recursive: true });
    const configFile = path.join(xppConfig, 'contoso___10.0.2790.108.json');
    fs.writeFileSync(configFile, JSON.stringify({
        FrameworkDirectory: pld, ReferencePackagesPaths: [pld], ModelStoreFolder: custom,
        ...o.local ? { DatabaseServer: 'localhost', BusinessDatabaseName: 'AxDB' } : { RuntimePackagesDirectory: path.join(dir, 'Runtime'), CloudInstanceURL: 'https://contoso.operations.dynamics.com' },
    }));
    const projectDir = path.join(dir, 'repo');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'XvsDemo.rnrproj'), '<Project><PropertyGroup><Model>XvsModel</Model></PropertyGroup>'
        + '<ItemGroup><Content Include="AxClass\\XvsCoreLiveTest"><SubType>Content</SubType></Content></ItemGroup></Project>');
    const record = path.join(dir, 'server.jsonl');
    process.env.LOCALAPPDATA = localAppData;
    const env = {
        LOCALAPPDATA: localAppData,
        FNO_STUDIO_CACHE: path.join(localAppData, 'fno-studio'),
        CLAUDE_PROJECT_DIR: projectDir,
        ...o.config === false ? {} : { FNO_STUDIO_CONFIG: configFile },
        ...o.allowData ? { FNO_STUDIO_ALLOW_DATA: 'true' } : {},
        ...o.mode === 'folders' ? { FNO_STUDIO_PACKAGES: pld } : {},
    };
    const registry = o.registry ?? new Map();
    const fakeRegistry = { read: async (/** @type {string} */ n) => registry.get(n) };
    const az = o.az ?? fakeAz();
    const environments = new cloud.Environments({
        root: env.FNO_STUDIO_CACHE, env, cwd: projectDir, readRegistry: fakeRegistry.read,
        resolveDataverse: async () => Dataverse,
    });
    const services = cloud.createServices({
        env,
        cwd: projectDir,
        az,
        serverLaunch: async () => ({ command: process.execPath, prefix: [path.join(Fixtures, 'fake-server.js'), record] }),
        overrides: {
            environments,
            serverExe: async () => 'C:\\fake\\XppVsCode.Server.exe',
            publicAddress: async () => '203.0.113.10',
            startWaitMs: 2000,
            pollIntervalMs: 1,
            ...o.overrides,
        },
    });
    /** @type {string[]} */
    const outputs = [];
    let id = 0;
    /** @type {Map<number, any>} */
    const responses = new Map();
    /** @type {any[]} */
    const notifications = [];
    const mcp = cloud.createMcpServer(() => cloud.cloudTools(services), (/** @type {string} */ line) => {
        outputs.push(line);
        const message = JSON.parse(line);
        if (message.id !== undefined) responses.set(message.id, message);
        else notifications.push(message);
    }, () => undefined);
    /**
     * Calls a tool through the MCP server and returns its text and error flag.
     * @param {string} name @param {object} [args] @param {object} [meta]
     */
    async function call(name, args = {}, meta) {
        const requestId = ++id;
        await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args, ...meta ? { _meta: meta } : {} } }));
        const response = responses.get(requestId);
        if (response.error) return { error: response.error, text: '', isError: true };
        return { text: response.result.content[0].text, isError: !!response.result.isError };
    }
    return { dir, env, configFile, services, call, mcp, outputs, responses, notifications, registry, record, az, custom, environments };
}

/** Fails when a secret reached a tool result, a notification or the log. @param {{ outputs: string[] }} box */
function assertNoSecrets(box) {
    const all = [...box.outputs, ...stderr].join('\n');
    for (const secret of Secrets) {
        assert.ok(!all.includes(secret), `secret leaked: ${secret}`);
    }
}

/** @param {any} box */
function stop(box) {
    box.services.server.stop();
}

test('protocol: initialize, tools/list without and with allowData, unknown and hidden tools, bad input', async () => {
    const off = sandbox();
    await off.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
    const init = off.responses.get(1).result;
    assert.equal(init.protocolVersion, '2025-03-26');
    assert.equal(init.serverInfo.name, 'fno-cloud');
    assert.match(init.instructions, /own Azure CLI sign-in .* No tool signs in; never run az login/s);
    await off.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const names = off.responses.get(2).result.tools.map((/** @type {any} */ t) => t.name);
    assert.deepEqual(names, ['fno_erp_mcp_status', 'fno_status', 'fno_configure', 'xpp_environments', 'xpp_select_environment', 'xpp_environment_status',
        'xpp_connect_environment', 'xpp_deploy', 'xpp_run_tests', 'fno_operation_status', 'xpp_application_versions',
        'xpp_compare_setup', 'xpp_validate_migration_data', 'xpp_validate_migration_csv', 'xpp_inspect_rsat_parameters', 'xpp_inspect_task_recording',
        'xpp_draft_playwright_test', 'xpp_recording_to_test_steps', 'xpp_generate_test_pack', 'xpp_read_test_pack']);
    for (const tool of off.responses.get(2).result.tools) {
        assert.ok(tool.description.length > 80, `${tool.name} has a description`);
        assert.equal(tool.inputSchema.type, 'object');
    }
    // A data tool can't be called when it is off: it is unknown, not just unlisted.
    const hidden = await off.call('xpp_query_data', { sql: 'SELECT 1' });
    assert.equal(hidden.error.code, -32602);
    const hiddenOData = await off.call('xpp_list_odata_entities');
    assert.equal(hiddenOData.error.code, -32602);
    const hiddenErp = await off.call('fno_erp_find_entity_type', { search: 'customers' });
    assert.equal(hiddenErp.error.code, -32602);
    assert.match((await off.call('xpp_compare_setup')).text, /^INVALID INPUT:/,
        'offline setup comparison is available without a configuration or allowData');
    assert.match((await off.call('xpp_validate_migration_data')).text, /^INVALID INPUT:/,
        'offline migration validation is available without a configuration or allowData');
    assert.match((await off.call('xpp_validate_migration_csv')).text, /^INVALID INPUT:/,
        'offline CSV validation is available without a configuration or allowData');
    assert.match((await off.call('xpp_inspect_task_recording')).text, /^INVALID INPUT:/,
        'offline recording inspection is available without a configuration or allowData');
    assert.match((await off.call('xpp_draft_playwright_test')).text, /^INVALID INPUT:/,
        'offline skipped-test drafting is available without a configuration or allowData');
    const bad = await off.call('xpp_deploy', { dbSync: 'Sometimes' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /^INVALID INPUT: "dbSync" must be one of Module, None, Full/);
    const extra = await off.call('xpp_environment_status', { unexpected: 1 });
    assert.match(extra.text, /^INVALID INPUT: unknown argument "unexpected"/);
    await off.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'resources/list' }));
    assert.equal(off.responses.get(99).error.code, -32601);
    await off.mcp.handleLine('not json');
    assert.ok(off.outputs.some(l => /Parse error/.test(l)));

    const on = sandbox({ allowData: true });
    await on.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    const withData = on.responses.get(1).result.tools.map((/** @type {any} */ t) => t.name);
    assert.equal(withData.length, 31);
    assert.ok(['xpp_request_database_credentials', 'xpp_query_data', 'xpp_reconcile_data'].every(n => withData.includes(n)));
    assert.ok(['xpp_list_odata_entities', 'xpp_read_odata_entity'].every(n => withData.includes(n)));
    assert.ok(['fno_erp_find_entity_type', 'fno_erp_get_entity_metadata', 'fno_erp_find_records'].every(n => withData.includes(n)));
});

test('ERP MCP status is explicitly configured, uses only protocol checks, and does not expose a connector', async () => {
    /** @type {{ url: string, method: string }[]} */
    const requests = [];
    /** @param {string} url @param {{body: string}} options */
    const erpFetch = async (url, options) => {
        const request = JSON.parse(options.body);
        requests.push({ url, method: request.method });
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        const result = request.method === 'initialize'
            ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
            : {};
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
            headers: { 'content-type': 'application/json' },
        });

    };
    const box = sandbox({ overrides: { erpFetch } });
    assert.equal((await box.call('fno_erp_mcp_status')).isError, true);
    box.services.env.FNO_STUDIO_ERP_URL = 'https://contoso.operations.dynamics.com';
    const result = await box.call('fno_erp_mcp_status');
    assert.equal(result.isError, false);
    assert.match(result.text, /does not connect Claude/);
    assert.deepEqual(requests.map(r => r.method), ['initialize', 'notifications/initialized', 'ping']);
    assert.ok(requests.every(r => r.url === 'https://contoso.operations.dynamics.com/mcp'));
    assertNoSecrets(box);
    stop(box);
});

test('functional actions require host opt-in and refuse mismatched or production targets before any mutation', async () => {
    const box = sandbox({ allowData: true });
    const names = () => cloud.cloudTools(box.services).map((/** @type {any} */ tool) => tool.name);
    assert.ok(!names().includes('xpp_apply_configuration_change'));
    box.services.env.FNO_STUDIO_ALLOW_FUNCTIONAL_CHANGES = 'true';
    const missing = await box.call('xpp_apply_configuration_change', { planId: '00000000-0000-4000-8000-000000000000' });
    assert.match(missing.text, /REFUSED:.*valid host-owned FNO_STUDIO_ERP_URL/);
    box.services.env.FNO_STUDIO_ERP_URL = 'https://other.operations.dynamics.com';
    assert.ok(names().includes('xpp_apply_configuration_change'));
    const mismatch = await box.call('xpp_apply_configuration_change', { planId: '00000000-0000-4000-8000-000000000000' });
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.text, /host-selected origin to match/);
    box.services.env.FNO_STUDIO_ERP_URL = 'https://contoso.operations.dynamics.com';
    const http = replay(fixture('status-prod.json'));
    try {
        const refused = await box.call('xpp_plan_configuration_change',
            { entity: 'XvsSetup', company: 'USMF', keys: { Code: 'Xvs' }, changes: { Enabled: true } });
        assert.equal(refused.isError, true);
        assert.match(refused.text, /only on unified developer environments/);
    } finally { http.restore(); stop(box); }
});

test('ERP MCP business tools call only reviewed data operations after matching OnlineDev verification', async () => {
    const toolSchemas = [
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
        { name: 'form_open_menu_item', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        { name: 'data_update_entities', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    ];
    /** @type {any[]} */
    const requests = [];
    const erpFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
        assert.equal(url, 'https://contoso.operations.dynamics.com/mcp');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.headers.Authorization, `Bearer ${Token}`);
        const request = JSON.parse(init.body);
        requests.push({ request, init });
        if (request.method === 'initialize') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
                protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'ERP', version: '1' },
            } }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-only' } });
        }
        assert.equal(init.headers['Mcp-Session-Id'], 'session-only');
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (request.method === 'tools/list') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: toolSchemas } }), {
                headers: { 'content-type': 'application/json' },
            });
        }
        assert.equal(request.method, 'tools/call');
        assert.ok(['data_find_entity_type', 'data_get_entity_metadata', 'data_find_entities_sql'].includes(request.params.name));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
            content: [{ type: 'text', text: request.params.name === 'data_find_entities_sql' ? 'Rows: 1' : 'Entity metadata' }],
        } }), { headers: { 'content-type': 'application/json' } });
    };
    const box = sandbox({ allowData: true, overrides: { erpFetch } });
    box.services.env.FNO_STUDIO_ERP_URL = 'https://contoso.operations.dynamics.com';
    const http = replay([...fixture('status-dev.json'), ...fixture('status-dev.json'), ...fixture('status-dev.json')]);
    try {
        const found = await box.call('fno_erp_find_entity_type', { search: 'customers' });
        assert.equal(found.isError, false, found.text);
        const metadata = await box.call('fno_erp_get_entity_metadata', { entitySetName: 'CustomersV3' });
        assert.equal(metadata.isError, false, metadata.text);
        const rows = await box.call('fno_erp_find_records', {
            entitySetName: 'CustomersV3', companyId: 'USMF', fields: ['CustomerAccount', 'Name'],
            filters: [{ field: 'CustomerAccount', operator: 'eq', value: 'C-100', valueType: 'string' }], top: 10,
        });
        assert.equal(rows.isError, false, rows.text);
        assert.match(rows.text, /UNTRUSTED ERP DATA/);

        const calls = requests.filter(item => item.request.method === 'tools/call').map(item => item.request.params);
        assert.deepEqual(calls.map(call => call.name), [
            'data_find_entity_type', 'data_get_entity_metadata', 'data_get_entity_metadata', 'data_find_entities_sql',
        ]);
        assert.deepEqual(calls[0].arguments, { entitySetSearchFilter: 'customers', topHitCount: '8' });
        assert.equal(calls[3].arguments.companyId, 'USMF');
        assert.equal(calls[3].arguments.sqlExpression,
            'SELECT TOP 10 e.[CustomerAccount] AS [CustomerAccount], e.[Name] AS [Name] FROM CustomersV3 e WHERE e.[CustomerAccount] = \'C-100\'');
        assert.ok(requests.every(item => item.request.method !== 'tools/call'
            || ['data_find_entity_type', 'data_get_entity_metadata', 'data_find_entities_sql'].includes(item.request.params.name)));
        assert.equal(http.remaining(), 0, 'all environment status responses are recorded OnlineDev fixtures');
        assertNoSecrets(box);
    } finally {
        http.restore();
        stop(box);
    }
});

test('ERP MCP business reads refuse mismatched and production targets before calling ERP', async () => {
    for (const scenario of ['mismatch', 'production']) {
        let calls = 0;
        const box = sandbox({ allowData: true, overrides: { erpFetch: async () => {
            calls++;
            throw new Error('ERP endpoint must not be called');
        } } });
        box.services.env.FNO_STUDIO_ERP_URL = scenario === 'mismatch'
            ? 'https://other.operations.dynamics.com' : 'https://contoso.operations.dynamics.com';
        const http = scenario === 'production' ? replay(fixture('status-prod.json')) : undefined;
        try {
            const result = await box.call('fno_erp_find_entity_type', { search: 'customers' });
            assert.equal(result.isError, true);
            assert.match(result.text, scenario === 'mismatch'
                ? /does not match the active F&O configuration/
                : /runs only on unified developer environments \(OnlineDev\).*OnlineProd/);
            assert.equal(calls, 0);
            assertNoSecrets(box);
        } finally {
            http?.restore();
            stop(box);
        }
    }
});

test('fno_configure: checks and saves path settings; refuses allowChanges and allowData; fno_status shows the origin', async () => {
    const box = sandbox({ config: false });
    const file = path.join(box.env.FNO_STUDIO_CACHE, 'settings.json');
    const pld = path.join(box.dir, 'PackagesLocalDirectory');
    fs.writeFileSync(path.join(pld, 'bin', 'Microsoft.Dynamics.AX.Metadata.dll'), 'dll');
    const project = path.join(box.dir, 'repo', 'XvsDemo.rnrproj');

    // allowChanges / allowData: refused, nothing written, the user is told where and what to edit.
    for (const args of [{ allowChanges: true }, { allowData: 'true' }, { project, allowChanges: false }]) {
        const r = await box.call('fno_configure', args);
        assert.equal(r.isError, true);
        assert.match(r.text, /^REFUSED: (allowChanges|allowData) can't be set by Claude/);
        assert.ok(r.text.includes(file), 'names the settings file');
        assert.match(r.text, /\{"allowChanges": true, "allowData": true\}/);
        assert.equal(fs.existsSync(file), false, 'nothing written');
    }

    // Validation: missing files, relative or network paths, bad SQL names, unknown keys, nothing given.
    /** @type {[object, RegExp][]} */
    const invalid = [
        [{ project: path.join(box.dir, 'missing.rnrproj') }, /not an existing \.rnrproj/],
        [{ project: 'repo\\XvsDemo.rnrproj' }, /absolute path/],
        [{ rules: '\\\\server\\share\\rules.md' }, /network and device paths/],
        [{ config: path.join(box.dir, 'nope.json') }, /not an existing configuration/],
        [{ config: 'NoSuchConfig' }, /no configuration named "NoSuchConfig"/],
        [{ packagesFolder: path.join(box.dir, 'Custom') }, /not a PackagesLocalDirectory/],
        [{ customFolder: path.join(box.dir, 'Custom') }, /set packagesFolder too/],
        [{ packagesFolder: pld, xrefDatabase: 'x; DROP' }, /not a database name/],
        [{ packagesFolder: pld, xrefServer: 'srv' }, /xrefServer needs xrefDatabase/],
        [{ somethingElse: 'x' }, /unknown setting "somethingElse"/],
        [{}, /give at least one/],
    ];
    for (const [args, pattern] of invalid) {
        const r = await box.call('fno_configure', args);
        assert.equal(r.isError, true, JSON.stringify(args));
        assert.match(r.text, /^INVALID INPUT: /);
        assert.match(r.text, pattern);
    }
    assert.equal(fs.existsSync(file), false, 'nothing written by invalid input');

    // Valid values are saved (absolute, normalized); allowChanges in the file stays as the user wrote it.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ allowChanges: false, note: 'kept' }));
    const ok = await box.call('fno_configure', { config: 'contoso', project, packagesFolder: pld, customFolder: path.join(box.dir, 'Custom'), xrefDatabase: 'XRef_x' });
    assert.equal(ok.isError, false, ok.text);
    assert.match(ok.text, /^Saved in .*settings\.json:/);
    assert.match(ok.text, /project: \(empty\) -> .*XvsDemo\.rnrproj/);
    assert.match(ok.text, /config and packagesFolder are both set; config wins/);
    assert.match(ok.text, /NEXT: The fno-studio metadata server reads these settings when it starts/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved, { allowChanges: false, note: 'kept', config: 'contoso', project, packagesFolder: pld, customFolder: path.join(box.dir, 'Custom'), xrefDatabase: 'XRef_x' });

    // An empty string clears a value; fno-cloud reads the file at once.
    const cleared = await box.call('fno_configure', { packagesFolder: '', customFolder: '', xrefDatabase: '' });
    assert.equal(cleared.isError, false, cleared.text);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).packagesFolder, undefined);
    const status = await box.call('fno_status');
    assert.match(status.text, /settings +.*settings\.json/);
    assert.match(status.text, /config: contoso \(settings file\)/);
    assert.match(status.text, /allowChanges: false \(settings file\)/);
    assert.match(status.text, /allowData: false \(default\)/);
    assert.match(status.text, /config +.*contoso___10\.0\.2790\.108\.json.*settings file "config"/);

    // A plugin option takes precedence: the saved value is kept and the result says so.
    const shadow = sandbox();
    const shadowed = await shadow.call('fno_configure', { config: 'contoso' });
    assert.equal(shadowed.isError, false, shadowed.text);
    assert.match(shadowed.text, /config \(environment FNO_STUDIO_CONFIG\) is set by a plugin option/);
    stop(box);
    stop(shadow);
});

test('protocol: the bundle runs as a stdio MCP server', async () => {
    const { spawn } = require('child_process');
    const box = sandbox();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'plugins', 'fno-studio', 'cloud', 'cloud.js')], {
        env: { ...process.env, ...box.env, FNO_STUDIO_ALLOW_DATA: 'false' }, windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fno_operation_status', arguments: {} } }) + '\n');
    const deadline = Date.now() + 15000;
    while (out.split('\n').filter(Boolean).length < 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    child.stdin.end();
    await new Promise(r => child.on('exit', r));
    const lines = out.split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(lines.length, 3, 'every stdout line is a protocol message');
    assert.equal(lines[1].result.tools.length, 20);
    assert.equal(lines[2].result.content[0].text, 'No operations in this session.');
});

test('progress notifications reach the client during a wait; a cancelled call gets no response', async () => {
    const box = sandbox();
    let release = () => {};
    const op = box.services.operations.start('test', 'Slow thing', undefined, async (/** @type {any} */ { progress }) => {
        await new Promise(r => setTimeout(r, 100));
        progress.report('halfway');
        await new Promise(r => { release = () => r(undefined); });
        return 'DONE';
    });
    const result = await box.call('fno_operation_status', { operationId: op.id, waitSeconds: 1 }, { progressToken: 'p1' });
    assert.match(result.text, /^RUNNING: Slow thing \(operation op-[\w-]+, \d+ s so far\): halfway/);
    assert.match(result.text, /NEXT: call fno_operation_status/);
    assert.ok(box.notifications.some(n => n.method === 'notifications/progress' && n.params.progressToken === 'p1' && n.params.message === 'halfway'));
    release();
    const done = await box.call('fno_operation_status', { operationId: op.id, waitSeconds: 5 });
    assert.match(done.text, /^DONE/);

    // Cancellation: the request is aborted and answered with nothing.
    const op2 = box.services.operations.start('test', 'Never ends', undefined, () => new Promise(() => {}));
    const line = JSON.stringify({ jsonrpc: '2.0', id: 500, method: 'tools/call', params: { name: 'fno_operation_status', arguments: { operationId: op2.id, waitSeconds: 30 } } });
    const handled = box.mcp.handleLine(line);
    await box.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 500 } }));
    await handled;
    assert.equal(box.responses.has(500), false);
});

test('xpp_environment_status: READY with history; NOT SIGNED IN; NO ENVIRONMENT; NOT AVAILABLE; BUSY', async () => {
    const box = sandbox();
    const http = replay(fixture('status-dev.json'));
    try {
        const r = await box.call('xpp_environment_status');
        assert.equal(r.isError, false);
        assert.match(r.text, /^READY: environment state Deployed, OnlineDev, application 10\.0\.2790\.108/);
        assert.match(r.text, /Deploy \(XvsPkg_1_0_0_1_managed\.zip\) Succeeded, by Dev User/);
        assert.match(r.text, /Environment: contoso, Dataverse https:\/\/contoso\.crm\.dynamics\.com/);
        assert.equal(http.requests[0].headers.Authorization, `Bearer ${Token}`);
    } finally {
        http.restore();
    }
    assert.deepEqual(box.az.runs, [['account', 'show', '--output', 'json'], ['account', 'get-access-token', '--resource', Dataverse, '--output', 'json']]);
    assertNoSecrets(box);

    const signedOut = sandbox({ az: fakeAz({ state: 'not-signed-in' }) });
    const r2 = await signedOut.call('xpp_environment_status');
    assert.equal(r2.isError, true);
    assert.match(r2.text, /^NOT SIGNED IN: The Azure CLI is not signed in\.\nNEXT: Ask the user to open a terminal and run `az login`.*Never run az login yourself/);
    assert.ok(signedOut.az.runs.every((/** @type {string[]} */ a) => a[1] === 'show'), 'no token request without an az sign-in');

    const none = sandbox({ config: false });
    const r3 = await none.call('xpp_environment_status');
    assert.match(r3.text, /^NO ENVIRONMENT: No D365FO metadata configuration found\./);
    assert.match(r3.text, /NEXT: Call xpp_environments/);

    const folders = sandbox({ config: false, mode: 'folders' });
    const r4 = await folders.call('xpp_deploy');
    assert.match(r4.text, /^NOT AVAILABLE: Deploying needs a connected environment; this session runs in folders-only mode/);
    // Folders win over the plugin's own active environment, as in the launcher: every environment tool answers NOT AVAILABLE.
    await folders.environments.setActive(folders.configFile);
    for (const [tool, args] of /** @type {[string, any][]} */ ([
        ['xpp_environment_status', {}], ['xpp_run_tests', { classes: ['XvsCoreLiveTest'] }],
        ['xpp_select_environment', { environment: 'contoso' }], ['xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com' }],
    ])) {
        const r = await folders.call(tool, args);
        assert.match(r.text, /^NOT AVAILABLE: .*folders-only mode/, `${tool}: ${r.text}`);
    }
    const envs = await folders.call('xpp_environments');
    assert.match(envs.text, /^ACTIVE: none \(NOT AVAILABLE: /);

    const busy = sandbox();
    const http2 = replay(fixture('status-busy.json'));
    try {
        const r5 = await busy.call('xpp_environment_status');
        assert.match(r5.text, /^BUSY: environment state ExternalOrchestration/);
        assert.match(r5.text, /DBSync \(Full\) InProgress \/ In Progress, by Other Dev/);
    } finally {
        http2.restore();
    }
    const http3 = replay(fixture('status-busy.json'));
    try {
        const r6 = await busy.call('xpp_deploy');
        assert.equal(r6.isError, true);
        assert.match(r6.text, /^BUSY: The environment can't start the deployment now\./);
        assert.match(r6.text, /NEXT: Call xpp_environment_status; wait until it answers READY/);
    } finally {
        http3.restore();
    }
});

test('xpp_deploy: deploys the project\'s package as an operation; the deploy state is recorded', async () => {
    // Core's deployPackages zips with PowerShell: replaced here, so tests never start PowerShell (core tests its own deploy).
    /** @type {any[]} */
    const deploys = [];
    const box = sandbox({ overrides: { deployPackages: async (/** @type {any} */ dv, /** @type {any[]} */ packages, /** @type {string} */ sync) => {
        deploys.push({ url: dv.url, packages: packages.map(p => p.name), sync });
    } } });
    const http = replay(fixture('status-dev.json'));
    try {
        const started = await box.call('xpp_deploy', { dbSync: 'None' });
        assert.equal(started.isError, false, started.text);
        let text = started.text;
        const id = /operation (op-[\w-]+)/.exec(text)?.[1];
        assert.ok(id, text);
        if (/^RUNNING/.test(text)) {
            text = (await box.call('fno_operation_status', { operationId: id, waitSeconds: 30 })).text;
        }
        assert.match(text, /^DEPLOY SUCCEEDED: XvsPkg \(models: XvsModel\) to https:\/\/contoso\.crm\.dynamics\.com with database sync 'None'/);
        assert.equal(http.remaining(), 0);
        assert.deepEqual(deploys, [{ url: Dataverse, packages: ['XvsPkg'], sync: 'None' }]);
    } finally {
        http.restore();
    }
    const states = JSON.parse(fs.readFileSync(path.join(box.env.FNO_STUDIO_CACHE, 'deploy-state.json'), 'utf8'));
    assert.ok(states['contoso/xvspkg'].deployedAt > 0);
    const log = fs.readFileSync(path.join(box.env.FNO_STUDIO_CACHE, 'operations.log'), 'utf8');
    assert.match(log, /op-\d+-\w+ deploy started Deploy of XvsPkg/);
    assert.match(log, /op-\d+-\w+ deploy succeeded DEPLOY SUCCEEDED/);
    assertNoSecrets(box);

    const bad = await box.call('xpp_deploy', { syncOnly: true, dbSync: 'None' });
    assert.match(bad.text, /^INVALID INPUT: syncOnly needs dbSync "Module" or "Full"\./);
    const missing = sandbox();
    const http2 = replay(fixture('status-dev.json'));
    try {
        const r = await missing.call('xpp_deploy', { models: ['NotBuilt'] });
        assert.match(r.text, /^FAILED: Package 'notbuilt' \(model 'NotBuilt'\) has not been built/);
    } finally {
        http2.restore();
    }
});

test('xpp_deploy syncOnly runs a full database sync; local environments have nothing to deploy', async () => {
    const box = sandbox();
    const sync = [
        coreFixture('deploy.json')[0], coreFixture('deploy.json')[1], coreFixture('deploy.json')[2],
        { request: { method: 'POST', url: '/api/data/v9\\.2/msprov_dbsynctofinopsasync$' }, response: { status: 200, body: { asyncoperationid: '9c8b7a65-4d3e-2f1a-0b9c-8d7e6f5a4b3c' } } },
        coreFixture('deploy.json').at(-1),
    ];
    const http = replay([...fixture('status-dev.json'), ...sync]);
    try {
        let r = await box.call('xpp_deploy', { syncOnly: true });
        const id = /operation (op-[\w-]+)/.exec(r.text)?.[1];
        if (/^RUNNING/.test(r.text)) r = await box.call('fno_operation_status', { operationId: id, waitSeconds: 30 });
        assert.match(r.text, /^DATABASE SYNC SUCCEEDED on https:\/\/contoso\.crm\.dynamics\.com/);
        const body = JSON.parse(http.requests.find((/** @type {any} */ q) => /dbsynctofinopsasync/.test(q.url)).body);
        assert.deepEqual(body, { dbsynckind: 1, dbsyncargument: '' });
    } finally {
        http.restore();
    }
    const local = sandbox({ local: true });
    const r2 = await local.call('xpp_deploy');
    assert.match(r2.text, /^NOTHING TO DEPLOY: this is a cloud-hosted or VHD environment/);
});

test('production and sandboxes are refused for deploy, sync, tests and credentials', async () => {
    const box = sandbox({ allowData: true });
    for (const [tool, args] of /** @type {[string, object][]} */ ([['xpp_deploy', {}], ['xpp_deploy', { syncOnly: true }], ['xpp_run_tests', { classes: ['XvsCoreLiveTest'] }],
        ['xpp_request_database_credentials', { reason: 'Check customer groups' }]])) {
        const http = replay(fixture('status-prod.json'));
        try {
            const r = await box.call(tool, args);
            assert.equal(r.isError, true, tool);
            assert.match(r.text, /^REFUSED: .* runs only on unified developer environments \(OnlineDev\); https:\/\/contoso\.crm\.dynamics\.com is OnlineProd\. Nothing was done\./, tool);
            assert.equal(http.requests.filter((/** @type {any} */ q) => q.method !== 'GET').length, 0, `${tool} sent nothing that changes the environment`);
        } finally {
            http.restore();
        }
    }
});

test('xpp_run_tests: discovers through the private server, runs on the environment, failures first, stale warning', async () => {
    const box = sandbox();
    const http = replay([...fixture('status-dev.json'), ...coreFixture('runtests.json')]);
    let text;
    try {
        const r = await box.call('xpp_run_tests', { classes: ['XvsCoreLiveTest'] });
        text = r.text;
        const id = /operation (op-[\w-]+)/.exec(text)?.[1];
        if (/^RUNNING/.test(text)) text = (await box.call('fno_operation_status', { operationId: id, waitSeconds: 30 })).text;
        assert.equal(http.remaining(), 0);
        const suite = http.requests[5].body.toString('utf8');
        assert.match(suite, /Runtime\\XvsModel\\bin\\Dynamics\.AX\.XvsModel\.dll/);
    } finally {
        http.restore();
        stop(box);
    }
    assert.match(text, /^WARNING: XvsPkg was built \(.*\) but not deployed from this machine yet\./);
    assert.match(text, /TESTS FAILED: 1 passed, 1 failed/);
    assert.ok(text.indexOf('FAILED XvsCoreLiveTest.testFails') < text.indexOf('PASSED XvsCoreLiveTest.testAddition'), 'failures first');
    const record = fs.readFileSync(box.record, 'utf8');
    assert.match(record, /"args":\["--config",".*contoso___10\.0\.2790\.108\.json"\]/);
    assert.ok(!record.includes('--allow-data'), 'no business data without allowData');
    assert.match(record, /"method":"xpp\/bridge".*"objectName":"XvsCoreLiveTest"/);

    const noModel = sandbox();
    fs.rmSync(path.join(noModel.env.CLAUDE_PROJECT_DIR, 'XvsDemo.rnrproj'));
    const r2 = await noModel.call('xpp_run_tests', { classes: ['XvsCoreLiveTest'] });
    assert.match(r2.text, /^INVALID INPUT: Pass "model"/);
});

test('database credentials: Writer refused unless asked; Reader kept in memory only, never shown; local needs none', async () => {
    const box = sandbox({ allowData: true });
    const writer = await box.call('xpp_request_database_credentials', { reason: 'Fix a record', role: 'Writer' });
    assert.match(writer.text, /^REFUSED: Writer access is requested only when the user explicitly asked/);
    const short = await box.call('xpp_request_database_credentials', { reason: 'x' });
    assert.match(short.text, /^INVALID INPUT: Give the reason/);

    const http = replay([...fixture('status-dev.json'), ...fixture('sqljit.json')]);
    try {
        const r = await box.call('xpp_request_database_credentials', { reason: 'Check customer groups' });
        assert.equal(r.isError, false, r.text);
        assert.match(r.text, /^DATABASE ACCESS GRANTED: Reader on contoso's database until 2099-01-01T02:00:00Z/);
        assert.deepEqual(JSON.parse(http.requests[2].body), { sqljitclientipaddress: '203.0.113.10', sqljitreason: 'Check customer groups', sqljitrole: 'Reader' });
    } finally {
        http.restore();
    }
    assert.equal(fs.existsSync(path.join(box.env.FNO_STUDIO_CACHE, 'credentials')), false, 'nothing on disk');
    assert.ok(await box.services.vault.get('contoso'), 'kept in memory');
    const restarted = sandbox({ allowData: true });
    assert.equal(await restarted.services.vault.get('contoso'), undefined, 'a new fno-cloud process has to request them again');
    assertNoSecrets(box);

    const asked = sandbox({ allowData: true });
    const http2 = replay([...fixture('status-dev.json'), ...fixture('sqljit.json').map((/** @type {any} */ f) => ({ ...f, response: { ...f.response, body: { ...f.response.body, SqlJitRole: 'Writer' } } }))]);
    try {
        const r = await asked.call('xpp_request_database_credentials', { reason: 'User asked to fix a record', role: 'Writer', userRequestedWriter: true });
        assert.match(r.text, /^DATABASE ACCESS GRANTED: Writer/);
        assert.equal(JSON.parse(http2.requests[2].body).sqljitrole, 'Writer');
    } finally {
        http2.restore();
    }

    const local = sandbox({ allowData: true, local: true });
    const r3 = await local.call('xpp_request_database_credentials', { reason: 'Check customer groups' });
    assert.match(r3.text, /^NO CREDENTIALS NEEDED/);
});

test('xpp_query_data and xpp_reconcile_data: NO DATABASE ACCESS, SELECT only, rows through the private --allow-data server', async () => {
    const box = sandbox({ allowData: true });
    const none = await box.call('xpp_query_data', { sql: 'SELECT TOP 5 CUSTGROUP, NAME FROM CUSTGROUP' });
    assert.equal(none.isError, true);
    assert.match(none.text, /^NO DATABASE ACCESS: .*\nNEXT: Call xpp_request_database_credentials/);
    for (const sql of ['DELETE FROM CUSTGROUP', 'SELECT 1; DROP TABLE CUSTGROUP', 'SELECT * INTO X FROM CUSTGROUP', 'EXEC sp_who', 'WITH a AS (SELECT 1 x) UPDATE CUSTGROUP SET NAME = 1']) {
        const r = await box.call('xpp_query_data', { sql });
        assert.match(r.text, /^REFUSED: Not run: /, sql);
    }
    const ok = await box.call('xpp_query_data', { sql: "SELECT NAME FROM CUSTGROUP WHERE NAME = 'delete; drop' -- update" });
    assert.doesNotMatch(ok.text, /^REFUSED/, 'keywords in strings and comments are not statements');

    await box.services.vault.set('contoso', {
        server: 'spartan-srv-test-0000.database.windows.net', database: 'db_test', user: 'JIT-USER-NAME-SHOULD-NOT-LEAK', password: 'JIT-PASSWORD-SHOULD-NOT-LEAK',
        role: 'Reader', expiration: '2099-01-01T00:00:00Z', expiresAt: Date.parse('2099-01-01T00:00:00Z'), allowedAddresses: '203.0.113.10', requestedAt: 0,
    });
    try {
        const r = await box.call('xpp_query_data', { sql: 'SELECT TOP 5 CUSTGROUP, NAME FROM CUSTGROUP', maxRows: 5 });
        assert.equal(r.isError, false, r.text);
        assert.match(r.text, /^QUERY OK on db_test \(5 ms, read-only\)\.\n2 row\(s\)\nCUSTGROUP\tNAME\n10\tWholesale\n20\tRetail/);
        const rec = await box.call('xpp_reconcile_data', { checks: [{ name: 'Total', fnoSql: 'SELECT SUM(AMOUNTMST) FROM CUSTTRANS', expectedValue: 1000.5 }] });
        assert.match(rec.text, /^RECONCILIATION: 1 passed, 0 failed\./);
        const refused = await box.call('xpp_reconcile_data', { checks: [{ name: 'Bad', fnoSql: 'TRUNCATE TABLE CUSTTRANS', expectedValue: 1 }] });
        assert.match(refused.text, /^REFUSED: Check "Bad" not run/);
        // Expired or revoked credentials are dropped so the next call says NO DATABASE ACCESS.
        const failed = await box.call('xpp_query_data', { sql: 'SELECT FAILLOGIN FROM X' });
        assert.match(failed.text, /^QUERY FAILED: Login failed\. The credentials expired/);
        assert.equal(await box.services.vault.get('contoso'), undefined);
    } finally {
        stop(box);
    }
    const record = fs.readFileSync(box.record, 'utf8');
    assert.match(record, /"args":\["--config",".*",\s*"--allow-data"\]/);
    assert.match(record, /"connection":\{"server":"spartan-srv-test-0000\.database\.windows\.net"/, 'the connection goes only to the private server');
    assert.match(record, /"maxRows":5/);
    assertNoSecrets(box);
});

test('OData discovery and reads: active host only, company-scoped query, escaped filters, bounded output', async () => {
    /** @type {{url: string, init: RequestInit}[]} */
    const requests = [];
    const odataFetch = async (/** @type {string | URL | Request} */ input, /** @type {RequestInit} */ init = {}) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.endsWith('/data/')) {
            return new Response(JSON.stringify({ value: [
                { name: 'CustomersV3', kind: 'EntitySet', url: 'CustomersV3' },
                { name: 'InventTable', kind: 'EntitySet', url: 'InventTable' },
                { name: 'Not/APath', kind: 'EntitySet' },
                { name: 'AnAction', kind: 'FunctionImport' },
            ] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
            value: [{ dataAreaId: 'USMF', CustomerAccount: 'C-100', Name: "O'Brien" }],
            '@odata.nextLink': 'https://contoso.operations.dynamics.com/data/CustomersV3?$skiptoken=never-follow',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const box = sandbox({ allowData: true, overrides: { odataFetch } });
    const http = replay([...fixture('status-dev.json'), ...fixture('status-dev.json')]);
    try {
        const discovered = await box.call('xpp_list_odata_entities', {});
        assert.equal(discovered.isError, false, discovered.text);
        assert.match(discovered.text, /CustomersV3/);
        assert.match(discovered.text, /InventTable/);
        assert.doesNotMatch(discovered.text, /Not\/APath|AnAction/);
        assert.match(requests[0].url, /^https:\/\/contoso\.operations\.dynamics\.com\/data\/$/);

        const read = await box.call('xpp_read_odata_entity', {
            entity: 'CustomersV3', company: 'usmf', fields: ['CustomerAccount', 'Name'], top: 3,
            filters: [
                { field: 'Name', operator: 'eq', value: "O'Brien", valueType: 'string' },
                { field: 'CreditLimit', operator: 'gt', value: '100.50', valueType: 'number' },
            ],
        });
        assert.equal(read.isError, false, read.text);
        const result = JSON.parse(read.text);
        assert.equal(result.company, 'USMF');
        assert.equal(result.returned, 1);
        assert.equal(result.rows[0].CustomerAccount, 'C-100');
        assert.equal(result.moreAvailable, true);

        const readRequest = requests[2];
        const readUrl = new URL(readRequest.url);
        assert.equal(readUrl.origin, 'https://contoso.operations.dynamics.com');
        assert.equal(readUrl.pathname, '/data/CustomersV3');
        assert.equal(readUrl.searchParams.get('cross-company'), 'true');
        assert.equal(readUrl.searchParams.get('$top'), '3');
        assert.equal(readUrl.searchParams.get('$select'), 'dataAreaId,CustomerAccount,Name');
        assert.equal(readUrl.searchParams.get('$filter'), "(dataAreaId eq 'usmf') and (Name eq 'O''Brien') and (CreditLimit gt 100.50)");
        for (const request of requests) {
            assert.equal(request.init.method, 'GET');
            assert.equal(request.init.redirect, 'error');
            assert.equal(new Headers(request.init.headers).get('authorization'), `Bearer ${Token}`);
        }
        assert.equal(http.remaining(), 0, 'only recorded OnlineDev status responses are used');
        assertNoSecrets(box);
    } finally {
        http.restore();
        stop(box);
    }
});

test('OData refuses unsafe hosts, unlisted entities, invalid query construction and oversized responses', async () => {
    let calls = 0;
    const odataFetch = async (/** @type {string | URL | Request} */ input) => {
        calls++;
        if (String(input).endsWith('/data/')) {
            return new Response(JSON.stringify({ value: [
                { name: 'CustomersV3', kind: 'EntitySet' },
                { name: 'SharedEntity', kind: 'EntitySet' },
            ] }), { status: 200 });
        }
        if (new URL(String(input)).pathname.endsWith('/SharedEntity')) {
            return new Response("Could not find a property named 'dataAreaId' on type 'Microsoft.Dynamics.DataEntities.SharedEntity'.", { status: 400 });
        }
        return new Response('body-with-sensitive-details', { status: 403 });
    };
    const box = sandbox({ allowData: true, overrides: { odataFetch } });
    const http = replay([
        ...fixture('status-dev.json'),
        ...fixture('status-dev.json'),
        ...fixture('status-dev.json'),
        ...fixture('status-dev.json'),
    ]);
    try {
        const config = JSON.parse(fs.readFileSync(box.configFile, 'utf8'));
        config.CloudInstanceURL = 'https://fno.example.net';
        fs.writeFileSync(box.configFile, JSON.stringify(config));
        const unsafeHost = await box.call('xpp_list_odata_entities', {});
        assert.match(unsafeHost.text, /^REFUSED: OData is restricted to the active F&O HTTPS host/);
        assert.equal(calls, 0, 'invalid hosts are refused before any HTTP request');

        config.CloudInstanceURL = 'https://contoso.operations.dynamics.com';
        fs.writeFileSync(box.configFile, JSON.stringify(config));
        const badField = await box.call('xpp_read_odata_entity', {
            entity: 'CustomersV3', company: 'USMF', fields: ['$expand=Secrets'],
        });
        assert.match(badField.text, /^INVALID INPUT: Select 1-20 field names/);
        assert.equal(calls, 0, 'invalid fields are refused before requests');

        const unavailable = await box.call('xpp_read_odata_entity', {
            entity: 'NotExposed', company: 'USMF', fields: ['Name'],
        });
        assert.match(unavailable.text, /^INVALID INPUT: Entity set "NotExposed" is not listed/);
        assert.equal(calls, 1, 'an unlisted entity is never queried');

        const failed = await box.call('xpp_read_odata_entity', {
            entity: 'CustomersV3', company: 'USMF', fields: ['Name'],
        });
        assert.match(failed.text, /^FAILED: F&O OData request failed with HTTP 403\./);
        assert.doesNotMatch(failed.text, /body-with-sensitive-details/);
        const shared = await box.call('xpp_read_odata_entity', {
            entity: 'SharedEntity', company: 'USMF', fields: ['Name'],
        });
        assert.match(shared.text, /^NOT AVAILABLE: This OData entity set does not expose dataAreaId/);
        assert.doesNotMatch(shared.text, /Microsoft\.Dynamics\.DataEntities/);
        assert.equal(http.remaining(), 0);
        assertNoSecrets(box);
    } finally {
        http.restore();
        stop(box);
    }

    const oversized = sandbox({ allowData: true, overrides: {
        odataFetch: async () => new Response('{}', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }),
    } });
    const oversizedHttp = replay(fixture('status-dev.json'));
    try {
        const response = await oversized.call('xpp_list_odata_entities', {});
        assert.match(response.text, /^FAILED: F&O OData response exceeded the 2097152-byte safety limit\./);
        assert.equal(oversizedHttp.remaining(), 0);
    } finally {
        oversizedHttp.restore();
        stop(oversized);
    }
});

test('OData reads are refused on production or sandbox environments before the OData endpoint is called', async () => {
    let calls = 0;
    const box = sandbox({ allowData: true, overrides: { odataFetch: async () => {
        calls++;
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
    } } });
    const http = replay(fixture('status-prod.json'));
    try {
        const response = await box.call('xpp_list_odata_entities', {});
        assert.match(response.text, /^REFUSED: Discovering OData entities runs only on unified developer environments \(OnlineDev\); .* is OnlineProd\. Nothing was done\./);
        assert.equal(calls, 0);
        assert.equal(http.remaining(), 0);
    } finally {
        http.restore();
        stop(box);
    }
});

test('OData reads discard over-limit, missing-company and cross-company response rows', async () => {
    const cases = [
        {
            label: 'over-limit',
            rows: [
                { dataAreaId: 'USMF', CustomerAccount: 'C-1' },
                { dataAreaId: 'USMF', CustomerAccount: 'C-2' },
            ],
            message: /more rows than requested \(2 > 1\)/,
        },
        {
            label: 'missing-company',
            rows: [{ CustomerAccount: 'C-1' }],
            message: /without the requested company scope/,
        },
        {
            label: 'mismatched-company',
            rows: [{ dataAreaId: 'DEMF', CustomerAccount: 'C-1' }],
            message: /without the requested company scope/,
        },
    ];
    for (const sample of cases) {
        const odataFetch = async (/** @type {string | URL | Request} */ input) => {
            if (String(input).endsWith('/data/')) {
                return new Response(JSON.stringify({ value: [{ name: 'CustomersV3', kind: 'EntitySet' }] }), { status: 200 });
            }
            return new Response(JSON.stringify({ value: sample.rows }), { status: 200 });
        };
        const box = sandbox({ allowData: true, overrides: { odataFetch } });
        const http = replay(fixture('status-dev.json'));
        try {
            const result = await box.call('xpp_read_odata_entity', {
                entity: 'CustomersV3', company: 'USMF', fields: ['CustomerAccount'], top: 1,
            });
            assert.equal(result.isError, true, sample.label);
            assert.match(result.text, sample.message, sample.label);
            assert.doesNotMatch(result.text, /C-1|C-2|DEMF/, 'mis-scoped rows are not returned');
            assert.equal(http.remaining(), 0, 'only a recorded OnlineDev status is used');
        } finally {
            http.restore();
            stop(box);
        }
    }
});

test('OData is not zero-SDK: active config and local PackagesLocalDirectory are required', async () => {
    let calls = 0;
    const odataFetch = async () => {
        calls++;
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
    };
    const noConfig = sandbox({ allowData: true, config: false, overrides: { odataFetch } });
    try {
        const response = await noConfig.call('xpp_list_odata_entities', {});
        assert.match(response.text, /^NO ENVIRONMENT: No D365FO metadata configuration found\./);
        assert.equal(calls, 0);
    } finally {
        stop(noConfig);
    }

    const missingPackages = sandbox({ allowData: true, overrides: { odataFetch } });
    try {
        const config = JSON.parse(fs.readFileSync(missingPackages.configFile, 'utf8'));
        fs.rmSync(path.join(config.FrameworkDirectory, 'bin'), { recursive: true, force: true });
        const response = await missingPackages.call('xpp_list_odata_entities', {});
        assert.match(response.text, /^NO ENVIRONMENT: The configuration .* points to a missing PackagesLocalDirectory/);
        assert.equal(calls, 0, 'configuration resolution rejects missing local metadata before OData');
    } finally {
        stop(missingPackages);
    }
});

test('fno_status: Azure CLI account, token check, resolved configuration and server; never a token; NEXT az login when not signed in', async () => {
    const box = sandbox();
    const r = await box.call('fno_status');
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^sign-in {5}Azure CLI: dev@contoso\.example \(tenant 11111111-2222-3333-4444-555555555555\)/);
    assert.match(r.text, /\ntoken {7}available for https:\/\/contoso\.crm\.dynamics\.com/);
    assert.match(r.text, /\ndata {8}business data tools off/);
    assert.match(r.text, /\nmode {8}read-only/);
    assert.match(r.text, /\nconfig {6}configFile: .*contoso___10\.0\.2790\.108\.json/);
    assert.match(r.text, /\nproject {5}file: .*XvsDemo\.rnrproj/);
    assert.match(r.text, /\nserver {6}version: \d+\.\d+\.\d+/);
    assert.doesNotMatch(r.text, /NEXT:/);
    assertNoSecrets(box);

    for (const [state, next] of /** @type {[any, RegExp][]} */ ([['not-signed-in', /NOT SIGNED IN: the Azure CLI is not signed in[\s\S]*NEXT: Ask the user to open a terminal and run `az login`/],
        ['missing', /NOT SIGNED IN: the Azure CLI \(az\) is not installed[\s\S]*NEXT: Ask the user to install the Azure CLI/]])) {
        const s = sandbox({ az: fakeAz({ state }) });
        const out = await s.call('fno_status');
        assert.equal(out.isError, false);
        assert.match(out.text, next);
        assert.ok(s.az.runs.every((/** @type {string[]} */ a) => a[1] === 'show'));
    }
    const otherTenant = sandbox({ az: fakeAz({ token: () => undefined }) });
    const o = await otherTenant.call('fno_status');
    assert.match(o.text, /token {7}NOT AVAILABLE for https:\/\/contoso\.crm\.dynamics\.com/);
    const http = replay(fixture('status-dev.json'));
    try {
        const e = await otherTenant.call('xpp_environment_status');
        assert.match(e.text, /^NOT SIGNED IN: The Azure CLI is signed in as dev@contoso\.example .*returns no token for https:\/\/contoso\.crm\.dynamics\.com/);
    } finally {
        http.restore();
    }
});

test('Azure CLI: only account show and get-access-token run; tokens cached in memory until shortly before they expire', async () => {
    for (const args of [['login'], ['logout'], ['account', 'set'], ['account', 'clear'], ['login', '--use-device-code']]) {
        assert.equal(cloud.isAllowedAzCommand(args), false, args.join(' '));
        await assert.rejects(cloud.runAz(args), /Refused az command/);
    }
    const az = fakeAz();
    const signIn = new cloud.SignIn(az);
    assert.equal(await signIn.getToken('https://contoso.crm.dynamics.com/api/data'), Token);
    assert.equal(await signIn.getToken('https://contoso.crm.dynamics.com/'), Token);
    assert.equal(az.runs.filter((/** @type {string[]} */ a) => a[1] === 'get-access-token').length, 1, 'second call from memory');
    await assert.rejects(signIn.getToken('http://evil.example'), /Only https resources/);

    const shortLived = fakeAz({ expiresInSeconds: 60 });
    const s2 = new cloud.SignIn(shortLived);
    await s2.getToken(Dataverse);
    await s2.getToken(Dataverse);
    assert.equal(shortLived.runs.filter((/** @type {string[]} */ a) => a[1] === 'get-access-token').length, 2, 'a token about to expire is not reused');
});

test('xpp_environments lists the active, the plugin\'s and XPPConfig\'s environments, and online ones', async () => {
    const box = sandbox({ registry: new Map() });
    box.registry.set('CurrentMetadataConfig', box.configFile);
    const http = replay(fixture('discovery.json'));
    try {
        const r = await box.call('xpp_environments', { online: true });
        assert.match(r.text, /^ACTIVE: contoso \(unified developer environment, application 10\.0\.2790\.108\), Dataverse https:\/\/contoso\.crm\.dynamics\.com/);
        assert.match(r.text, /\n {2}\*V contoso {2}org contoso {2}10\.0\.2790\.108 {2}https:\/\/contoso\.operations\.dynamics\.com/);
        assert.match(r.text, /Online \(Dataverse environments you can open, 2\):\n {2}Contoso UDE {2}https:\/\/contoso\.crm\.dynamics\.com/);
    } finally {
        http.restore();
    }
});

test('xpp_connect_environment: checks, prerequisites, setup as an operation without touching Visual Studio\'s configuration', async () => {
    const registry = new Map([['CurrentMetadataConfig', 'C:\\VS\\other___10.0.1.json'], ['FrameworkDirectory', 'C:\\VS\\PLD']]);
    /** @type {any[]} */
    const setups = [];
    const box = sandbox({
        config: false, registry,
        overrides: {
            prerequisites: async () => [{ id: 'windows', label: 'Windows', ok: true, detail: 'ok' }],
            setup: async (/** @type {string} */ url, /** @type {any} */ options) => {
                setups.push({ url, serverExe: options.serverExe, activateInVisualStudio: options.activateInVisualStudio });
                options.progress.report('Downloading PackagesLocalDirectory.zip: 50%', 'download');
                const written = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Dynamics365', 'XPPConfig', 'contoso___10.0.2790.108.json');
                return written;
            },
        },
    });
    const invalidUrl = await box.call('xpp_connect_environment', { environmentUrl: 'https://make.powerapps.com/environments/x' });
    assert.match(invalidUrl.text, /^INVALID INPUT: That is a portal page/);

    const signedOut = sandbox({ config: false, az: fakeAz({ state: 'not-signed-in' }) });
    const ns = await signedOut.call('xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com' });
    assert.match(ns.text, /^NOT SIGNED IN: .*\nNEXT: Ask the user to open a terminal and run `az login`/);

    const http0 = replay(fixture('ude-prod.json'));
    try {
        const prod = await box.call('xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com' });
        assert.match(prod.text, /^REFUSED: https:\/\/contoso\.crm\.dynamics\.com is OnlineProd, not a unified developer environment/);
    } finally {
        http0.restore();
    }

    const missing = sandbox({ config: false, overrides: { prerequisites: async () => [
        { id: 'localDb', label: 'SQL Server for cross references', ok: false, detail: 'Not installed', fix: 'install', infoUrl: 'https://www.microsoft.com/download/details.aspx?id=108836' },
        { id: 'diskSpace', label: '16.0 GB free disk space', ok: false, detail: '3.0 GB free on C:\\' }] } });
    const http1 = replay(fixture('ude-dev.json'));
    try {
        const r = await missing.call('xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com' });
        assert.match(r.text, /^PREREQUISITES MISSING: This machine is not ready/);
        assert.match(r.text, /SQL Server for cross references: Not installed \(needs administrator rights: the user installs it/);
        assert.match(r.text, /NEXT: .*does not run installers or anything that needs administrator rights/);
    } finally {
        http1.restore();
    }

    const http2 = replay(fixture('ude-dev.json'));
    try {
        let r = await box.call('xpp_connect_environment', { environmentUrl: 'contoso.crm.dynamics.com' });
        const id = /operation (op-[\w-]+)/.exec(r.text)?.[1];
        if (/^RUNNING/.test(r.text)) r = await box.call('fno_operation_status', { operationId: id, waitSeconds: 10 });
        assert.equal(r.isError, false, r.text);
        assert.match(r.text, /^CONNECTED: contoso \(application 10\.0\.2790\.108\) is the active environment/);
        assert.match(r.text, /Visual Studio's active configuration was not changed\./);
    } finally {
        http2.restore();
    }
    assert.deepEqual(setups, [{ url: 'https://contoso.crm.dynamics.com', serverExe: 'C:\\fake\\XppVsCode.Server.exe', activateInVisualStudio: false }],
        'the core setup leaves Visual Studio\'s active configuration alone');
    const own = path.join(box.env.FNO_STUDIO_CACHE, 'configs', 'contoso___10.0.2790.108.json');
    assert.ok(fs.existsSync(own), 'the plugin keeps its own configuration');
    const state = JSON.parse(fs.readFileSync(path.join(box.env.FNO_STUDIO_CACHE, 'configs', 'environments.json'), 'utf8'));
    assert.equal(state.active, own);
    assert.equal(state.environments.contoso.dataverseUrl, 'https://contoso.crm.dynamics.com');
    // The launcher (fno-studio metadata server) follows the plugin's active environment before the registry.
    const resolved = await launcher.resolveConfig({}, { env: {}, cwd: box.dir, readRegistry: async () => 'C:\\VS\\other___10.0.1.json',
        pluginStateFile: path.join(box.env.FNO_STUDIO_CACHE, 'configs', 'environments.json') });
    assert.equal(resolved.configFile, own);

    const check = sandbox({ config: false });
    const http3 = replay(coreFixture('ude-check.json'));
    try {
        const r = await check.call('xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com', checkOnly: true });
        assert.match(r.text, /^CHECK PASSED: https:\/\/contoso\.crm\.dynamics\.com/);
        assert.doesNotMatch(r.text, /sig=|blob\.core/, 'download links (SAS) are never shown');
    } finally {
        http3.restore();
    }
});

test('xpp_select_environment makes another configuration active without the registry', async () => {
    const box = sandbox({ config: false });
    const r = await box.call('xpp_select_environment', { environment: 'contoso' });
    assert.match(r.text, /^ACTIVE: contoso/);
    const unknown = await box.call('xpp_select_environment', { environment: 'nowhere' });
    assert.match(unknown.text, /^NO ENVIRONMENT: No environment or configuration named "nowhere"/);
    assert.equal(box.registry.size, 0);
});

test('operations: one environment-changing operation at a time; bounded output; cancel', async () => {
    const ops = new cloud.Operations();
    const op = ops.start('deploy', 'Deploy', 'contoso', (/** @type {any} */ { log, signal }) => new Promise((resolve, reject) => {
        for (let i = 0; i < 500; i++) log.line(`line ${i} password=hunter2`);
        signal.addEventListener('abort', () => reject(new Error('Stopped waiting. The deployment keeps running on the environment.')));
    }));
    assert.throws(() => ops.start('sync', 'Sync', 'contoso', async () => 'x'), (/** @type {any} */ e) => e.code === 'BUSY');
    ops.cancel(op.id);
    const ended = await ops.wait(op.id, 5);
    assert.equal(ended.state, 'cancelled');
    assert.ok(ended.lines.length <= 200);
    const text = ops.format(ended);
    assert.match(text, /^CANCELLED: Deploy\. FAILED: Stopped waiting/);
    assert.ok(!text.includes('hunter2'));
    assert.ok(text.split('\n').length < 25);
});

test('redact, refuseNonSelect, options', () => {
    assert.equal(cloud.redact(`Authorization: Bearer ${Token}`), 'Authorization: Bearer [redacted]');
    assert.equal(cloud.redact(`token ${Token} end`), 'token [redacted token] end');
    assert.equal(cloud.redact('Password=abc;User Id=x'), 'Password=[redacted];User Id=x');
    assert.equal(cloud.redact('https://a.blob.core.windows.net/x.zip?sv=1&sig=abc123&se=2'), 'https://a.blob.core.windows.net/x.zip?sv=1&sig=[redacted]&se=2');
    assert.equal(cloud.refuseNonSelect('select 1'), undefined);
    assert.match(cloud.refuseNonSelect('update x set y = 1') ?? '', /only a SELECT/);
    const o = cloud.cloudOptions({ LOCALAPPDATA: 'C:\\x', FNO_STUDIO_ALLOW_DATA: '${user_config.allowData}' });
    assert.equal(o.allowData, false, 'an unsubstituted option is off');
    assert.equal(cloud.cloudOptions({ LOCALAPPDATA: 'C:\\x', FNO_STUDIO_ALLOW_DATA: 'true' }).allowData, true);
});

test('no sign-in flow, no PowerShell or DPAPI in fno-cloud', () => {
    const source = fs.readdirSync(path.join(__dirname, '..', 'src', 'cloud')).map(f => fs.readFileSync(path.join(__dirname, '..', 'src', 'cloud', f), 'utf8')).join('\n');
    assert.doesNotMatch(source, /acquireToken|msal|['"]login['"]|['"]logout['"]|--use-device-code|['"]powershell(\.exe)?['"]|powershell\.exe|ProtectedData|CryptProtect|dpapi/i);
    const bundle = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'fno-studio', 'cloud', 'cloud.js'), 'utf8');
    assert.doesNotMatch(bundle, /msal|ProtectedData|CryptProtect|['"]login['"]|['"]logout['"]/i);
});

test('xpp_database_insights, xpp_explain_plan, xpp_forget_database_credentials', async () => {
    const box = sandbox({ allowData: true });
    const list = await box.call('xpp_database_insights');
    assert.match(list.text, /^- Missing indexes: /m);
    const none = await box.call('xpp_database_insights', { insight: 'Missing indexes' });
    assert.match(none.text, /^NO DATABASE ACCESS/);
    const unknown = await box.call('xpp_database_insights', { insight: 'nonsense' });
    assert.match(unknown.text, /^INVALID INPUT: Unknown insight/);
    const refused = await box.call('xpp_explain_plan', { sql: 'DELETE FROM CUSTTRANS' });
    assert.match(refused.text, /^REFUSED: Not explained/);
    await box.services.vault.set('contoso', {
        server: 'spartan-srv-test-0000.database.windows.net', database: 'db_test', user: 'JIT-USER-NAME-SHOULD-NOT-LEAK', password: 'JIT-PASSWORD-SHOULD-NOT-LEAK',
        role: 'Reader', expiration: '2099-01-01T00:00:00Z', expiresAt: Date.parse('2099-01-01T00:00:00Z'), allowedAddresses: '203.0.113.10', requestedAt: 0,
    });
    try {
        const insight = await box.call('xpp_database_insights', { insight: 'missing indexes', maxRows: 5 });
        assert.equal(insight.isError, false, insight.text);
        assert.match(insight.text, /^Missing indexes: .*\nQUERY OK/);
        const plan = await box.call('xpp_explain_plan', { sql: 'SELECT SUM(AMOUNTMST) FROM CUSTTRANS WHERE ACCOUNTNUM = 1' });
        assert.equal(plan.isError, false, plan.text);
        assert.match(plan.text, /^Estimated cost 12\.5, 4 operator\(s\)\.\nMissing indexes:\n- CUSTTRANS \(ACCOUNTNUM\)/);
        const forget = await box.call('xpp_forget_database_credentials');
        assert.match(forget.text, /^Forgot the database credentials of contoso/);
        assert.equal(await box.services.vault.get('contoso'), undefined);
    } finally {
        stop(box);
    }
    assertNoSecrets(box);
    const off = sandbox();
    const names = (await off.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })), off.responses.get(1).result.tools.map((/** @type {any} */ t) => t.name));
    assert.ok(!names.includes('xpp_database_insights') && !names.includes('xpp_explain_plan'), 'data tools only with allowData');
});

test('xpp_application_versions: lists versions; deletes only picked, confirmed, non-active versions', async () => {
    const box = sandbox();
    const root = path.join(box.env.LOCALAPPDATA, 'Microsoft', 'Dynamics365');
    for (const v of ['10.0.2790.108', '10.0.2000.10']) {
        fs.mkdirSync(path.join(root, v, 'PackagesLocalDirectory'), { recursive: true });
        fs.writeFileSync(path.join(root, v, 'PackagesLocalDirectory', 'x.bin'), 'x'.repeat(1000));
    }
    await box.call('xpp_select_environment', { environment: box.configFile });
    const list = await box.call('xpp_application_versions', { action: 'list' });
    assert.match(list.text, /10\.0\.2790\.108 .*used by contoso/);
    assert.match(list.text, /10\.0\.2000\.10 .*no configuration uses it/);
    const unconfirmed = await box.call('xpp_application_versions', { action: 'delete', versions: ['10.0.2000.10'] });
    assert.match(unconfirmed.text, /^REFUSED: Deleting 10\.0\.2000\.10/);
    assert.ok(fs.existsSync(path.join(root, '10.0.2000.10')));
    const unknown = await box.call('xpp_application_versions', { action: 'delete', versions: ['..\\XPPConfig'], confirmedByUser: true });
    assert.match(unknown.text, /^INVALID INPUT/);
    const done = await box.call('xpp_application_versions', { action: 'delete', versions: ['10.0.2000.10'], confirmedByUser: true });
    assert.match(done.text, /^Deleted 10\.0\.2000\.10\./);
    assert.ok(!fs.existsSync(path.join(root, '10.0.2000.10')));
    assert.ok(fs.existsSync(path.join(root, 'XPPConfig')));
});

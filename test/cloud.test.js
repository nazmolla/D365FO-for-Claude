'use strict';
// Unit tests of fno-cloud, run against the committed bundle (what the plugin ships). No live calls: sign-in is a fake
// MSAL client or a fake Azure CLI, HTTP is replayed from recorded responses (test/fixtures/cloud and the core's own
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

/** A reversible stand-in for DPAPI: the plain text never appears in the file. */
const fakeProtector = {
    protect: async (/** @type {Buffer} */ d) => Buffer.from('FAKEDPAPI:' + Buffer.from(d).reverse().toString('base64')),
    unprotect: async (/** @type {Buffer} */ d) => {
        const text = d.toString();
        if (!text.startsWith('FAKEDPAPI:')) throw new Error('not protected');
        return Buffer.from(text.slice(10), 'base64').reverse();
    },
};

/** A fake MSAL public client: accounts in memory, silent tokens, an interactive flow that never opens a browser. */
function fakeMsal({ signedIn = true, interactive = /** @type {any} */ (undefined) } = {}) {
    const account = { username: 'dev@contoso.example', tenantId: '11111111-2222-3333-4444-555555555555', homeAccountId: 'h', environment: 'login', localAccountId: 'l' };
    /** @type {any[]} */
    const accounts = signedIn ? [account] : [];
    const calls = { silent: /** @type {string[]} */ ([]), interactive: 0 };
    return {
        calls,
        getAccounts: async () => accounts.slice(),
        acquireTokenSilent: async (/** @type {any} */ r) => {
            calls.silent.push(r.scopes[0]);
            return accounts.length ? { accessToken: Token } : null;
        },
        acquireTokenInteractive: async (/** @type {any} */ r) => {
            calls.interactive++;
            if (!interactive) throw new Error('interactive sign-in must not run in this test');
            await interactive(r);
            accounts.push(account);
            return { accessToken: Token, account };
        },
        removeAccount: async (/** @type {any} */ a) => { accounts.splice(accounts.indexOf(a), 1); },
    };
}

/**
 * A sandbox: LOCALAPPDATA with an XPPConfig configuration of a unified environment (contoso), a built package, an X++
 * project, and fno-cloud's services with fakes.
 * @param {{ allowData?: boolean, config?: boolean, mode?: string, msal?: any, az?: any, local?: boolean, overrides?: any, registry?: Map<string,string> }} [o]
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
    const fakeRegistry = {
        read: async (/** @type {string} */ n) => registry.get(n),
        write: async (/** @type {string} */ n, /** @type {string} */ v) => { registry.set(n, v); },
        remove: async (/** @type {string} */ n) => { registry.delete(n); },
    };
    const msal = o.msal === undefined ? fakeMsal() : o.msal;
    const environments = new cloud.Environments({
        root: env.FNO_STUDIO_CACHE, env, cwd: projectDir, readRegistry: fakeRegistry.read,
        resolveDataverse: async () => Dataverse,
    });
    const services = cloud.createServices({
        env,
        cwd: projectDir,
        protector: fakeProtector,
        signIn: { msal: msal ?? undefined, az: o.az, openBrowser: async () => { throw new Error('no browser in tests'); } },
        serverLaunch: async () => ({ command: process.execPath, prefix: [path.join(Fixtures, 'fake-server.js'), record] }),
        overrides: {
            environments,
            registry: fakeRegistry,
            serverExe: async () => 'C:\\fake\\XppVsCode.Server.exe',
            publicAddress: async () => '203.0.113.10',
            startWaitMs: 2000,
            signInWaitSeconds: 2,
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
    return { dir, env, configFile, services, call, mcp, outputs, responses, notifications, registry, record, msal, custom, environments };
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
    assert.match(init.instructions, /ONLY in the browser/);
    await off.mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const names = off.responses.get(2).result.tools.map((/** @type {any} */ t) => t.name);
    assert.deepEqual(names, ['xpp_sign_in', 'xpp_sign_out', 'xpp_environments', 'xpp_select_environment', 'xpp_environment_status',
        'xpp_connect_environment', 'xpp_deploy', 'xpp_run_tests', 'fno_operation_status']);
    for (const tool of off.responses.get(2).result.tools) {
        assert.ok(tool.description.length > 80, `${tool.name} has a description`);
        assert.equal(tool.inputSchema.type, 'object');
    }
    // A data tool can't be called when it is off: it is unknown, not just unlisted.
    const hidden = await off.call('xpp_query_data', { sql: 'SELECT 1' });
    assert.equal(hidden.error.code, -32602);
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
    assert.equal(withData.length, 12);
    assert.ok(['xpp_request_database_credentials', 'xpp_query_data', 'xpp_reconcile_data'].every(n => withData.includes(n)));
});

test('protocol: the bundle runs as a stdio MCP server', async () => {
    const { spawn } = require('child_process');
    const box = sandbox();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'plugins', 'fno-studio', 'cloud', 'cloud.js')], {
        env: { ...process.env, ...box.env, FNO_STUDIO_CLIENT_ID: '', FNO_STUDIO_ALLOW_DATA: 'false' }, windowsHide: true,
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
    assert.equal(lines[1].result.tools.length, 9);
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
    assert.deepEqual(box.msal.calls.silent, [`${Dataverse}/.default`]);
    assert.equal(box.msal.calls.interactive, 0, 'a tool never starts an interactive sign-in');
    assertNoSecrets(box);

    const signedOut = sandbox({ msal: fakeMsal({ signedIn: false }) });
    const r2 = await signedOut.call('xpp_environment_status');
    assert.equal(r2.isError, true);
    assert.match(r2.text, /^NOT SIGNED IN: No sign-in for https:\/\/contoso\.crm\.dynamics\.com\.\nNEXT: Call xpp_sign_in/);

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
    const box = sandbox();
    const http = replay([...fixture('status-dev.json'), ...coreFixture('deploy.json')]);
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
        const created = JSON.parse(http.requests.find((/** @type {any} */ r) => r.method === 'POST' && /msprov_fnopackages$/.test(r.url)).body);
        assert.equal(created.msprov_name, 'XvsPkg_1_0_0_1_managed.zip');
        assert.equal(created.msprov_dbsyncoptions, 0);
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

test('database credentials: Writer refused unless asked; Reader kept protected, never shown; local needs none', async () => {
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
    const file = path.join(box.env.FNO_STUDIO_CACHE, 'credentials', 'contoso.dat');
    const stored = fs.readFileSync(file, 'utf8');
    assert.ok(stored.startsWith('FAKEDPAPI:') && !stored.includes('JIT-PASSWORD'), 'protected at rest');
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

test('xpp_sign_in: browser sign-in as an operation (fake MSAL); already signed in; no clientId and no az; sign out', async () => {
    /** @type {any[]} */
    const asked = [];
    const msal = fakeMsal({ signedIn: false, interactive: async (/** @type {any} */ r) => { asked.push(r); await new Promise(res => setTimeout(res, 100)); } });
    const box = sandbox({ msal });
    const r = await box.call('xpp_sign_in');
    assert.match(r.text, /^SIGNED IN: dev@contoso\.example \(browser sign-in\) for https:\/\/contoso\.crm\.dynamics\.com\./);
    assert.deepEqual(asked[0].scopes, [`${Dataverse}/.default`]);
    assert.equal(asked[0].prompt, 'select_account');
    assert.equal(asked[0].deviceCode, undefined);
    const again = await box.call('xpp_sign_in');
    assert.match(again.text, /^SIGNED IN: dev@contoso\.example/);
    assert.equal(msal.calls.interactive, 1, 'signed in: no second browser window');

    const slow = fakeMsal({ signedIn: false, interactive: () => new Promise(res => setTimeout(res, 2500)) });
    const pending = sandbox({ msal: slow, overrides: { signInWaitSeconds: 0.2 } });
    const p = await pending.call('xpp_sign_in', { environmentUrl: 'https://contoso.crm.dynamics.com' });
    assert.match(p.text, /^RUNNING: Browser sign-in for https:\/\/contoso\.crm\.dynamics\.com .*complete the sign-in there/);
    const id = /operation (op-[\w-]+)/.exec(p.text)?.[1];
    const done = await pending.call('fno_operation_status', { operationId: id, waitSeconds: 10 });
    assert.match(done.text, /^SIGNED IN: dev@contoso\.example/);

    const unconfigured = sandbox({ msal: null });
    const u = await unconfigured.call('xpp_sign_in');
    assert.equal(u.isError, true);
    assert.match(u.text, /^NOT SIGNED IN: Browser sign-in is not configured/);
    assert.match(u.text, /NEXT: .*plugin options "clientId".*Never ask for a password or a token in the chat\./);

    const out = await box.call('xpp_sign_out');
    assert.match(out.text, /^Signed out dev@contoso\.example: the plugin's token cache is empty\./);
    const after = await box.call('xpp_environment_status');
    assert.match(after.text, /^NOT SIGNED IN/);
    assertNoSecrets(box);
});

test('Azure CLI fallback: used only when `az account show` succeeds; never signs in', async () => {
    /** @type {string[][]} */
    const runs = [];
    const signedOut = cloud.azureCli(async (/** @type {string[]} */ args) => { runs.push(args); return { ok: false, stdout: '' }; });
    assert.equal(await signedOut.token('https://contoso.crm.dynamics.com/'), undefined);
    assert.deepEqual(runs, [['account', 'show', '--output', 'json']], 'no get-access-token, no login');

    /** @type {string[][]} */
    const runs2 = [];
    const signedIn = cloud.azureCli(async (/** @type {string[]} */ args) => {
        runs2.push(args);
        return args[1] === 'show' ? { ok: true, stdout: JSON.stringify({ user: { name: 'dev@contoso.example' }, tenantId: 't' }) } : { ok: true, stdout: `${Token}\n` };
    });
    assert.equal(await signedIn.token('https://contoso.crm.dynamics.com/api/data'), Token);
    assert.deepEqual(runs2[1], ['account', 'get-access-token', '--resource', 'https://contoso.crm.dynamics.com', '--query', 'accessToken', '--output', 'tsv']);
    assert.ok(runs2.every(a => !a.includes('login')));
    await assert.rejects(signedIn.token('http://evil.example'), /Only https resources/);

    const box = sandbox({ msal: null, az: signedIn });
    const http = replay(fixture('status-dev.json'));
    try {
        const r = await box.call('xpp_environment_status');
        assert.match(r.text, /^READY/);
    } finally {
        http.restore();
    }
    const s = await box.call('xpp_sign_in');
    assert.match(s.text, /^SIGNED IN: dev@contoso\.example \(Azure CLI\)/);
    assertNoSecrets(box);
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
                setups.push({ url, serverExe: options.serverExe });
                options.progress.report('Downloading PackagesLocalDirectory.zip: 50%', 'download');
                // What the core's setup does to the registry when Visual Studio has no configuration of this environment.
                registry.set('CurrentMetadataConfig', 'C:\\written-by-setup.json');
                registry.set('FrameworkDirectory', 'C:\\written-by-setup');
                const written = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Dynamics365', 'XPPConfig', 'contoso___10.0.2790.108.json');
                return written;
            },
        },
    });
    const invalidUrl = await box.call('xpp_connect_environment', { environmentUrl: 'https://make.powerapps.com/environments/x' });
    assert.match(invalidUrl.text, /^INVALID INPUT: That is a portal page/);

    const signedOut = sandbox({ config: false, msal: fakeMsal({ signedIn: false }) });
    const ns = await signedOut.call('xpp_connect_environment', { environmentUrl: 'https://contoso.crm.dynamics.com' });
    assert.match(ns.text, /^NOT SIGNED IN: .*\nNEXT: Call xpp_sign_in with environmentUrl https:\/\/contoso\.crm\.dynamics\.com/);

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
    assert.deepEqual(setups, [{ url: 'https://contoso.crm.dynamics.com', serverExe: 'C:\\fake\\XppVsCode.Server.exe' }]);
    assert.equal(registry.get('CurrentMetadataConfig'), 'C:\\VS\\other___10.0.1.json', 'registry restored');
    assert.equal(registry.get('FrameworkDirectory'), 'C:\\VS\\PLD');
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
    const o = cloud.cloudOptions({ LOCALAPPDATA: 'C:\\x', FNO_STUDIO_CLIENT_ID: 'not-a-guid', FNO_STUDIO_TENANT: 'contoso.onmicrosoft.com', FNO_STUDIO_ALLOW_DATA: '${user_config.allowData}' });
    assert.equal(o.clientId, undefined);
    assert.equal(o.tenant, 'contoso.onmicrosoft.com');
    assert.equal(o.allowData, false, 'an unsubstituted option is off');
    assert.equal(o.problems.length, 1);
    assert.equal(cloud.cloudOptions({ LOCALAPPDATA: 'C:\\x', FNO_STUDIO_ALLOW_DATA: 'true' }).allowData, true);
});

test('MSAL cache plugin: the cache file is protected and reloaded when another process changed it', async () => {
    const dir = path.join(tmpRoot, 'cache');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'msal-cache.dat');
    const plugin = new cloud.ProtectedCachePlugin(file, fakeProtector);
    let cache = '';
    const context = (/** @type {boolean} */ changed) => ({ cacheHasChanged: changed, tokenCache: { serialize: () => '{"RefreshToken":{"x":"SHOULD-NOT-LEAK"}}', deserialize: (/** @type {string} */ t) => { cache = t; } } });
    await plugin.afterCacheAccess(/** @type {any} */ (context(true)));
    assert.ok(!fs.readFileSync(file, 'utf8').includes('SHOULD-NOT-LEAK'));
    const other = new cloud.ProtectedCachePlugin(file, fakeProtector);
    await other.beforeCacheAccess(/** @type {any} */ (context(false)));
    assert.equal(cache, '{"RefreshToken":{"x":"SHOULD-NOT-LEAK"}}');
});

test('DPAPI (Windows): protects and unprotects for the current user', { skip: process.platform !== 'win32' }, async () => {
    const data = Buffer.from('round trip ü 123');
    const protectedData = await cloud.dpapi.protect(data);
    assert.ok(!protectedData.includes(data));
    assert.deepEqual(await cloud.dpapi.unprotect(protectedData), data);
});

test('the bundle has no device-code or username/password flow', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'cloud', 'auth.ts'), 'utf8');
    assert.doesNotMatch(source, /acquireTokenByDeviceCode\(|acquireTokenByUsernamePassword\(|['"]login['"]|['"]--use-device-code['"]/);
});

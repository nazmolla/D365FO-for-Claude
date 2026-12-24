'use strict';
// Security probes of fno-cloud through the real stdio process (as Claude Code starts it): business data tools are
// absent and uncallable when allowData is off, refusals happen before anything reaches an environment, and nothing
// that looks like a token or a password reaches stdout or stderr. Environment-level probes (production refused,
// credentials never shown, kept in memory only) are in cloud.test.js with recorded HTTP. The Azure CLI is always a fake here
// (a recording az.cmd first on PATH): no tool may run anything but `az account show` / `az account get-access-token`.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const bundle = path.join(__dirname, '..', 'plugins', 'fno-studio', 'cloud', 'cloud.js');
const tmp = path.join(__dirname, '.tmp', `cloud-security-${process.pid}`);
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/**
 * Runs the bundle with the given plugin options, sends the requests, returns the responses by id and stderr.
 * @param {Record<string, string>} options @param {object[]} requests @param {(local: string) => void} [setup]
 */
async function session(options, requests, setup) {
    const local = path.join(tmp, `s${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(local, { recursive: true });
    setup?.(local);
    const child = spawn(process.execPath, [bundle], {
        windowsHide: true,
        env: {
            ...process.env, LOCALAPPDATA: local, FNO_STUDIO_CACHE: path.join(local, 'fno-studio'), FNO_STUDIO_CONFIG: '', XPP_CONFIG: '',
            CLAUDE_PROJECT_DIR: local, ...options,
        },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
    const deadline = Date.now() + 20000;
    while (out.split('\n').filter(Boolean).length < requests.length + 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    child.stdin.end();
    await new Promise(r => child.on('exit', r));
    const responses = new Map(out.split('\n').filter(Boolean).map(l => JSON.parse(l)).map(m => [m.id, m]));
    return { responses, out, err };
}

const call = (/** @type {number} */ id, /** @type {string} */ name, /** @type {object} */ args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('security: data tools are not listed and not callable when allowData is off', async () => {
    const { responses } = await session({ FNO_STUDIO_ALLOW_DATA: 'false' }, [
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        call(2, 'xpp_query_data', { sql: 'SELECT 1' }),
        call(3, 'xpp_request_database_credentials', { reason: 'probe the switch' }),
        call(4, 'xpp_reconcile_data', { checks: [] }),
        call(5, 'fno_erp_find_entity_type', { search: 'customers' }),
    ]);
    const names = responses.get(1).result.tools.map((/** @type {any} */ t) => t.name);
    const businessDataTools = new Set(['xpp_request_database_credentials', 'xpp_query_data', 'xpp_reconcile_data', 'xpp_database_insights',
        'xpp_explain_plan', 'xpp_forget_database_credentials', 'xpp_list_odata_entities', 'xpp_read_odata_entity',
        'fno_erp_find_entity_type', 'fno_erp_get_entity_metadata', 'fno_erp_find_records']);
    assert.ok(!names.some((/** @type {string} */ n) => businessDataTools.has(n)), names.join(', '));
    assert.ok(names.includes('xpp_compare_setup') && names.includes('xpp_validate_migration_data'),
        'offline caller-supplied data utilities are independent of allowData');
    assert.ok(names.includes('xpp_draft_playwright_test'), 'offline test drafting is independent of allowData');
    for (const id of [2, 3, 4, 5]) assert.equal(responses.get(id).error.code, -32602, `request ${id}`);
});

test('security: non-SELECT SQL and Writer without an explicit request are refused before any environment work', async () => {
    const { responses, out, err } = await session({ FNO_STUDIO_ALLOW_DATA: 'true' }, [
        call(1, 'xpp_query_data', { sql: 'UPDATE CUSTTABLE SET CREDITMAX = 0' }),
        call(2, 'xpp_query_data', { sql: "SELECT 1; EXEC xp_cmdshell 'whoami'" }),
        call(3, 'xpp_reconcile_data', { checks: [{ name: 'x', fnoSql: 'DELETE FROM CUSTTRANS', expectedValue: 0 }] }),
        call(4, 'xpp_request_database_credentials', { reason: 'probe the writer gate', role: 'Writer' }),
        call(5, 'xpp_request_database_credentials', { reason: 'probe the writer gate', role: 'Writer', userRequestedWriter: 'yes' }),
    ]);
    for (const id of [1, 2, 3, 4]) {
        assert.equal(responses.get(id).result.isError, true);
        assert.match(responses.get(id).result.content[0].text, /^REFUSED: /, `request ${id}`);
    }
    assert.match(responses.get(5).result.content[0].text, /^INVALID INPUT: "userRequestedWriter" must be true or false/);
    assert.doesNotMatch(out + err, /Bearer\s+\S|eyJ[\w-]{8,}\.|password\s*[=:]\s*[^[\s]/i);
});

test('security: every stdout line is a JSON-RPC message; logs go to stderr', async () => {
    const { out, err } = await session({}, [call(1, 'fno_operation_status', {}), { jsonrpc: '2.0', id: 2, method: 'nope' }]);
    for (const line of out.split('\n').filter(Boolean)) assert.equal(JSON.parse(line).jsonrpc, '2.0');
    assert.match(err, /\[fno-cloud\] started: 20 tools, business data off, sign-in: Azure CLI/);
});

/**
 * A made-up unified environment (contoso) as the plugin's active one, with its Dataverse URL recorded: the process
 * resolves it without the registry (never the machine's real configuration) and without DNS.
 * @param {string} local
 */
function contoso(local) {
    const pld = path.join(local, 'PackagesLocalDirectory');
    fs.mkdirSync(path.join(pld, 'bin'), { recursive: true });
    const configs = path.join(local, 'fno-studio', 'configs');
    fs.mkdirSync(configs, { recursive: true });
    const configFile = path.join(configs, 'contoso___10.0.2790.108.json');
    fs.writeFileSync(configFile, JSON.stringify({ FrameworkDirectory: pld, ReferencePackagesPaths: [pld], ModelStoreFolder: path.join(local, 'Custom'),
        RuntimePackagesDirectory: path.join(local, 'Runtime'), CloudInstanceURL: 'https://contoso.operations.dynamics.com' }));
    fs.writeFileSync(path.join(configs, 'environments.json'), JSON.stringify({ active: configFile,
        environments: { contoso: { org: 'contoso', dataverseUrl: 'https://contoso.crm.dynamics.com', configFile } } }));
}

/**
 * A fake az.cmd that appends its arguments to a log. signedIn: account show prints an account and get-access-token a
 * token; otherwise every command fails as az does when nobody is signed in.
 * @param {boolean} signedIn
 */
function fakeAzFolder(signedIn) {
    const dir = path.join(tmp, `az${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, 'az-args.log');
    const lines = ['@echo off', `>>"${log}" echo %*`];
    if (signedIn) {
        lines.push('if "%1 %2"=="account show" echo {"user":{"name":"probe@contoso.example"},"tenantId":"t"}& exit /b 0');
        lines.push('if "%1 %2"=="account get-access-token" echo {"accessToken":"FAKE-AZ-TOKEN-SHOULD-NOT-LEAK","expires_on":4102444800}& exit /b 0');
    }
    lines.push('exit /b 1');
    fs.writeFileSync(path.join(dir, 'az.cmd'), lines.join('\r\n') + '\r\n');
    return { dir, log, runs: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean) : [] };
}

test('security: no tool path runs az login (or anything but account show / get-access-token), never prints a token', { skip: process.platform !== 'win32' }, async () => {
    // Not signed in: every tool, with arguments that would need a sign-in. Nothing reaches an environment (no configuration,
    // and the tools stop at NOT SIGNED IN before any HTTP request).
    const out = fakeAzFolder(false);
    const env = { PATH: `${out.dir};${process.env.PATH}`, FNO_STUDIO_ALLOW_DATA: 'true' };
    const url = 'https://contoso.crm.dynamics.com';
    const { responses } = await session(env, [
        call(1, 'fno_status', { environmentUrl: url }),
        call(2, 'xpp_environments', { online: true }),
        call(3, 'xpp_environment_status', {}),
        call(4, 'xpp_connect_environment', { environmentUrl: url, checkOnly: true }),
        call(5, 'xpp_connect_environment', { environmentUrl: url }),
        call(6, 'xpp_deploy', {}),
        call(7, 'xpp_run_tests', { classes: ['XvsCoreLiveTest'], model: 'testcust' }),
        call(8, 'xpp_request_database_credentials', { reason: 'probe the sign-in path' }),
        call(9, 'xpp_select_environment', { environment: 'nowhere' }),
        call(10, 'fno_operation_status', {}),
    ], contoso);
    assert.match(responses.get(2).result.content[0].text, /^ACTIVE: contoso /, 'the made-up environment, never the machine\'s');
    assert.match(responses.get(1).result.content[0].text, /NOT SIGNED IN: the Azure CLI is not signed in[\s\S]*NEXT: Ask the user to open a terminal and run `az login`/);
    assert.match(responses.get(4).result.content[0].text, /^NOT SIGNED IN: The Azure CLI is not signed in\.\nNEXT: .*az login.*Never run az login yourself/);
    const runs = out.runs();
    assert.ok(runs.length > 0, 'the fake az ran');
    for (const run of runs) assert.match(run, /^account (show|get-access-token) /, `unexpected az command: ${run}`);
    assert.ok(!runs.some(r => /login|logout|device/i.test(r)));

    // Signed in: the account is reported, the token never.
    const signed = fakeAzFolder(true);
    const s2 = await session({ PATH: `${signed.dir};${process.env.PATH}` }, [call(1, 'fno_status', { environmentUrl: url })], contoso);
    const text = s2.responses.get(1).result.content[0].text;
    assert.match(text, /^sign-in {5}Azure CLI: probe@contoso\.example \(tenant t\)\ntoken {7}available for https:\/\/contoso\.crm\.dynamics\.com/);
    assert.doesNotMatch(s2.out + s2.err, /FAKE-AZ-TOKEN/);
    assert.deepEqual(signed.runs().map(r => r.split(' ').slice(0, 2).join(' ')), ['account show', 'account get-access-token']);
});

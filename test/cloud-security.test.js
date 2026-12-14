'use strict';
// Security probes of fno-cloud through the real stdio process (as Claude Code starts it): business data tools are
// absent and uncallable when allowData is off, refusals happen before anything reaches an environment, and nothing
// that looks like a token or a password reaches stdout or stderr. Environment-level probes (production refused,
// credentials never shown, protected at rest) are in cloud.test.js with recorded HTTP.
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
 * @param {Record<string, string>} options @param {object[]} requests
 */
async function session(options, requests) {
    const local = path.join(tmp, `s${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(local, { recursive: true });
    const child = spawn(process.execPath, [bundle], {
        windowsHide: true,
        env: {
            ...process.env, LOCALAPPDATA: local, FNO_STUDIO_CACHE: path.join(local, 'fno-studio'), FNO_STUDIO_CONFIG: '', XPP_CONFIG: '',
            FNO_STUDIO_CLIENT_ID: '', CLAUDE_PROJECT_DIR: local, ...options,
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
    ]);
    const names = responses.get(1).result.tools.map((/** @type {any} */ t) => t.name);
    assert.ok(!names.some((/** @type {string} */ n) => /data|credential/.test(n)), names.join(', '));
    for (const id of [2, 3, 4]) assert.equal(responses.get(id).error.code, -32602, `request ${id}`);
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
    assert.match(err, /\[fno-cloud\] started: 9 tools, business data off/);
});

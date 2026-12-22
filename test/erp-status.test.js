'use strict';
// Source-only, offline tests. No real Azure CLI, HTTP listener, environment or generated bundle.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    stdin: {
        contents: "export * from './src/erp/status'; export { SignIn, azureCli } from './src/cloud/auth';",
        resolveDir: path.resolve(__dirname, '..'), loader: 'ts',
    },
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { createErpStatus, erpOrigin, SignIn, azureCli } = loaded.exports;

const Origin = 'https://xvsdemo.operations.dynamics.com';
const Token = 'TEST-ACCESS-TOKEN.DO-NOT-RETURN';
const Session = 'SESSION-DO-NOT-RETURN';
const Protocol = '2025-03-26';
const Init = {
    protocolVersion: Protocol, capabilities: { tools: {} },
    serverInfo: { name: Token, version: Token }, instructions: Token,
};

/** @param {unknown} result @param {number} [id] @param {Record<string, string>} [headers] */
function rpc(result, id = 1, headers = {}) {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
        headers: { 'content-type': 'application/json', ...headers },
    });
}

/**
 * @param {{ fetch?: (url: string, init: any, index: number) => Response | Promise<Response>,
 * token?: string | undefined, authError?: boolean, timeoutMs?: number }} [options]
 */
function sandbox(options = {}) {
    /** @type {any[]} */
    const calls = [];
    /** @type {string[][]} */
    const commands = [];
    const az = azureCli(async (/** @type {string[]} */ args) => {
        commands.push(args);
        if (options.authError) { throw new Error(Token); }
        return { ok: true, stdout: JSON.stringify(args[1] === 'show'
            ? { user: { name: 'probe@contoso.example' }, tenantId: 'test-tenant' }
            : { accessToken: 'token' in options ? options.token : Token, expires_on: Math.floor(Date.now() / 1000) + 3600 }) };
    });
    const signIn = new SignIn(az);
    const fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
        const index = calls.length;
        const message = JSON.parse(init.body);
        calls.push({ url, init, message });
        assert.equal(url, `${Origin}/mcp`);
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.referrerPolicy, 'no-referrer');
        assert.equal(init.headers.Authorization, `Bearer ${Token}`);
        assert.equal(init.headers.Accept, 'application/json, text/event-stream');
        assert.ok(['initialize', 'notifications/initialized', 'ping'].includes(message.method));
        if (options.fetch) { return options.fetch(url, init, index); }
        if (index === 0) { return rpc(Init, 1, { 'mcp-session-id': Session }); }
        if (index === 1) { return new Response(null, { status: 202 }); }
        if (index === 2) { return rpc({}, 2); }
        throw new Error('Unexpected extra request');
    };
    return { calls, commands, signIn, fetch, status: createErpStatus(Origin, { signIn, fetch, timeoutMs: options.timeoutMs }) };
}

/** @param {unknown} result */
function noSecrets(result) {
    const text = JSON.stringify(result);
    for (const secret of [Token, Session, 'probe@contoso.example', 'test-tenant']) {
        assert.ok(!text.includes(secret), `must not expose ${secret}`);
    }
}

test('ERP status: explicitly bound origin; only initialize, initialized and ping; real SignIn with fake Azure CLI', async () => {
    const s = sandbox();
    const result = await s.status();
    assert.deepEqual(result, { state: 'CONNECTED', endpoint: `${Origin}/mcp`, protocolVersion: Protocol, toolsAdvertised: true });
    assert.deepEqual(s.commands, [
        ['account', 'show', '--output', 'json'],
        ['account', 'get-access-token', '--resource', Origin, '--output', 'json'],
    ]);
    assert.deepEqual(s.calls.map(c => c.message.method), ['initialize', 'notifications/initialized', 'ping']);
    assert.deepEqual(s.calls[0].message.params.capabilities, {});
    assert.equal(s.calls[0].init.headers['Mcp-Session-Id'], undefined);
    assert.equal(s.calls[1].init.headers['Mcp-Session-Id'], Session);
    assert.equal(s.calls[2].init.headers['Mcp-Session-Id'], Session);
    assert.equal(s.calls[1].init.headers['MCP-Protocol-Version'], Protocol);
    assert.equal(s.calls[2].init.headers['MCP-Protocol-Version'], Protocol);
    assert.ok(s.calls[2].init.signal.aborted);
    noSecrets(result);
});

test('ERP status: unsupported ping is explicitly partial initialization, never a passed ping or an ignored access error', async () => {
    for (const [status, payload, expected] of [
        [400, { jsonrpc: '2.0', id: 2, error: { code: -32601, message: Token } }, 'INITIALIZED'],
        [200, { jsonrpc: '2.0', id: 2, error: { code: -32601, message: Token } }, 'INITIALIZED'],
        [400, { jsonrpc: '2.0', id: 2, result: {} }, 'PROTOCOL_ERROR'],
        [400, { jsonrpc: '2.0', id: 99, error: { code: -32601, message: Token } }, 'PROTOCOL_ERROR'],
        [400, { jsonrpc: '2.0', id: 2, error: { code: -32603, message: Token } }, 'PROTOCOL_ERROR'],
        [403, { jsonrpc: '2.0', id: 2, error: { code: -32601, message: Token } }, 'FORBIDDEN'],
        [500, { jsonrpc: '2.0', id: 2, error: { code: -32601, message: Token } }, 'HTTP_ERROR'],
    ]) {
        const s = sandbox({ fetch: (_url, _init, index) => {
            if (index === 0) return rpc(Init);
            if (index === 1) return new Response(null, { status: 202 });
            return new Response(JSON.stringify(payload), { status: Number(status), headers: { 'content-type': 'application/json' } });
        } });
        const result = await s.status();
        assert.equal(result.state, expected);
        if (expected === 'INITIALIZED') {
            assert.equal(result.pingSupported, false);
            assert.match(result.next, /Ping did not pass/);
        }
        noSecrets(result);
    }
});

test('ERP status: invalid origins rejected before auth or HTTP; no normalization loopholes', () => {
    for (const value of [
        undefined, '', 'https://operations.dynamics.com', 'http://xvsdemo.operations.dynamics.com',
        'https://xvsdemo.operations.dynamics.com.evil.example', 'https://eviloperations.dynamics.com',
        'https://xvsdemo.operations.dynamics.com@evil.example', 'https://user@xvsdemo.operations.dynamics.com',
        'https://xvsdemo.operations.dynamics.com:443', 'https://xvsdemo.operations.dynamics.com/mcp',
        `${Origin}/?x=y`, `${Origin}#fragment`, `${Origin}.`, `${Origin}\\`, ` ${Origin}`, `${Origin}\n`,
        'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://x.y.operations.dynamics.com',
        'https://-x.operations.dynamics.com', 'https://x-.operations.dynamics.com',
        'https://x%76sdemo.operations.dynamics.com', 'https://xvsdemo．operations.dynamics.com',
        `https://${'a'.repeat(64)}.operations.dynamics.com`,
    ]) {
        assert.throws(() => createErpStatus(value, {
            signIn: { getToken() { assert.fail('auth must not run'); } },
            fetch() { assert.fail('HTTP must not run'); },
        }), /explicit https/);
    }
    assert.equal(erpOrigin('HTTPS://XVSDEMO.OPERATIONS.DYNAMICS.COM/'), Origin);
    for (const timeoutMs of [0, -1, NaN, 30_001, 1.5]) {
        assert.throws(() => createErpStatus(Origin, { timeoutMs }), /timeout/);
    }
});

test('ERP status: unavailable or malformed token never starts HTTP; errors are sanitized', async () => {
    for (const options of [{ token: undefined }, { token: '' }, { token: 'bad\r\nheader' }, { authError: true }]) {
        const s = sandbox(options);
        const result = await s.status();
        assert.equal(result.state, 'NOT_SIGNED_IN');
        assert.equal(s.calls.length, 0);
        noSecrets(result);
    }
});

test('ERP status: HTTP errors and all redirects fail closed without retries or leaking bodies/locations', async () => {
    for (const [status, state] of /** @type {[number, string][]} */ ([
        [301, 'REDIRECT_REFUSED'], [302, 'REDIRECT_REFUSED'], [307, 'REDIRECT_REFUSED'], [308, 'REDIRECT_REFUSED'],
        [401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'UNAVAILABLE'], [405, 'UNAVAILABLE'],
        [429, 'HTTP_ERROR'], [500, 'HTTP_ERROR'],
    ])) {
        let cancelled = false;
        const s = sandbox({ fetch: () => new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode(Token)); },
            cancel() { cancelled = true; },
        }), { status, headers: { location: `https://evil.example/${Token}`, 'www-authenticate': Token } }) });
        const result = await s.status();
        assert.equal(result.state, state);
        assert.equal(s.calls.length, 1);
        assert.ok(cancelled);
        noSecrets(result);
    }
});

test('ERP status: invalid protocol, envelopes, sessions and initialize results stop before initialized', async () => {
    const responses = [
        () => rpc({ ...Init, protocolVersion: '2024-11-05' }),
        () => rpc({ ...Init, capabilities: [] }),
        () => rpc({ ...Init, serverInfo: null }),
        () => rpc(Init, 99),
        () => rpc(Init, 1, { 'mcp-session-id': 'invalid session' }),
        () => rpc(Init, 1, { 'mcp-session-id': 's'.repeat(1025) }),
        () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -1, message: Token } }), {
            headers: { 'content-type': 'application/json' },
        }),
        () => new Response('<html>' + Token, { headers: { 'content-type': 'text/html' } }),
        () => new Response('broken ' + Token, { headers: { 'content-type': 'application/json' } }),
        () => new Response(null, { status: 202 }),
        () => rpc([Init]),
    ];
    for (const fetch of responses) {
        const s = sandbox({ fetch });
        const result = await s.status();
        assert.equal(result.state, 'PROTOCOL_ERROR');
        assert.equal(s.calls.length, 1);
        noSecrets(result);
    }
});

test('ERP status: failure after initialization stops immediately; pong must be empty', async () => {
    for (const failureIndex of [1, 2]) {
        const s = sandbox({ fetch: (_url, _init, index) => {
            if (index === 0) { return rpc(Init); }
            if (index === failureIndex) { return rpc({ unexpected: Token }, 2); }
            return new Response(null, { status: 202 });
        } });
        const result = await s.status();
        assert.equal(result.state, 'PROTOCOL_ERROR');
        assert.equal(s.calls.length, failureIndex + 1);
        noSecrets(result);
    }
});

test('ERP status: stateless server is supported; no account or server info emitted', async () => {
    const s = sandbox({ fetch: (_url, _init, index) => {
        if (index === 0) { return rpc({ ...Init, capabilities: {} }); }
        if (index === 1) { return new Response(null, { status: 202 }); }
        return rpc({}, 2);
    } });
    const result = await s.status();
    assert.equal(result.state, 'CONNECTED');
    assert.equal(result.toolsAdvertised, false);
    assert.equal(s.calls[2].init.headers['Mcp-Session-Id'], undefined);
    noSecrets(result);
});

/** @param {string[]} chunks @param {() => void} [cancel] */
function sse(chunks, cancel = () => {}) {
    return new Response(new ReadableStream({
        start(controller) {
            for (const chunk of chunks) { controller.enqueue(new TextEncoder().encode(chunk)); }
            // Deliberately remains open after the response, as a streaming server might.
        },
        cancel,
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

test('ERP status: chunked SSE with notifications, multiline data and split CRLF; cancels stream on result', async () => {
    let cancellations = 0;
    const s = sandbox({ fetch: (_url, _init, index) => {
        if (index === 1) { return new Response(null, { status: 202 }); }
        const id = index === 0 ? 1 : 2;
        const result = index === 0 ? Init : {};
        return sse([
            ': heartbeat\r', '\n\r', '\n',
            `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: Token } })}\r\n\r\n`,
            'event: message\r\ndata: {"jsonrpc":"2.0",\r\n',
            `data: "id":${id},"result":${JSON.stringify(result)}}\r\n\r\n`,
        ], () => { cancellations++; });
    } });
    const result = await s.status();
    assert.equal(result.state, 'CONNECTED');
    assert.equal(cancellations, 2);
    noSecrets(result);
});

test('ERP status: SSE server requests are not executed, even ping or requests advertised as read-only', async () => {
    for (const method of ['sampling/createMessage', 'roots/list', 'ping', 'tools/call']) {
        const s = sandbox({ fetch: () => sse([
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: 200, method, params: { readOnlyHint: true, text: Token } })}\n\n`,
        ]) });
        const result = await s.status();
        assert.equal(result.state, 'PROTOCOL_ERROR');
        assert.equal(s.calls.length, 1);
        noSecrets(result);
    }
});

test('ERP status: bounded JSON bytes and SSE event count with cancelled response bodies', async () => {
    for (const fetch of [
        () => rpc({ ...Init, instructions: 'x'.repeat(65_536) }),
        () => sse(Array(33).fill(': keepalive\n\n')),
    ]) {
        const s = sandbox({ fetch });
        const result = await s.status();
        assert.equal(result.state, 'LIMIT_EXCEEDED');
        assert.equal(s.calls.length, 1);
        noSecrets(result);
    }
});

test('ERP status: timeout bounds HTTP and does not retry or expose thrown errors', async () => {
    const s = sandbox({ timeoutMs: 20, fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error(Token)), { once: true });
    }) });
    const result = await s.status();
    assert.equal(result.state, 'TIMEOUT');
    assert.equal(s.calls.length, 1);
    assert.ok(s.calls[0].init.signal.aborted);
    noSecrets(result);
    const failed = sandbox({ fetch() { throw new Error(Token); } });
    const failure = await failed.status();
    assert.equal(failure.state, 'CONNECTION_FAILED');
    noSecrets(failure);
});

test('ERP status: auth completing after deadline never starts HTTP', async () => {
    /** @type {(value: string) => void} */
    let release = () => {};
    let http = 0;
    const status = createErpStatus(Origin, {
        timeoutMs: 10,
        signIn: { getToken: () => new Promise(resolve => { release = resolve; }) },
        fetch: async () => { http++; throw new Error('HTTP must not run'); },
    });
    assert.equal((await status()).state, 'TIMEOUT');
    release(Token);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(http, 0);
});

test('ERP status: timeout cancels an unfinished HTTP response stream', async () => {
    let cancelled = false;
    const s = sandbox({
        timeoutMs: 20,
        fetch: () => sse([': incomplete response\n\n'], () => { cancelled = true; }),
    });
    const result = await s.status();
    assert.equal(result.state, 'TIMEOUT');
    assert.ok(cancelled);
    assert.equal(s.calls.length, 1);
    noSecrets(result);
});

test('ERP status: EOF before an SSE result and oversized SSE data fail closed', async () => {
    for (const [response, expected] of /** @type {[Response, string][]} */ ([
        [new Response('data: {"jsonrpc":"2.0"}\n\n', { headers: { 'content-type': 'text/event-stream' } }), 'PROTOCOL_ERROR'],
        [new Response(': heartbeat\n\n', { headers: { 'content-type': 'text/event-stream' } }), 'PROTOCOL_ERROR'],
        [sse(['data: ' + 'x'.repeat(65_536) + '\n\n']), 'LIMIT_EXCEEDED'],
    ])) {
        const s = sandbox({ fetch: () => response });
        const result = await s.status();
        assert.equal(result.state, expected);
        assert.equal(s.calls.length, 1);
        noSecrets(result);
    }
});

test('ERP status: separate calls never reuse protocol session IDs', async () => {
    const s = sandbox();
    await s.status();
    s.calls.length = 0;
    assert.equal((await s.status()).state, 'CONNECTED');
    assert.equal(s.calls[0].init.headers['Mcp-Session-Id'], undefined);
});

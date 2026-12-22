'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');
const built = esbuild.buildSync({
    stdin: { contents: "export * from './src/functional/approvals'; export * from './src/functional/configuration'; export * from './src/functional/browser';",
        resolveDir: path.resolve(__dirname, '..'), loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false,
});
/** @type {any} */
const mod = { exports: {} };
new Function('require', 'module', 'exports', '__filename', built.outputFiles[0].text)(require, mod, mod.exports, __filename);
const { ApprovalStore, ConfigurationChanges, BrowserTests } = mod.exports;
const origin = 'https://xvs-test.operations.dynamics.com';

/** @param {import('node:test').TestContext} t */
async function store(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xvs-approval-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return { root, approvals: new ApprovalStore(root) };
}

test('host approval is exact, expires, rejects changed plans and is consumed atomically once', async t => {
    const { root, approvals } = await store(t);
    const plan = await approvals.propose('configuration', origin, 'USMF', { value: 'synthetic' });
    await assert.rejects(approvals.consume(plan.id, 'configuration', origin), /Host approval/);
    await assert.rejects(approvals.approve(plan, 'yes'), /confirmation/);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    const results = await Promise.allSettled([
        approvals.consume(plan.id, 'configuration', origin),
        approvals.consume(plan.id, 'configuration', origin),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    await assert.rejects(approvals.consume('../other', 'configuration', origin), /exact plan ID/);
    const changed = await approvals.propose('browser', origin, 'USMF', { value: 1 });
    await approvals.approve(changed, `APPROVE ${changed.id}`);
    await fs.writeFile(path.join(root, `${changed.id}.plan.json`), JSON.stringify({ ...changed, payload: { value: 2 } }));
    await assert.rejects(approvals.consume(changed.id, 'browser', origin), /changed/);
    const expiredStore = new ApprovalStore(root, () => Date.now() + 31 * 60_000);
    await assert.rejects(expiredStore.read(plan.id), /expired/);
});

test('configuration writes require exact approval and ETag, then read-back; replay never patches', async t => {
    const { approvals } = await store(t);
    let enabled = false;
    /** @type {any[]} */
    const requests = [];
    const changes = new ConfigurationChanges(origin, approvals, async () => 'synthetic-token',
        async (/** @type {URL} */ url, /** @type {any} */ init) => {
            requests.push({ url: String(url), ...init });
            if (init.method === 'PATCH') {
                assert.equal(init.headers['If-Match'], 'W/"1"');
                enabled = true;
                return new Response(null, { status: 204 });
            }
            return Response.json({ dataAreaId: 'usmf', Code: "Xvs'Key", Enabled: enabled, '@odata.etag': enabled ? 'W/"2"' : 'W/"1"' });
        });
    const input = { entity: 'XvsSetup', company: 'USMF', keys: { Code: "Xvs'Key" }, changes: { Enabled: true } };
    const proposal = JSON.parse(await changes.propose(input, new AbortController().signal));
    assert.equal(requests.filter(r => r.method === 'PATCH').length, 0);
    await assert.rejects(changes.apply(proposal.planId, new AbortController().signal), /Host approval/);
    const plan = await approvals.read(proposal.planId);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    const result = JSON.parse(await changes.apply(plan.id, new AbortController().signal));
    assert.equal(result.verified, true);
    assert.equal(requests.filter(r => r.method === 'PATCH').length, 1);
    assert.ok(requests.every(r => r.url.startsWith(origin + '/data/XvsSetup(')));
    await assert.rejects(changes.apply(plan.id, new AbortController().signal), /record changed|already consumed/i);
    assert.equal(requests.filter(r => r.method === 'PATCH').length, 1);
});

test('configuration refuses missing ETags, company mismatch, changed snapshots and unverified outcomes', async t => {
    const { approvals } = await store(t);
    const input = { entity: 'XvsSetup', company: 'USMF', keys: { Code: 'Xvs' }, changes: { Enabled: true } };
    let company = 'DEMF', current = false, patch = 0;
    /** @type {string | undefined} */
    let etag;
    const changes = new ConfigurationChanges(origin, approvals, async () => 'token',
        async (/** @type {URL} */ _url, /** @type {any} */ init) => {
            if (init.method === 'PATCH') { patch++; return new Response(null, { status: 204 }); }
            return Response.json({ dataAreaId: company, Code: 'Xvs', Enabled: current, '@odata.etag': etag });
        });
    await assert.rejects(changes.propose(input, new AbortController().signal), /company/);
    company = 'USMF';
    await assert.rejects(changes.propose(input, new AbortController().signal), /ETag/);
    etag = 'W/"1"';
    const proposal = JSON.parse(await changes.propose(input, new AbortController().signal));
    const plan = await approvals.read(proposal.planId);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    etag = 'W/"2"';
    await assert.rejects(changes.apply(plan.id, new AbortController().signal), /changed after planning/);
    assert.equal(patch, 0);
    etag = 'W/"1"';
    await assert.rejects(changes.apply(plan.id, new AbortController().signal), /read-back differs/);
    assert.equal(patch, 1);
});

test('a configuration transport failure consumes approval and reports an unknown outcome without retry', async t => {
    const { approvals } = await store(t);
    let patches = 0;
    const changes = new ConfigurationChanges(origin, approvals, async () => 'token',
        async (/** @type {URL} */ _url, /** @type {any} */ init) => {
            if (init.method === 'PATCH') { patches++; throw new Error('sensitive-upstream-diagnostic'); }
            return Response.json({ dataAreaId: 'USMF', Code: 'Xvs', Enabled: false, '@odata.etag': 'W/"1"' });
        });
    const proposed = JSON.parse(await changes.propose({
        entity: 'XvsSetup', company: 'USMF', keys: { Code: 'Xvs' }, changes: { Enabled: true },
    }, new AbortController().signal));
    const plan = await approvals.read(proposed.planId);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    await assert.rejects(changes.apply(plan.id, new AbortController().signal), /outcome is unknown/);
    await assert.rejects(changes.apply(plan.id, new AbortController().signal), /already consumed/);
    assert.equal(patches, 1);
});

test('browser execution runs approved steps only, verifies company and assertions, and closes its isolated context', async t => {
    const { approvals } = await store(t);
    /** @type {string[]} */
    const actions = [];
    let url = origin, visibleCompany = 'USMF', closed = false, launched = 0, assertionFails = false;
    const locator = (/** @type {string} */ name) => ({
        filter() { return this; }, waitFor: async () => { if (assertionFails && name === 'Complete') throw new Error('sensitive-page-contents'); },
        innerText: async () => name === 'Company' ? visibleCompany : 'Complete',
        click: async () => { actions.push('click'); }, fill: async () => { actions.push('fill'); },
    });
    const page = { on: () => {}, goto: async (/** @type {string} */ next) => { url = next; },
        waitForURL: async () => {}, url: () => url, getByText: locator };
    const context = { setDefaultTimeout: () => {}, newPage: async () => page, on: () => {}, route: async () => {},
        close: async () => { closed = true; } };
    const runtime = { chromium: { launch: async () => { launched++; return { newContext: async () => context, close: async () => {} }; } } };
    const browser = new BrowserTests(approvals, () => runtime, {});
    const scenario = { title: 'Xvs review', company: 'USMF', menuItem: 'XvsMenu', companyIndicator: { by: 'text', name: 'Company' },
        steps: [{ action: 'click', target: { by: 'text', name: 'Review' } }, { action: 'assertVisible', target: { by: 'text', name: 'Complete' } }] };
    const proposal = JSON.parse(await browser.propose(origin, scenario));
    await assert.rejects(browser.run(proposal.planId, origin, new AbortController().signal, () => {}), /Host approval/);
    assert.equal(launched, 0);
    const plan = await approvals.read(proposal.planId);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    const result = JSON.parse(await browser.run(plan.id, origin, new AbortController().signal, () => {}));
    assert.equal(result.passed, true);
    assert.equal(result.assertions, 1);
    assert.deepEqual(actions, ['click']);
    assert.equal(closed, true);
    await assert.rejects(browser.run(plan.id, origin, new AbortController().signal, () => {}), /already consumed/);
    const second = JSON.parse(await browser.propose(origin, scenario));
    const secondPlan = await approvals.read(second.planId);
    await approvals.approve(secondPlan, `APPROVE ${secondPlan.id}`);
    visibleCompany = 'DEMF';
    actions.length = 0;
    await assert.rejects(browser.run(secondPlan.id, origin, new AbortController().signal, () => {}), /stopped at step 1/);
    assert.deepEqual(actions, []);
    visibleCompany = 'USMF';
    assertionFails = true;
    const third = JSON.parse(await browser.propose(origin, scenario));
    const thirdPlan = await approvals.read(third.planId);
    await approvals.approve(thirdPlan, `APPROVE ${thirdPlan.id}`);
    await assert.rejects(browser.run(thirdPlan.id, origin, new AbortController().signal, () => {}), (/** @type {Error} */ error) => {
        assert.match(error.message, /stopped at step 2/);
        assert.doesNotMatch(error.message, /sensitive-page-contents/);
        return true;
    });
});

test('browser values are reviewed locally and changed values or cancellation never launch a browser', async t => {
    const { approvals } = await store(t);
    const values = { FNO_TEST_EXPECTED: 'XvsSynthetic' };
    let launched = 0;
    const browser = new BrowserTests(approvals, () => ({ chromium: { launch: async () => { launched++; throw new Error('Must not launch'); } } }), values);
    const input = { title: 'Xvs assertion', company: 'USMF', menuItem: 'XvsMenu', companyIndicator: { by: 'text', name: 'Company' },
        steps: [{ action: 'assertText', target: { by: 'text', name: 'Result' }, valueEnv: 'FNO_TEST_EXPECTED' }] };
    const proposed = JSON.parse(await browser.propose(origin, input));
    assert.doesNotMatch(JSON.stringify(proposed), /XvsSynthetic/);
    const plan = await approvals.read(proposed.planId);
    assert.deepEqual(plan.payload.testValues, values);
    await approvals.approve(plan, `APPROVE ${plan.id}`);
    values.FNO_TEST_EXPECTED = 'Changed';
    await assert.rejects(browser.run(plan.id, origin, new AbortController().signal, () => {}), /changed after planning/);
    values.FNO_TEST_EXPECTED = 'XvsSynthetic';
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(browser.run(plan.id, origin, controller.signal, () => {}), /cancelled before launch/);
    await assert.rejects(browser.run(plan.id, origin, new AbortController().signal, () => {}), /already consumed/);
    assert.equal(launched, 0);
});

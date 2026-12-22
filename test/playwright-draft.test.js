'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'functional', 'playwrightDraft.ts')],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { playwrightDraft } = loaded.exports;

test('Playwright draft contains specified steps and assertions but is skipped by default', () => {
    const text = playwrightDraft({
        title: 'Review Xvs setup', steps: [
            { action: 'click', target: { by: 'role', role: 'button', name: 'New' } },
            { action: 'fill', target: { by: 'label', name: 'Name' }, valueEnv: 'FNO_TEST_NAME' },
            { action: 'assertText', target: { by: 'role', role: 'status', name: 'Result' }, valueEnv: 'FNO_TEST_EXPECTED' },
        ],
    });
    assert.match(text, /test\.skip\("Review Xvs setup"/);
    assert.match(text, /getByRole\("button", \{ name: "New", exact: true \}\)\.click/);
    assert.match(text, /getByLabel\("Name", \{ exact: true \}\)\.fill\(required\("FNO_TEST_NAME"\)\)/);
    assert.match(text, /toHaveText\(required\("FNO_TEST_EXPECTED"\)\)/);
    assert.match(text, /user must confirm and approve a non-production environment/);
    assert.match(text, /routing alone is not a security boundary/);
    assert.doesNotThrow(() => esbuild.transformSync(text, { loader: 'ts' }));
});

test('Playwright draft rejects unsupported or unasserted scenarios rather than skipping steps', () => {
    const title = 'Scenario';
    const button = { by: 'role', role: 'button', name: 'Save' };
    assert.throws(() => playwrightDraft({ title, steps: [{ action: 'click', target: button }] }), /assertion/);
    assert.throws(() => playwrightDraft({ title, steps: [{ action: 'delete', target: button }] }), /supported action/);
    assert.throws(() => playwrightDraft({ title, steps: [
        { action: 'fill', target: button, valueEnv: 'FNO_TEST_X', value: 'do-not-embed' },
        { action: 'assertVisible', target: button },
    ] }), /cannot be ignored/);
    assert.throws(() => playwrightDraft({ title, steps: [
        { action: 'assertText', target: button, valueEnv: 'X;malicious()' },
    ] }), /environment variable/);
});

test('Playwright draft safely quotes untrusted names and contains no captured values', () => {
    const name = '"); throw new Error("not code"); //';
    const text = playwrightDraft({
        title: name,
        steps: [{ action: 'assertVisible', target: { by: 'text', name } }],
    });
    assert.ok(text.includes(JSON.stringify(name)));
    assert.doesNotThrow(() => esbuild.transformSync(text, { loader: 'ts' }));
});

test('Playwright draft refuses output that would exceed the tool result limit', () => {
    const steps = Array.from({ length: 20 }, () => ({
        action: 'assertVisible',
        target: { by: 'text', name: '\0'.repeat(150) },
    }));
    assert.throws(() => playwrightDraft({ title: 'Large draft', steps }), /10,000 characters/);
});

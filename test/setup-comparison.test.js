'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'functional', 'setupComparison.ts')],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { compareSetup } = loaded.exports;

const input = () => ({
    entity: 'XvsParameters', keyFields: ['Code'], compareFields: ['Enabled', 'Limit'],
    baseline: { source: 'Test company A', rows: [
        { Code: 'one', Enabled: true, Limit: 10 },
        { Code: 'removed', Enabled: false, Limit: null },
    ] },
    candidate: { source: 'Test company B', rows: [
        { Code: 'one', Enabled: false, Limit: 10 },
        { Code: 'added', Enabled: true, Limit: null },
    ] },
});

test('setup comparison reports changed, added and removed records with supplied provenance', () => {
    const result = JSON.parse(compareSetup(input()));
    assert.deepEqual(result.summary, { added: 1, removed: 1, changed: 1, unchanged: 0 });
    assert.deepEqual(result.differences, [
        { kind: 'changed', key: { Code: 'one' }, fields: [{ field: 'Enabled', before: true, after: false }] },
        { kind: 'removed', key: { Code: 'removed' }, values: { Enabled: false, Limit: null } },
        { kind: 'added', key: { Code: 'added' }, values: { Enabled: true, Limit: null } },
    ]);
    assert.equal(result.baseline, 'Test company A');
    assert.match(result.evidence, /not verified/);
});

test('setup comparison supports singleton parameter records and distinguishes types', () => {
    const result = JSON.parse(compareSetup({
        entity: 'XvsParameters', keyFields: [], compareFields: ['Value'],
        baseline: { source: 'A', rows: [{ Value: '1' }] },
        candidate: { source: 'B', rows: [{ Value: 1 }] },
    }));
    assert.equal(result.summary.changed, 1);
    assert.deepEqual(result.differences[0].fields, [{ field: 'Value', before: '1', after: 1 }]);
});

test('setup comparison refuses ambiguous snapshots rather than implying equality', () => {
    const duplicate = input();
    duplicate.baseline.rows.push({ Code: 'one', Enabled: false, Limit: 1 });
    assert.throws(() => compareSetup(duplicate), /duplicate keys/);
    const missing = { ...input(), candidate: { source: 'B', rows: [{ Code: 'one', Enabled: false }] } };
    assert.throws(() => compareSetup(missing), /supply a scalar value for Limit/);
    const overlap = input();
    overlap.compareFields.push('Code');
    assert.throws(() => compareSetup(overlap), /must be distinct/);
    assert.throws(() => compareSetup({ ...input(), keyFields: [] }), /needs key fields/);
});

test('setup comparison bounds output and reports omitted differences', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ Code: String(i), Text: 'a'.repeat(200) }));
    const resultText = compareSetup({
        entity: 'XvsSetup', keyFields: ['Code'], compareFields: ['Text'],
        baseline: { source: 'A', rows },
        candidate: { source: 'B', rows: [] },
    });
    const result = JSON.parse(resultText);
    assert.ok(resultText.length <= 10_000);
    assert.equal(result.summary.removed, 100);
    assert.equal(result.differences.length + result.omitted, 100);
    assert.ok(result.omitted > 0);
});

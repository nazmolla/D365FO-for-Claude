'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'functional', 'migrationValidation.ts')],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { validateMigration } = loaded.exports;

const rules = () => ({
    entity: 'XvsEntity', ruleSource: 'Test mapping', keyFields: ['Code'],
    fields: [
        { name: 'Code', type: 'string', required: true, maxLength: 4 },
        { name: 'Amount', type: 'number', required: true },
        { name: 'Enabled', type: 'boolean', required: false },
    ],
});

test('migration validation reports supplied-rule issues without exposing row values', () => {
    const result = JSON.parse(validateMigration({ ...rules(), rows: [
        { Code: 'A', Amount: 1, Unchecked: 'secret-row-value' },
        { Code: 'A', Amount: 'not-a-number', Enabled: true },
        { Code: '', Amount: 5 },
        { Code: 'LONGER', Amount: 0 },
    ] }));
    assert.equal(result.rowsPassingRules, 0);
    assert.deepEqual(result.unvalidatedFields, ['Unchecked']);
    assert.ok(result.issues.some(/** @param {any} i */ i => i.row === 1 && i.code === 'duplicateKey'));
    assert.ok(result.issues.some(/** @param {any} i */ i => i.row === 2 && i.code === 'type'));
    assert.ok(result.issues.some(/** @param {any} i */ i => i.row === 3 && i.code === 'required'));
    assert.ok(result.issues.some(/** @param {any} i */ i => i.row === 4 && i.code === 'maxLength'));
    assert.doesNotMatch(JSON.stringify(result), /secret-row-value|not-a-number/);
    assert.match(result.evidence, /not verified/);
});

test('migration validation handles false and zero and flags invalid allowed values', () => {
    const config = rules();
    const fields = [...config.fields, { name: 'Status', type: 'string', required: true, allowedValues: ['Open', 'Closed'] }];
    const result = JSON.parse(validateMigration({ ...config, fields, rows: [
        { Code: 'A', Amount: 0, Enabled: false, Status: 'Open' },
        { Code: 'B', Amount: 0, Status: 'Other' },
    ] }));
    assert.equal(result.rowsPassingRules, 1);
    assert.deepEqual(result.issues.map(/** @param {any} i */ i => i.code), ['allowedValues']);
});

test('migration validation rejects ambiguous rules and bounds results', () => {
    const bad = rules();
    bad.keyFields = ['NotInRules'];
    assert.throws(() => validateMigration({ ...bad, rows: [] }), /Key fields/);
    const rows = Array.from({ length: 500 }, () => ({ Code: '', Amount: null }));
    const text = validateMigration({ ...rules(), rows });
    const result = JSON.parse(text);
    assert.ok(text.length <= 10_000);
    assert.equal(result.issueCount, 1000);
    assert.equal(result.issues.length + result.omittedIssues, 1000);
    assert.equal(result.rowsPassingRules, 0);
});

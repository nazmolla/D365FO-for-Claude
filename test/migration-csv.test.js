'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

const built = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src', 'functional', 'migrationCsv.ts')],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const loaded = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
const { validateMigrationCsv } = loaded.exports;

const config = () => ({
    entity: 'XvsEntity', ruleSource: 'Test mapping', delimiter: ',', keyFields: ['Code'],
    fields: [
        { name: 'Code', type: 'string', required: true, maxLength: 10 },
        { name: 'Amount', type: 'number', required: true },
        { name: 'Enabled', type: 'boolean', required: true },
    ],
    columnMap: [
        { source: 'Business code', field: 'Code' },
        { source: 'Amount', field: 'Amount' },
        { source: 'Enabled', field: 'Enabled' },
    ],
});

test('CSV validation uses explicit mappings and supports quotes, newlines and typed values without exposing rows', () => {
    const csv = '\uFEFFBusiness code,Amount,Enabled,Unused\r\n'
        + '"A,1",2.50,TRUE,"confidential""text"\r\n'
        + '"A,1",3,false,"two\nlines"\r\n'
        + 'B,not-a-number,TRUE,=2+2\r\n';
    const resultText = validateMigrationCsv({ ...config(), csv });
    const result = JSON.parse(resultText);
    assert.equal(result.rows, 3);
    assert.equal(result.rowsPassingRules, 0);
    assert.deepEqual(result.unmappedColumns, ['Unused']);
    assert.deepEqual(result.issues.map(/** @param {any} i */ i => i.code), ['duplicateKey', 'duplicateKey', 'type']);
    assert.doesNotMatch(resultText, /confidential|not-a-number|=2\+2|A,1/);
});

test('CSV validation refuses ambiguous mappings, malformed quoting and incomplete records', () => {
    assert.throws(() => validateMigrationCsv({ ...config(), csv: 'Business code,Amount,Enabled\nA,"1,true' }), /unterminated/);
    assert.throws(() => validateMigrationCsv({ ...config(), csv: 'Business code,Amount,Enabled\nA,"1"x,true' }), /malformed/);
    assert.throws(() => validateMigrationCsv({ ...config(), csv: 'Business code,Amount,Enabled\nA,1' }), /expected 3/);
    assert.throws(() => validateMigrationCsv({ ...config(), csv: 'Business code,Amount,Amount\nA,1,1' }), /unique/);
    assert.throws(() => validateMigrationCsv({ ...config(), csv: 'Business code,Amount,Other\nA,1,x' }), /existing CSV column/);
});

test('CSV validation supports explicit delimiters and refuses ambiguous or lossy numeric conversion', () => {
    const input = {
        ...config(), delimiter: ';',
        csv: 'Business code;Amount;Enabled\nA;9007199254740993;true\nB;1,5;false\nC;12.5;TRUE',
    };
    const result = JSON.parse(validateMigrationCsv(input));
    assert.equal(result.rowsPassingRules, 1);
    assert.deepEqual(result.issues.map(/** @param {any} i */ i => i.code), ['type', 'type']);
});

test('CSV validation enforces row and field size limits', () => {
    const header = 'Business code,Amount,Enabled\n';
    assert.throws(() => validateMigrationCsv({ ...config(), csv: header + 'A,1,true\n'.repeat(501) }), /500 data records/);
    assert.throws(() => validateMigrationCsv({ ...config(), csv: header + `${'x'.repeat(2001)},1,true` }), /2000 characters/);
});

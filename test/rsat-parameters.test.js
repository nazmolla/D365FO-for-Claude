'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const { makeZip } = require('./zip-fixture');
const built = esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, '../src/functional/rsatParameters.ts')],
    bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
});
/** @type {any} */
const mod = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, mod, mod.exports);
const { inspectRSATParameterWorkbook: inspect } = mod.exports;
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const types = { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' };
const workbook = (/** @type {string[]} */ names) => ({
    name: 'xl/workbook.xml', data: `<workbook xmlns="${ns}"><sheets>${names.map(name => `<sheet name="${name}"/>`).join('')}</sheets></workbook>`,
});

test('inspects RSAT sections without returning unknown names, values, formulas or instructions', () => {
    const zip = makeZip([types, workbook(['General', 'TestCaseSteps', 'MessageValidation', 'SensitiveOther']),
        { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><c><v>secret-value</v><f>DO_NOT_EXECUTE()</f></c></worksheet>' }]);
    const text = inspect(zip);
    const result = JSON.parse(text);
    assert.deepEqual(result.worksheets, ['General', 'MessageValidation', 'TestCaseSteps']);
    assert.equal(result.unrecognizedWorksheetCount, 1);
    assert.equal(result.cellValuesOmitted, true);
    assert.doesNotMatch(text, /secret-value|DO_NOT_EXECUTE|SensitiveOther/);
    assert.match(result.notice, /No RSAT test was run/);
});

test('refuses invalid, duplicate, linked, macro-enabled, malformed and oversized workbooks', () => {
    const base = [types, workbook(['General', 'TestCaseSteps'])];
    assert.throws(() => inspect(Buffer.from('not a workbook')), /workbook/);
    assert.throws(() => inspect(makeZip([...base, base[1]])), /Duplicate/);
    assert.throws(() => inspect(makeZip([...base, { name: 'xl/externalLinks/externalLink2.xml' } ])), /external/);
    assert.throws(() => inspect(makeZip([...base, { name: 'xl/vbaProject.bin' }])), /macros/);
    assert.throws(() => inspect(makeZip([types, workbook(['General'])])), /TestCaseSteps/);
    assert.throws(() => inspect(makeZip([types, { name: 'xl/workbook.xml', data: '<workbook>' }])), /namespace/);
    assert.throws(() => inspect(makeZip([types, { name: 'xl/workbook.xml', data: `<!DOCTYPE workbook><workbook xmlns="${ns}"/>` }])), /DTD/);
    assert.throws(() => inspect(makeZip([...base, { name: 'xl/worksheets/sheet1.xml', data: 'x'.repeat(16 * 1024 * 1024) }])), /size limits/);
});

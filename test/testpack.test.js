'use strict';
// Test packs: recording conversion, design validation, safe code generation, pack folder and the runtime's logic.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

/** @type {any} */
let lib;
before(async () => {
    const built = await esbuild.build({
        stdin: { contents: "export * from './src/testpack/recording'; export * from './src/testpack/design'; export * from './src/testpack/pack'; export * from './src/testpack/codegen'; export { readZip } from './src/launcher/zip'; export { writeZip } from './src/testpack/xlsx';", resolveDir: path.resolve(__dirname, '..'), loader: 'ts' },
        bundle: true, platform: 'node', target: 'node20', format: 'cjs', write: false,
        plugins: [{ name: 'text', setup(b) {
            b.onResolve({ filter: /\?text$/ }, a => ({ path: path.resolve(a.resolveDir, a.path.replace(/\?text$/, '')), namespace: 'text' }));
            b.onLoad({ filter: /.*/, namespace: 'text' }, a => ({ contents: fs.readFileSync(a.path, 'utf8'), loader: 'text' }));
        } }],
    });
    const loaded = { exports: {} };
    new Function('require', 'module', 'exports', built.outputFiles[0].text)(require, loaded, loaded.exports);
    lib = loaded.exports;
});
// Computed path: the runtime ships as plain JS for the pack, outside the TypeScript check.
/** @type {any} */
const core = require(path.join(__dirname, '..', 'testpack-runtime', 'core.js'));

const ns = 'http://schemas.datacontract.org/2004/07/Microsoft.Dynamics.Client.ServerForm.TaskRecording';
const arrays = 'http://schemas.microsoft.com/2003/10/Serialization/Arrays';
const node = (/** @type {string} */ type, /** @type {string} */ fields) => `<Node i:type="${type}">${fields}</Node>`;
const recording = (/** @type {string} */ children) => `<Recording xmlns="${ns}" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:a="${arrays}">`
    + '<FormContexts><a:KeyValueOfstringFormContextx1><a:Key>F1</a:Key><a:Value><FormName>XvsOrder</FormName></a:Value></a:KeyValueOfstringFormContextx1>'
    + '<a:KeyValueOfstringFormContextx1><a:Key>F2</a:Key><a:Value><FormName>XvsLookup</FormName></a:Value></a:KeyValueOfstringFormContextx1></FormContexts>'
    + `<Name>Xvs order</Name><RootScope><Children>${children}</Children></RootScope></Recording>`;

test('converts a recording: inputs as parameters, grid rows as key lookups, lookups by their canonical value, copy/paste and validate', () => {
    const xml = recording([
        node('MenuItemUserAction', '<MenuItemName>XvsOrderList</MenuItemName><MenuItemType>Display</MenuItemType>'),
        node('CommandUserAction', '<FormId>F1</FormId><ControlName>Grid</ControlName><CommandName>ChangeSelectedIndexInCache</CommandName><Arguments><CommandArgument><Value>15</Value></CommandArgument></Arguments><Description>Select a record.</Description>'),
        node('CommandUserAction', '<FormId>F1</FormId><ControlName>Customer</ControlName><CommandName>RequestPopup</CommandName><Description>Enter the customer.</Description>'
            + `<Annotations><Annotation i:type="CanonicalActionAnnotation"><CanonicalUserAction i:type="PropertyUserAction"><Description></Description><FormId>F1</FormId><ControlName>Customer</ControlName><ControlLabel>Customer account</ControlLabel><ControlType>Input</ControlType><PropertyName>Value</PropertyName><UserActionType>Input</UserActionType><Value>XVS-001</Value></CanonicalUserAction></Annotation></Annotations>`),
        node('CommandUserAction', '<FormId>F2</FormId><ControlName>Grid</ControlName><CommandName>NavigationAction</CommandName>'),
        node('PropertyUserAction', '<FormId>F1</FormId><ControlName>OrderId</ControlName><ControlLabel>Order</ControlLabel><PropertyName>Value</PropertyName><UserActionType>Output</UserActionType><GlobalId>g-1</GlobalId><Value>SO-1</Value>'),
        node('PropertyUserAction', '<FormId>F1</FormId><ControlName>Reference</ControlName><ControlLabel>Reference</ControlLabel><PropertyName>Value</PropertyName><UserActionType>Input</UserActionType><IsReference>true</IsReference><Value>g-1</Value>'),
        node('ValidationUserAction', `<Children>${node('PropertyUserAction', '<FormId>F1</FormId><ControlName>Status</ControlName><ControlLabel>Status</ControlLabel><PropertyName>Value</PropertyName><UserActionType>Validation</UserActionType><Value>Open order</Value>')}</Children>`),
        node('CommandUserAction', '<FormId>F1</FormId><ControlName>Mystery</ControlName><CommandName>DoSomethingNew</CommandName>'),
    ].join(''));
    const { scenario, review, counts } = lib.convertRecording(xml, 'xml');
    assert.equal(scenario.id, 'XvsOrder');
    assert.deepEqual(scenario.steps.map((/** @type {any} */ s) => s.kind),
        ['fo.open', 'fo.findRecord', 'fo.fill', 'fo.capture', 'fo.fill', 'fo.expectField', 'note']);
    assert.equal(counts.lookupSkipped, 1);
    assert.deepEqual(scenario.steps[2], { kind: 'fo.fill', title: 'Enter the customer.', control: 'Customer', label: 'Customer account', form: 'XvsOrder', value: '{{CustomerAccount}}' });
    assert.equal(scenario.parameters.find((/** @type {any} */ p) => p.name === 'CustomerAccount').default, 'XVS-001');
    assert.equal(scenario.steps[1].field, '');
    assert.match(review.join(' '), /grid row 15/);
    assert.deepEqual(scenario.outputs.map((/** @type {any} */ o) => o.name), ['Order']);
    assert.equal(scenario.steps[4].value, '{{Order}}');
    assert.equal(scenario.steps[5].value, '{{StatusExpected}}');
    assert.match(review.join(' '), /DoSomethingNew/);
    assert.throws(() => lib.convertRecording('<!DOCTYPE x [<!ENTITY e "e">]><Recording/>'), /DTD|recording/i);
    assert.throws(() => lib.convertRecording(`<Other xmlns="${ns}"/>`), /Task Recorder recording/);
});

test('reads .axtr packages (the same Recording.xml inside a zip)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axtr-'));
    try {
        const xml = recording(node('MenuItemUserAction', '<MenuItemName>XvsOrderList</MenuItemName>'));
        const file = path.join(dir, 'r.axtr');
        fs.writeFileSync(file, lib.writeZip([{ name: 'Recording.xml', data: Buffer.from(xml) }, { name: 'recording_resource.xml', data: Buffer.from('<xsd/>') }]));
        const read = await lib.readRecordingFile(file);
        assert.equal(read.format, 'axtr');
        assert.equal(read.xml, xml);
        await assert.rejects(lib.readRecordingFile('relative.xml'), /absolute local path/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const baseDesign = () => /** @type {any} */ ({
    name: 'Order to cash',
    scenarios: [
        { id: 'CreateOrder', title: 'Create order', parameters: [{ name: 'Customer', default: 'XVS-001' }], outputs: [{ name: 'Order' }],
            steps: [{ kind: 'fo.open', menuItem: 'SalesTableListPage' }, { kind: 'fo.fill', label: 'Customer account', value: '{{Customer}}' },
                { kind: 'fo.capture', control: 'SalesId', output: 'Order' }] },
        { id: 'Invoice', title: 'Invoice order', parameters: [{ name: 'Order' }], outputs: [],
            steps: [{ kind: 'fo.findRecord', field: 'Sales order', value: '{{Order}}' }, { kind: 'ce.open', entity: 'salesorder', id: '' }] },
    ],
    runs: [{ id: 'A1', scenario: 'CreateOrder', chain: 'A', order: 1 }, { id: 'A2', scenario: 'Invoice', chain: 'A', order: 2, values: { Order: '{{A1.Order}}' } }],
});

test('validates designs: chains from {{Run.Output}}, and refuses unknown kinds, references and cycles', () => {
    const design = lib.validateDesign(baseDesign());
    assert.deepEqual(design.runs.map((/** @type {any} */ r) => [r.id, r.dependsOn]), [['A1', []], ['A2', ['A1']]]);
    const bad = (/** @type {(d: any) => void} */ change, /** @type {RegExp} */ message) => { const d = baseDesign(); change(d); assert.throws(() => lib.validateDesign(d), message); };
    bad(d => { d.scenarios[0].steps.push({ kind: 'fo.evaluate', value: 'x' }); }, /unknown step kind/);
    bad(d => { d.scenarios[0].steps[1].value = '{{Nope}}'; }, /not a parameter or output/);
    bad(d => { d.scenarios[1].steps[0].value = '{{A1.Order}}'; }, /chained through run values/);
    bad(d => { d.runs[1].values.Order = '{{A1.Missing}}'; }, /has no output Missing/);
    bad(d => { d.runs[0].dependsOn = ['A2']; }, /cycle/);
    bad(d => { d.scenarios[0].steps[0].menuItem = 'x"; process.exit()'; }, /menu item name/);
    bad(d => { d.systems = { fo: { url: 'https://evil.example.com' } }; }, /operations\.dynamics\.com/);
});

test('generated scenarios keep every text inert and call the helpers in order', async () => {
    const d = baseDesign();
    d.scenarios[0].title = 'Evil\nprocess.exit(3) //';
    d.scenarios[0].steps[1].title = 'x"); process.exit(4); ("';
    d.scenarios[0].parameters[0].default = '`${process.exit(5)}`';
    const design = lib.validateDesign(d);
    const code = lib.scenarioModule(design.scenarios[0], 'test');
    const mod = { exports: /** @type {any} */ ({}) };
    new Function('module', 'exports', code)(mod, mod.exports);
    /** @type {string[]} */
    const calls = [];
    const fo = new Proxy({}, { get: (_, name) => async (/** @type {any[]} */ ...args) => { calls.push(`${String(name)} ${JSON.stringify(args)}`); return 'SO-9'; } });
    const out = /** @type {any} */ ({});
    const params = { Customer: '`${process.exit(5)}`' };
    await mod.exports.run({ fo, ce: fo, out, v: (/** @type {string} */ t) => core.resolve(t, { params, out, runs: {}, builtins: {} }),
        step: async (/** @type {string} */ _t, /** @type {() => Promise<void>} */ fn) => fn(), expect: () => {}, manual: async () => {}, wait: async () => {} });
    assert.deepEqual(calls, ['open ["SalesTableListPage"]', 'fill [{"label":"Customer account"},"`${process.exit(5)}`"]', 'read [{"control":"SalesId"}]']);
    assert.equal(out.Order, 'SO-9');
});

test('writes a pack folder, refuses foreign folders and keeps the workbook when regenerating', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-'));
    try {
        const folder = path.join(dir, 'Order to cash');
        const first = await lib.writeTestPack(folder, baseDesign());
        for (const f of ['Run tests.cmd', 'Test data.xlsx', 'runtime/runner.js', 'runtime/fo.js', 'scenarios/CreateOrder.js', 'scenarios/index.json']) {
            assert.ok(fs.existsSync(path.join(folder, f)), f);
        }
        assert.match(fs.readFileSync(path.join(folder, 'Run tests.cmd'), 'utf8'), /\r\nnode runtime\\runner\.js %\*\r\n/);
        const names = lib.readZip(fs.readFileSync(path.join(folder, 'Test data.xlsx'))).map((/** @type {any} */ e) => e.name);
        assert.ok(names.includes('xl/workbook.xml') && names.includes('xl/worksheets/sheet4.xml'));
        assert.match(first.text, /Chains: A2 <- A1/);
        fs.writeFileSync(path.join(folder, 'Test data.xlsx'), 'edited by the tester');
        const again = await lib.writeTestPack(folder, baseDesign());
        assert.equal(again.keptWorkbook, true);
        assert.equal(fs.readFileSync(path.join(folder, 'Test data.xlsx'), 'utf8'), 'edited by the tester');
        const foreign = path.join(dir, 'other');
        fs.mkdirSync(foreign);
        fs.writeFileSync(path.join(foreign, 'notes.txt'), 'x');
        await assert.rejects(lib.writeTestPack(foreign, baseDesign()), /not empty/);
        assert.match(await lib.readTestPack(folder), /"name": "Order to cash"/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('runtime: templates, comparisons and chain planning', () => {
    const scope = { params: { Customer: 'C-{{company}}' }, out: { Order: 'SO-1' }, runs: { A1: { Order: 'SO-0' } }, builtins: { company: 'USMF' } };
    assert.equal(core.resolve('{{Customer}}/{{Order}}/{{a1.Order}}', scope), 'C-USMF/SO-1/SO-0');
    assert.throws(() => core.resolve('{{B1.Order}}', scope), /run B1 did not produce Order/);
    assert.throws(() => core.resolve('{{Nope}}', scope), /not a parameter/);
    assert.equal(core.compare('1,234.50', '=', '1234.5').ok, true);
    assert.equal(core.compare(' Open Order ', '=', 'open order').ok, true);
    assert.equal(core.compare('10', '>', '9').ok, true);
    assert.equal(core.compare('', 'notEmpty', '').ok, false);
    const runs = [
        { id: 'A2', chain: 'A', order: 2, enabled: true, dependsOn: [], values: { Order: '{{A1.Order}}' } },
        { id: 'A1', chain: 'A', order: 1, enabled: true, dependsOn: [], values: {} },
        { id: 'B1', chain: 'B', order: 1, enabled: false, dependsOn: [], values: {} },
    ];
    assert.deepEqual(core.plan(runs).map((/** @type {any} */ r) => r.id), ['A1', 'A2']);
    assert.deepEqual(core.plan(runs, ['A2']).map((/** @type {any} */ r) => r.id), ['A1', 'A2']);
    assert.deepEqual(core.plan(runs, ['A2'], { A1: { Order: 'SO-0' } }).map((/** @type {any} */ r) => r.id), ['A2']);
    assert.deepEqual(core.plan(runs, ['b']).map((/** @type {any} */ r) => r.id), ['B1']);
    assert.throws(() => core.plan(runs, ['Z9']), /Unknown run Z9/);
});

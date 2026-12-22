'use strict';
// Unit tests of the studio tools and the launcher's proxy, against the committed bundle, with a fake F&O Studio server.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const fs = require('fs');
const path = require('path');

const launcher = require('../plugins/fno-studio/launcher/launcher.js');
const { studio } = launcher;

/**
 * A studio context over a scripted bridge: handlers[action](body) returns the result; calls are recorded.
 * @param {Record<string, (body: any) => any>} [handlers] @param {object} [extra] @returns {any}
 */
function fakeContext(handlers = {}, extra = {}) {
    /** @type {any[]} */
    const calls = [];
    const ctx = {
        readOnly: false,
        configFile: 'C:\\x\\XvsDemo___10.0.json',
        finOpsUrl: 'https://xvsdemo.operations.dynamics.com',
        git: async () => '',
        log: () => {},
        calls,
        async bridge(/** @type {string} */ action, /** @type {any} */ body = {}) {
            calls.push({ action, body });
            const handler = handlers[action];
            return handler ? handler(body) : { success: false, message: `no fake for ${action}` };
        },
        async lang(/** @type {string} */ action, /** @type {any} */ body = {}) {
            calls.push({ lang: action, body });
            return handlers[`lang:${action}`] ? handlers[`lang:${action}`](body) : { success: false, message: 'no fake' };
        },
        async tool(/** @type {string} */ name, /** @type {any} */ args = {}) {
            calls.push({ tool: name, args });
            return handlers[`tool:${name}`] ? handlers[`tool:${name}`](args) : { text: '', isError: true };
        },
        ...extra,
    };
    return ctx;
}

/** @param {string} name @returns {any} */
const tool = name => {
    const found = studio.studioTools().find((/** @type {any} */ t) => t.name === name);
    assert.ok(found, `tool ${name}`);
    return found;
};

test('every studio tool has a name, description and object schema, and names are unique', () => {
    const tools = studio.studioTools();
    assert.equal(new Set(tools.map((/** @type {any} */ t) => t.name)).size, tools.length);
    for (const t of /** @type {any[]} */ (tools)) {
        assert.match(t.name, /^xpp_[a-z_]+$/);
        assert.ok(t.description.length > 40, t.name);
        assert.equal(t.inputSchema.type, 'object', t.name);
    }
});

test('proxy: adds studio tools to tools/list, hides change tools read-only, answers studio calls itself', async () => {
    for (const readOnly of [true, false]) {
        const toClient = new PassThrough();
        const toServer = new PassThrough();
        /** @type {any[]} */
        const sentToServer = [];
        /** @type {any[]} */
        const sentToClient = [];
        launcher.readLines(toServer, (/** @type {string} */ l) => sentToServer.push(JSON.parse(l)));
        launcher.readLines(toClient, (/** @type {string} */ l) => sentToClient.push(JSON.parse(l)));
        const proxy = new launcher.StudioProxy(toClient, toServer, { readOnly, services: { configFile: 'c', git: async () => '' }, log: () => {} });
        proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
        await new Promise(r => setImmediate(r));
        assert.equal(sentToServer[0].method, 'tools/list');
        proxy.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'xpp_read_object' }] } }));
        await new Promise(r => setImmediate(r));
        const names = sentToClient[0].result.tools.map((/** @type {any} */ t) => t.name);
        assert.ok(names.includes('xpp_read_object'));
        assert.ok(names.includes('xpp_element_tree'));
        assert.ok(names.includes('xpp_semantic_model_files'));
        assert.equal(names.includes('xpp_scaffold'), !readOnly);

        // A studio tool: its bridge request goes to the server with an internal id; the answer never reaches the client.
        proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'xpp_model_dependencies', arguments: { modelName: 'testcust' } } }));
        await new Promise(r => setImmediate(r));
        const internal = sentToServer[1];
        assert.equal(internal.method, 'xpp/bridge');
        assert.match(internal.id, /^fno-studio:/);
        proxy.fromServer(JSON.stringify({ jsonrpc: '2.0', id: internal.id, result: JSON.stringify({ success: false, message: 'Model not found.' }) }));
        await new Promise(r => setImmediate(r));
        const answer = sentToClient[1];
        assert.equal(answer.id, 'c2');
        assert.equal(answer.result.isError, true);
        assert.match(answer.result.content[0].text, /Model not found/);
        assert.equal(sentToClient.length, 2);

        // A change tool in read-only mode is refused without touching the server.
        const before = sentToServer.length;
        proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'xpp_scaffold', arguments: { kind: 'feature' } } }));
        await new Promise(r => setImmediate(r));
        if (readOnly) {
            assert.equal(sentToServer.length, before);
            assert.match(sentToClient[2].result.content[0].text, /read-only/);
        }
        // Server tools pass through unchanged.
        proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'xpp_read_object', arguments: {} } }));
        await new Promise(r => setImmediate(r));
        assert.equal(sentToServer[sentToServer.length - 1].id, 4);
        proxy.close();
    }
});

/** @param {Record<string, string>} [files] @returns {any} */
function semanticResult(files = { 'database.tmdl': 'database XvsDemo\n', 'tables/Demo Groups.tmdl': 'table Groups\n' }) {
    return {
        success: true, modelName: 'XvsDemo', language: 'en-US', mode: 'import', tableCount: 1,
        fileCount: Object.keys(files).length, files,
        relationships: [{ fromTable: 'Demo Groups', toTable: 'Company', isActive: false }],
        skippedRelationships: ['XvsDemoGroup.Other: field is not a column.'],
        summary: 'Source: XvsDemoGroup metadata. Omitted 3 columns; composite relationship inactive.',
        warnings: ['Review company filtering; not equivalent to F&O security.'],
    };
}

test('semantic handoff: read-only list and exact >35K file reassembly, with provenance and no other actions', async () => {
    const text = 'table Groups\r\n' + 'Name "quoted" \\ \u0000 😀 字\n'.repeat(7000);
    const generated = semanticResult({ 'database.tmdl': '', 'tables/Demo Groups.tmdl': text });
    const ctx = fakeContext({ generate_semantic_model: () => generated }, { readOnly: true });
    const handoff = tool('xpp_semantic_model_files');
    assert.ok(!handoff.changes);
    const args = { tables: ['XvsDemoGroup'], mode: 'import' };
    const list = JSON.parse(await handoff.handler({ ...args, maxCount: 1 }, ctx));
    assert.equal(list.total, 2);
    assert.equal(list.nextOffset, 1);
    assert.deepEqual(list.files, [{ fileName: 'database.tmdl', length: 0 }]);
    assert.equal(list.source.configuration, ctx.configFile);
    assert.equal(list.source.action, 'generate_semantic_model');
    assert.deepEqual(list.source.parameters.tables, args.tables);
    assert.match(list.safety, /not equivalent RLS/);
    const next = JSON.parse(await handoff.handler({ ...args, offset: list.nextOffset, revision: list.revision }, ctx));
    assert.deepEqual(next.files, [{ fileName: 'tables/Demo Groups.tmdl', length: text.length }]);
    assert.equal(next.nextOffset, null);
    let offset = 0, assembled = '', pages = 0;
    do {
        const raw = await handoff.handler({ ...args, view: 'file', fileName: 'tables/Demo Groups.tmdl',
            offset, maxCount: 16000, revision: list.revision }, ctx);
        assert.ok(typeof raw === 'string');
        assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: raw }], isError: false })) <= studio.MaxOutputChars);
        const chunk = JSON.parse(raw);
        assert.equal(chunk.offset, offset);
        assert.equal(chunk.total, text.length);
        assert.equal(chunk.unit, 'UTF-16 code units');
        assert.ok(chunk.text.length > 0);
        assembled += chunk.text;
        if (chunk.nextOffset === null) break;
        assert.equal(chunk.nextOffset, offset + chunk.text.length);
        offset = chunk.nextOffset;
        assert.ok(++pages < 1000);
    } while (true);
    assert.equal(assembled, text);
    assert.ok(pages > 2);
    const empty = JSON.parse(await handoff.handler({ ...args, view: 'file', fileName: 'database.tmdl' }, ctx));
    assert.equal(empty.text, '');
    assert.equal(empty.nextOffset, null);
    const eof = JSON.parse(await handoff.handler({ ...args, view: 'file', fileName: 'tables/Demo Groups.tmdl',
        offset: text.length, revision: list.revision }, ctx));
    assert.equal(eof.text, '');
    assert.equal(eof.nextOffset, null);
    assert.ok(ctx.calls.every((/** @type {any} */ c) => c.action === 'generate_semantic_model'));
    assert.deepEqual(ctx.calls[0].body, { tables: ['XvsDemoGroup'], entities: [], measurements: [],
        modelName: 'FnOSemanticModel', language: 'en-US', mode: 'import', includeEnumTables: true });
});

test('semantic handoff: complete resumable metadata retains omissions, relationships, warnings and unknown fields', async () => {
    const generated = semanticResult();
    generated.summary += '\nOmitted columns.\n'.repeat(5000);
    generated.sourceProvenance = { tables: ['XvsDemoGroup'], measurement: 'XvsDemoMeasurement' };
    const ctx = fakeContext({ generate_semantic_model: () => generated });
    const handoff = tool('xpp_semantic_model_files');
    const args = { entities: ['XvsDemoEntity'], measurements: ['XvsDemoMeasurement'], mode: 'directLake', includeEnumTables: false };
    let offset = 0, assembled = '', revision;
    do {
        const raw = await handoff.handler({ ...args, view: 'metadata', offset, revision, maxCount: 16000 }, ctx);
        assert.ok(typeof raw === 'string' && raw.length <= studio.MaxOutputChars);
        const page = JSON.parse(raw);
        assembled += page.text;
        revision = page.revision;
        if (page.nextOffset === null) break;
        assert.equal(page.nextOffset, offset + page.text.length);
        offset = page.nextOffset;
    } while (true);
    const { files, success, ...expected } = generated;
    assert.deepEqual(JSON.parse(assembled), expected);
    assert.equal(ctx.calls[0].body.includeEnumTables, false);
    assert.equal(ctx.calls[0].body.mode, 'directLake');
});

test('semantic handoff: rejects traversal, extra actions/paths and invalid parameters before bridge calls', async () => {
    const handoff = tool('xpp_semantic_model_files');
    const ctx = fakeContext();
    for (const bad of [
        {}, { tables: 'XvsDemoGroup' }, { tables: [null] }, { tables: [''] }, { tables: ['../x'] },
        { tables: Array(31).fill('XvsDemoGroup') }, { entities: Array(30).fill('XvsE'), measurements: ['XvsM'] },
        ...[-1, 0, 1.5, '5', NaN, Infinity, 16001, null].map(maxCount => ({ tables: ['XvsDemoGroup'], maxCount })),
        ...[-1, 0.1, '1', Infinity, Number.MAX_SAFE_INTEGER + 1, null].map(offset => ({ tables: ['XvsDemoGroup'], offset })),
        { tables: ['XvsDemoGroup'], offset: 1 }, { tables: ['XvsDemoGroup'], maxCount: 101 },
        { tables: ['XvsDemoGroup'], revision: 'bad' }, { tables: ['XvsDemoGroup'], view: 'write' },
        { tables: ['XvsDemoGroup'], mode: 'directQuery' }, { tables: ['XvsDemoGroup'], includeEnumTables: 'false' },
        { tables: ['XvsDemoGroup'], modelName: 3 }, { tables: ['XvsDemoGroup'], language: '../en-US' },
        { tables: ['XvsDemoGroup'], action: 'delete_object' }, { tables: ['XvsDemoGroup'], outputPath: 'C:\\x' },
        { tables: ['XvsDemoGroup'], fileName: 'database.tmdl' },
        ...['../database.tmdl', 'tables/../database.tmdl', '/database.tmdl', 'C:\\x', 'tables\\x', 'a//x', 'a/./x', 'a:\nx', 'x\u0000'].map(fileName =>
            ({ tables: ['XvsDemoGroup'], view: 'file', fileName })),
    ]) await assert.rejects(handoff.handler(bad, ctx));
    assert.equal(ctx.calls.length, 0);
});

test('semantic handoff: exact own file names only, bounded offsets, revision mismatch and malformed/failed bridge results', async () => {
    const handoff = tool('xpp_semantic_model_files');
    const generated = semanticResult();
    const ctx = fakeContext({ generate_semantic_model: () => generated });
    const args = { tables: ['XvsDemoGroup'] };
    const list = JSON.parse(await handoff.handler(args, ctx));
    for (const fileName of ['unknown.tmdl', 'Database.tmdl', 'toString', '__proto__', ' database.tmdl']) {
        await assert.rejects(handoff.handler({ ...args, view: 'file', fileName }, ctx), /Unknown generated/);
    }
    await assert.rejects(handoff.handler({ ...args, offset: 3, revision: list.revision }, ctx), /exceeds file count/);
    await assert.rejects(handoff.handler({ ...args, view: 'file', fileName: 'database.tmdl', offset: 100, revision: list.revision }, ctx), /exceeds text length/);
    generated.files['database.tmdl'] += 'changed';
    await assert.rejects(handoff.handler({ ...args, revision: list.revision }, ctx), /revision changed/);
    for (const result of [
        null, 'not JSON', [], true, {}, { success: false, message: 'generation refused' },
        { success: true, files: [] }, { success: true, files: {} },
        semanticResult({ 'database.tmdl': /** @type {any} */ ({ text: 'not a string' }) }),
        semanticResult({ '../secret': 'bad path' }),
        { ...semanticResult(), fileCount: 99 }, { ...semanticResult(), tableCount: -1 },
        { ...semanticResult(), summary: {} }, { ...semanticResult(), skippedRelationships: 'bad' },
        { ...semanticResult(), warnings: 'bad' },
    ]) {
        await assert.rejects(handoff.handler(args, fakeContext({ generate_semantic_model: () => result })));
    }
    const circular = semanticResult();
    circular.notes = [circular];
    await assert.rejects(handoff.handler(args, fakeContext({ generate_semantic_model: () => circular })), /metadata JSON/);
    await assert.rejects(handoff.handler(args, fakeContext({ generate_semantic_model: () => { throw new Error('offline'); } })), /offline/);
    await assert.rejects(handoff.handler(args, fakeContext({ generate_semantic_model: () => ({ success: false, message: 'x'.repeat(100000) }) })),
        (/** @type {Error} */ error) => error.message.length < 1100);
});

test('semantic handoff: serialized list pagination fits budget and Desktop manifest advertises read-only tool', async () => {
    /** @type {Record<string, string>} */
    const files = {};
    for (let i = 0; i < 110; i++) files[`tables/${i}_${'字'.repeat(160)}.tmdl`] = '';
    const ctx = fakeContext({ generate_semantic_model: () => semanticResult(files) });
    const handoff = tool('xpp_semantic_model_files');
    const found = [];
    let offset = 0, revision;
    do {
        const raw = await handoff.handler({ tables: ['XvsDemoGroup'], offset, revision, maxCount: 100 }, ctx);
        assert.ok(typeof raw === 'string');
        assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: raw }], isError: false })) <= studio.MaxOutputChars);
        const page = JSON.parse(raw);
        found.push(...page.files.map((/** @type {any} */ f) => f.fileName));
        if (page.nextOffset === null) break;
        assert.equal(page.nextOffset, offset + page.files.length);
        offset = page.nextOffset;
        revision = page.revision;
    } while (true);
    assert.deepEqual(found, Object.keys(files).sort());
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'desktop', 'manifest.json'), 'utf8'));
    const entry = manifest.tools.find((/** @type {any} */ t) => t.name === handoff.name);
    assert.ok(entry);
    const match = /^.*?[.!?](?=\s|$)/s.exec(handoff.description.trim());
    assert.ok(match);
    const sentence = match[0].replace(/\s+/g, ' ');
    assert.equal(entry.description, sentence.length > 200 ? sentence.slice(0, 197).trimEnd() + '...' : sentence);
});

test('semantic handoff proxy: read-only tool uses full bridge JSON, not upstream truncated tools/call, and reports errors', async () => {
    const toClient = new PassThrough(), toServer = new PassThrough();
    /** @type {any[]} */
    const requests = [];
    /** @type {any[]} */
    const answers = [];
    launcher.readLines(toServer, (/** @type {string} */ line) => requests.push(JSON.parse(line)));
    launcher.readLines(toClient, (/** @type {string} */ line) => answers.push(JSON.parse(line)));
    const proxy = new launcher.StudioProxy(toClient, toServer, {
        readOnly: true, services: { configFile: 'XvsDemo.json', git: async () => { throw new Error('No git access'); } }, log: () => {},
    });
    try {
        const text = 'X'.repeat(50000) + 'complete tail';
        for (const [id, fileName] of [[1, 'database.tmdl'], [2, 'missing.tmdl']]) {
            proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
                params: { name: 'xpp_semantic_model_files', arguments: { tables: ['XvsDemoGroup'], view: 'file', fileName } } }));
            await new Promise(r => setImmediate(r));
            const request = requests[requests.length - 1];
            assert.equal(request.method, 'xpp/bridge');
            assert.equal(request.params.action, 'generate_semantic_model');
            proxy.fromServer(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: JSON.stringify(semanticResult({ 'database.tmdl': text })) }));
            await new Promise(r => setImmediate(r));
        }
        assert.equal(answers[0].result.isError, false);
        const chunk = JSON.parse(answers[0].result.content[0].text);
        assert.equal(chunk.total, 50013);
        assert.equal(chunk.nextOffset, chunk.text.length);
        assert.equal(answers[1].result.isError, true);
        assert.match(answers[1].result.content[0].text, /Unknown generated/);
        assert.equal(requests.length, 2);
    } finally {
        proxy.close();
    }
});

test('xpp_add_to_privilege: standard grants, new privilege in the project model, refuses standard privileges', async () => {
    assert.deepEqual(studio.defaultGrants('AxMenuItemDisplay', 'XvsDemoGroupView'), ['Read']);
    assert.deepEqual(studio.defaultGrants('AxMenuItemDisplay', 'XvsDemoGroupMaintain'), ['Read', 'Update', 'Create', 'Correct', 'Delete']);
    assert.deepEqual(studio.defaultGrants('AxMenuItemAction', 'XvsDemoPostView'), ['Read']);
    const ctx = fakeContext({
        find_object: (/** @type {any} */ b) => ({ success: true, matches: b.objectType === 'AxMenuItemDisplay' ? [{ objectType: 'AxMenuItemDisplay', objectName: 'XvsDemoGroup', isCustom: true }]
            : b.objectName === 'CustTableView' ? [{ objectType: 'AxSecurityPrivilege', objectName: 'CustTableView', modelName: 'Foundation', isCustom: false }] : [] }),
        get_environment: () => ({ success: true, activeModelName: 'testcust' }),
        create_object: () => ({ success: true }),
        add_to_project: () => ({ success: true }),
    });
    const text = await tool('xpp_add_to_privilege').handler({ menuItemType: 'AxMenuItemDisplay', menuItemName: 'XvsDemoGroup', privilege: 'XvsDemoGroupMaintain' }, ctx);
    assert.match(text, /new privilege XvsDemoGroupMaintain \(Read,Update,Create,Correct,Delete\)/);
    const create = ctx.calls.find((/** @type {any} */ c) => c.action === 'create_object');
    assert.equal(create.body.modelName, 'testcust');
    assert.equal(create.body.entryPoints[0].objectType, 'MenuItemDisplay');
    await assert.rejects(tool('xpp_add_to_privilege').handler({ menuItemType: 'AxMenuItemDisplay', menuItemName: 'XvsDemoGroup', privilege: 'CustTableView' }, ctx), /not one of your models/);
});

test('xpp_scaffold: preview lists the elements and creates nothing; apply creates all or rolls back', async () => {
    const handlers = {
        get_environment: () => ({ success: true, activeModelName: 'testcust' }),
        find_object: () => ({ success: true, matches: [] }),
        create_object: (/** @type {any} */ b) => b.objectType === 'AxMenuItemAction' ? { success: false, message: 'boom' } : { success: true },
        add_to_project: () => ({ success: true }),
        delete_object: () => ({ success: true }),
    };
    const ctx = fakeContext(handlers);
    const preview = await tool('xpp_scaffold').handler({ kind: 'batchJob', base: 'XvsPostThings', caption: 'Post things' }, ctx);
    assert.match(preview, /AxClass XvsPostThingsController/);
    assert.match(preview, /AxSecurityPrivilege XvsPostThingsGenerate/);
    assert.ok(!ctx.calls.some((/** @type {any} */ c) => c.action === 'create_object'));
    await assert.rejects(tool('xpp_scaffold').handler({ kind: 'batchJob', base: 'XvsPostThings', caption: 'Post things', apply: true }, ctx), /were removed again/);
    assert.deepEqual(ctx.calls.filter((/** @type {any} */ c) => c.action === 'delete_object').map((/** @type {any} */ c) => c.body.objectName), ['XvsPostThingsController', 'XvsPostThingsService', 'XvsPostThingsContract']);
    // The builders are the extension's own: the controller starts the service's process method.
    const controller = studio.batchJobElements('XvsJob', '@XvsDemoLabels:XvsJob').find((/** @type {any} */ e) => e.objectName === 'XvsJobController');
    assert.match(controller.body.methods[0], /methodStr\(XvsJobService, process\)/);
});

test('xpp_scaffold: dataEntity needs the key fields among the fields', async () => {
    const ctx = fakeContext({
        get_environment: () => ({ success: true, activeModelName: 'testcust' }),
        read_object: () => ({ success: true, properties: { PrimaryIndex: 'GroupIdx' }, indexes: [{ name: 'GroupIdx', fields: ['GroupId'] }] }),
        get_table_fields: () => ({ success: true, table: 'XvsDemoGroup', fields: [{ name: 'GroupId', type: 'String' }, { name: 'Name', type: 'String' }] }),
        find_object: () => ({ success: true, matches: [] }),
    });
    await assert.rejects(tool('xpp_scaffold').handler({ kind: 'dataEntity', table: 'XvsDemoGroup', fields: ['Name'] }, ctx), /key field\(s\) GroupId/);
    const ok = await tool('xpp_scaffold').handler({ kind: 'dataEntity', table: 'XvsDemoGroup' }, ctx);
    assert.match(ok, /AxDataEntityView XvsDemoGroupEntity/);
    assert.match(ok, /\/data\/XvsDemoGroups|DemoGroups/);
});

test('xpp_rename_element: preview by default; a field rename edits only the referenced lines of your methods', async () => {
    const method = 'public void run()\n{\n    XvsDemoGroup g;\n    g.Name = "a";\n    info(g.Name);\n    other.Name = 1;\n}';
    /** @type {any} */
    let saved;
    const ctx = fakeContext({
        find_object: (/** @type {any} */ b) => ({ success: true, matches: [{ objectType: b.objectType, objectName: b.objectName, modelName: 'testcust', isCustom: b.objectName !== 'StdForm' }] }),
        where_used: () => ({ success: true, references: [
            { objectType: 'AxClass', objectName: 'XvsUser', memberPath: ['Methods', 'run'], line: 5 },
            { objectType: 'AxForm', objectName: 'XvsDemoGroup', memberPath: ['Design'], line: 0 },
            { objectType: 'AxForm', objectName: 'StdForm', memberPath: [], line: 0 },
        ] }),
        complete_source: () => ({ success: true, text: 'class XvsUser\n{\n' + method.replace(/\n/g, '\n') }),
        get_element_method: () => ({ success: true, source: method }),
        set_element_method: (/** @type {any} */ b) => { saved = b; return { success: true }; },
        rename_element_node: () => ({ success: true }),
        replace_references: () => ({ success: true, changed: 2 }),
    });
    const args = { objectType: 'AxTable', objectName: 'XvsDemoGroup', fieldName: 'Name', newName: 'Description' };
    const plan = await tool('xpp_rename_element').handler(args, ctx);
    assert.match(plan, /preview/);
    assert.match(plan, /AxForm StdForm/);
    assert.ok(!ctx.calls.some((/** @type {any} */ c) => c.action === 'rename_element_node'));
    const done = await tool('xpp_rename_element').handler({ ...args, apply: true }, ctx);
    assert.match(done, /Renamed XvsDemoGroup.Name to Description/);
    assert.match(done, /2 metadata reference/);
    assert.deepEqual(saved.path, []);
    assert.equal(saved.originalName, 'run');
    // Line 5 of the compiler's numbering is "g.Name = ..." and its neighbours; the line far away keeps its name.
    assert.match(saved.source, /g\.Description = "a"/);
    assert.match(saved.source, /other\.Name = 1/);
});

test('xpp_app_url: menu items, tables, classes and forms through their menu item', async () => {
    const ctx = fakeContext({ where_used: () => ({ success: true, references: [{ objectType: 'AxMenuItemDisplay', objectName: 'XvsDemoGroup' }] }) });
    const url = tool('xpp_app_url');
    assert.equal(await url.handler({ objectType: 'AxTable', objectName: 'CustGroup', company: 'USMF' }, ctx), 'https://xvsdemo.operations.dynamics.com/?cmp=USMF&mi=SysTableBrowser&tableName=CustGroup');
    assert.equal(await url.handler({ objectType: 'AxMenuItemAction', objectName: 'XvsDemoPost' }, ctx), 'https://xvsdemo.operations.dynamics.com/?mi=action:XvsDemoPost');
    assert.equal(await url.handler({ objectType: 'AxForm', objectName: 'XvsDemoGroup' }, ctx), 'https://xvsdemo.operations.dynamics.com/?mi=XvsDemoGroup');
    await assert.rejects(url.handler({ objectType: 'AxTable', objectName: 'CustGroup', baseUrl: 'http://evil' }, ctx), /not valid/);
});

test('xpp_checkpoint: revert only with the user\'s confirmation', async () => {
    const ctx = fakeContext({ revert_checkpoint: () => ({ success: true, message: 'Restored 1 element(s).' }) });
    await assert.rejects(tool('xpp_checkpoint').handler({ action: 'revert', id: 'abc' }, ctx), /confirmedByUser/);
    await assert.rejects(tool('xpp_checkpoint').handler({ action: 'show', id: '..\\x' }, ctx), /not valid/);
    assert.ok(!ctx.calls.some((/** @type {any} */ c) => c.action === 'revert_checkpoint'));
});

test('diff, CSV, changes report and the form preview page', () => {
    const diff = studio.unifiedDiff('a', 'b', 'x\ny\nz', 'x\nY\nz');
    assert.match(diff, /^-y$/m);
    assert.match(diff, /^\+Y$/m);
    assert.match(studio.unifiedDiff('a', 'b', 'same', 'same'), /identical/);
    assert.deepEqual(studio.parseCsv('Id,en-US\r\nA,"x, ""y"""\r\nB,"two\nlines"\r\n'), [['Id', 'en-US'], ['A', 'x, "y"'], ['B', 'two\nlines']]);
    assert.deepEqual(studio.parseChanges('2 changed element(s) (uncommitted):\n- testcust AxClass/XvsA: M (uncommitted)\n- testcust AxTable/XvsT: A (on the branch)'),
        [{ model: 'testcust', objectType: 'AxClass', objectName: 'XvsA', status: 'M', uncommitted: true },
            { model: 'testcust', objectType: 'AxTable', objectName: 'XvsT', status: 'A', uncommitted: false }]);
    const html = studio.formPreviewHtml({ form: 'X', root: { name: '</script><script>alert(1)</script>' } }, 'X');
    assert.ok(html.includes('window.XppFormPreview'));
    assert.ok(!html.includes('</script><script>alert(1)'));
});

test('xpp_element_tree: outline with paths, bounded depth', async () => {
    const leaf = (/** @type {string} */ name, /** @type {string[]} */ p) => ({ name, type: 'AxTableField', kind: 'item', path: p, children: [] });
    const ctx = fakeContext({
        get_element_tree: () => ({ success: true, root: { name: 'XvsDemoGroup', type: 'Table', kind: 'item', path: [], children: [
            { name: 'Fields', type: 'Fields', kind: 'folder', path: ['Fields'], children: [leaf('GroupId', ['Fields', 'GroupId']), leaf('Name', ['Fields', 'Name'])] },
        ] } }),
        get_element_properties: () => ({ success: true, properties: [{ name: 'Name', value: 'XvsDemoGroup' }, { name: 'Label', value: '@X:Y', resolved: 'Groups', modified: true }, { name: 'TableGroup', value: 'Group', modified: false }] }),
    });
    const tree = await tool('xpp_element_tree').handler({ objectType: 'AxTable', objectName: 'XvsDemoGroup' }, ctx);
    assert.match(tree, /Fields\/ \(2\)/);
    assert.match(tree, /GroupId .*path=\["Fields","GroupId"\]/);
    const props = await tool('xpp_element_tree').handler({ objectType: 'AxTable', objectName: 'XvsDemoGroup', view: 'properties' }, ctx);
    assert.match(props, /Label = "@X:Y" \("Groups"\)/);
    assert.ok(!/TableGroup/.test(props));
});

test('studio tools never read or write AOT XML files', () => {
    const bundle = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'fno-studio', 'launcher', 'launcher.js'), 'utf8');
    const studioSource = fs.readdirSync(path.join(__dirname, '..', 'src', 'launcher', 'studio')).map(f => fs.readFileSync(path.join(__dirname, '..', 'src', 'launcher', 'studio', f), 'utf8')).join('\n');
    assert.ok(!/readFile[^\n]*\.xml/.test(studioSource));
    assert.ok(bundle.includes('xpp_scaffold'));
});

test('xpp_generate_tests: one arrange/act/assert method per public method; ATL needs the user\'s yes for references', async () => {
    const sig = studio.parseSignature('[Hookable(false)] public static CustTable find(CustAccount _accountNum, boolean _forUpdate = false)');
    assert.deepEqual(sig, { returnType: 'CustTable', name: 'find', parameters: [{ name: '_accountNum', type: 'CustAccount', defaultValue: undefined }, { name: '_forUpdate', type: 'boolean', defaultValue: 'false' }] });
    const method = studio.testMethod('XvsCalc', 'XvsCalc::construct()', { kind: 'method', name: 'add', owner: 'XvsCalc', static: false, signature: 'public int add(int _a, int _b)' }, new Set());
    assert.match(method, /XvsCalc target = XvsCalc::construct\(\);/);
    assert.match(method, /int result = target\.add\(a, b\);/);
    assert.match(method, /this\.assertEquals\(expected, result/);
    /** @type {any} */
    let created;
    const ctx = fakeContext({
        type_members: () => ({ success: true, members: [
            { kind: 'method', name: 'add', owner: 'XvsCalc', static: false, signature: 'public int add(int _a, int _b)' },
            { kind: 'method', name: 'secret', owner: 'XvsCalc', static: false, access: 'private' },
            { kind: 'method', name: 'construct', owner: 'XvsCalc', static: true, signature: 'public static XvsCalc construct()' },
        ] }),
        get_environment: () => ({ success: true, activeModelName: 'testcust' }),
        find_object: () => ({ success: true, matches: [] }),
        read_object: () => ({ success: true, declaration: 'class XvsCalc {}', methods: [{ source: 'CustTable c;' }] }),
        get_model: () => ({ success: true, references: ['ApplicationSuite'] }),
        create_object: (/** @type {any} */ b) => { created = b; return { success: true }; },
        add_to_project: () => ({ success: true }),
    });
    await assert.rejects(tool('xpp_generate_tests').handler({ className: 'XvsCalc', atl: true }, ctx), /AtlFoundation and AtlApplicationSuite.*addAtlReferences/);
    const text = await tool('xpp_generate_tests').handler({ className: 'XvsCalc' }, ctx);
    assert.match(text, /Created XvsCalcTest in testcust with 2 method/);
    assert.match(created.declaration, /\[SysTestTarget\(classStr\(XvsCalc\), UtilElementType::Class\)\]/);
    assert.ok(!created.methods.some((/** @type {string} */ m) => /testSecret/.test(m)));
});

test('xpp_run_snippet: needs main; saves the scratch runner and returns the SysClassRunner URL', async () => {
    const ctx = fakeContext({
        get_environment: () => ({ success: true, activeModelName: 'testcust' }),
        find_object: () => ({ success: true, matches: [] }),
        create_object: () => ({ success: true }),
        add_to_project: () => ({ success: true }),
    });
    await assert.rejects(tool('xpp_run_snippet').handler({ methods: ['public void run() {}'] }, ctx), /main\(Args _args\)/);
    const text = await tool('xpp_run_snippet').handler({ methods: ['public static void main(Args _args)\n{\n    info("hi");\n}'], company: 'USMF' }, ctx);
    assert.match(text, /testcustScratchRunner/);
    assert.match(text, /https:\/\/xvsdemo\.operations\.dynamics\.com\/\?cmp=USMF&mi=SysClassRunner&cls=testcustScratchRunner/);
});

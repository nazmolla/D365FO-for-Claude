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

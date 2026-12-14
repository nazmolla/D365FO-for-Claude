// End to end through the plugin's launcher: starts `launcher.js serve` as Claude Code would (stdio MCP), checks
// initialize and tools/list (full schemas), and runs read-only tool calls with timeouts: the 16 calls of
// upstream/xpp-vscode/scripts/smoke-test.ps1 plus three plugin checks. Nothing is written to metadata.
// Read-only (the default): the change tools must be absent and a change call refused. --allow-changes: all tools listed.
// --folders: folders mode, with the folders read from the configuration as if the user had given them (--no-xref: without
// the cross-reference database; where-used must then say it is unavailable). --server <exe>: a locally built server
// (XPP_SERVER_EXE); a released server older than --read-only refuses to start read-only. --settings: the configuration
// (and the project with --desktop) come from a settings.json in a scratch FNO_STUDIO_HOME, as fno_configure writes it.
// The user's own %LOCALAPPDATA%\fno-studio\settings.json is never read: FNO_STUDIO_HOME always points into .scratch.
// Usage: node scripts/e2e.js [--config <XPPConfig json>] [--project <rnrproj>] [--cache <folder>] [--expect-download]
//        [--server <exe>] [--allow-changes] [--folders [--no-xref]] [--desktop] [--settings]   (env FNO_E2E_SERVER = --server)
// The project is copied into .scratch/e2e first, so the original is never changed. Never point it at a configuration
// whose custom metadata folder is a real project's repository.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const arg = (/** @type {string} */ name, /** @type {string} */ fallback) => {
    const i = process.argv.indexOf(name);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const config = arg('--config', path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Dynamics365', 'XPPConfig', 'XvsDemo___10.0.2790.108.json'));
const sourceProject = arg('--project', 'C:\\Users\\Mohamed Nazmi\\source\\repos\\XvsDemo\\XvsDemo.rnrproj');
const cache = arg('--cache', '');
const expectDownload = process.argv.includes('--expect-download');
const serverExe = arg('--server', process.env.FNO_E2E_SERVER ?? '');
const allowChanges = process.argv.includes('--allow-changes');
const folders = process.argv.includes('--folders');
const noXref = process.argv.includes('--no-xref');
const desktop = process.argv.includes('--desktop');
const viaSettings = process.argv.includes('--settings');
const ChangeTools = ['xpp_create_object', 'xpp_update_object', 'xpp_delete_object', 'xpp_apply_form_pattern', 'xpp_create_label',
    'xpp_add_to_project', 'xpp_remove_from_project', 'xpp_build', 'xpp_package', 'xpp_set_report_design'];
const ExpectedTools = allowChanges ? 47 : 47 - ChangeTools.length;
// The plugin's own tools the launcher adds (src/launcher/studio); the ones that change something only with changes allowed.
const studioTools = require(path.join(__dirname, '..', 'plugins', 'fno-studio', 'launcher', 'launcher.js')).studio.studioTools();
const ExpectedStudio = studioTools.filter((/** @type {any} */ t) => allowChanges || !t.changes).length;
const InitTimeoutMs = 600_000;
const CallTimeoutMs = 120_000;

if (/org2f1d2adc/i.test(config)) {
    console.error('Refused: tests never use the org2f1d2adc configuration.');
    process.exit(2);
}

const work = path.join(root, '.scratch', 'e2e');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const project = path.join(work, path.basename(sourceProject));
fs.copyFileSync(sourceProject, project);

/** @type {[string, object, string][]} [tool, arguments, text expected in the result] */
const calls = [
    ['xpp_find_object', { objectName: 'CustGroup', objectType: 'AxTable', exactMatch: true }, 'CustGroup'],
    ['xpp_read_object', { objectType: 'AxTable', objectName: 'CustGroup' }, 'CustGroup'],
    ['xpp_get_guide', { topic: 'ownership' }, 'wnership'],
    // smoke-test.ps1
    ['xpp_get_environment', {}, 'Custom'],
    ['xpp_list_models', {}, 'testcust'],
    ['xpp_get_model_info', { modelName: 'testcust' }, 'testcust'],
    ['xpp_find_object', { objectName: 'CustTable', objectType: 'AxTable', exactMatch: true }, 'CustTable'],
    ['xpp_list_objects', { nameFilter: 'CustTable', objectType: 'AxTable', maxResults: 5 }, 'CustTable'],
    ['xpp_list_model_objects', { modelName: 'testcust' }, 'AxClass'],
    ['xpp_read_object', { objectType: 'AxClass', objectName: 'SalesFormLetter', methodNames: ['construct'] }, 'construct'],
    ['xpp_read_object', { objectType: 'AxEnum', objectName: 'SalesStatus' }, 'Invoiced'],
    ['xpp_read_object', { objectType: 'AxMap', objectName: 'CustVendTable' }, 'CustVendTable'],
    ['xpp_get_form_layout', { formName: 'CustParameters', maxDepth: 2 }, 'Design'],
    ['xpp_find_references', { objectType: 'AxClass', objectName: 'SalesFormLetter', memberName: 'construct' }, noXref ? 'Where-used is unavailable' : 'SalesFormLetter'],
    ['xpp_read_label', { labelFileId: 'AccountsPayable', labelId: 'AccountField' }, 'Account'],
    ['xpp_read_label', { labelFileId: 'AccountsPayable', searchText: 'Vendor balance', maxResults: 3 }, 'AccountsPayable'],
    ['xpp_list_project_items', {}, 'XvsDemoPostService'],
    ['xpp_validate_object', { objectType: 'AxClass', objectName: 'XvsDemoPostService' }, 'Platform validators: no errors'],
    ['xpp_get_object_type_schema', { objectType: 'AxEnum' }, 'EnumValues'],
    // The plugin's studio tools (read-only), answered by the launcher over the same server.
    ['xpp_element_tree', { objectType: 'AxTable', objectName: 'CustGroup', depth: 2 }, 'Fields/'],
    ['xpp_element_tree', { objectType: 'AxTable', objectName: 'CustGroup', view: 'properties' }, 'Name = '],
    ['xpp_element_tree', { objectType: 'AxClass', objectName: 'XvsDemoPostService', view: 'method', path: ['Methods', 'process'] }, 'process'],
    ['xpp_relations', { view: 'relations', tables: ['CustGroup'] }, 'CustGroup'],
    ['xpp_compare_elements', { objectType: 'AxEnum', leftName: 'SalesStatus', rightName: 'PurchStatus', mode: 'metadata' }, '+++ PurchStatus'],
    ['xpp_model_dependencies', { modelName: 'testcust' }, 'References'],
    ['xpp_label_report', { labelFile: 'XvsDemoLabels', report: 'languages' }, 'XvsDemoLabels'],
    ['xpp_preview_form', { formName: 'XvsDemoGroup', png: false }, 'XvsDemoGroup.html'],
    ['xpp_checkpoint', { action: 'list' }, 'heckpoint'],
    ['xpp_relations', { view: 'hierarchy', objectType: 'AxClass', objectName: 'SalesFormLetter' }, noXref ? 'cross-reference' : 'SalesFormLetter_Invoice'],
    ['xpp_telemetry_queries', { formName: 'CustTable' }, 'pageViews'],
    ['xpp_app_url', { objectType: 'AxTable', objectName: 'CustGroup', baseUrl: 'https://xvsdemo.operations.dynamics.com' }, 'mi=SysTableBrowser&tableName=CustGroup'],
    // Checkpoints in the agent's server need F&O Studio's server after 0.23.2 (a locally built one with --server).
    ['xpp_checkpoint', { action: 'show', id: 'xvs-e2e-none' }, serverExe ? 'The checkpoint is empty' : 'Not available in this process'],
];

/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, XPP_PROJECT: project, CLAUDE_PROJECT_DIR: work };
delete env.XPP_SERVER_EXE;
delete env.XPP_CONFIG;
for (const key of Object.keys(env).filter(k => k.startsWith('FNO_STUDIO_') || k.startsWith('CLAUDE_PLUGIN_'))) delete env[key];
// Settings only from a scratch folder; the server cache stays where it is (no new download) unless --cache says otherwise.
const home = path.join(work, 'home');
fs.mkdirSync(home, { recursive: true });
env.FNO_STUDIO_HOME = home;
env.FNO_STUDIO_CACHE = path.join(process.env.LOCALAPPDATA || '', 'fno-studio');
/** @type {Record<string, unknown>} */
const settings = {};
if (folders) {
    const json = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
    env.FNO_STUDIO_PACKAGES = json.FrameworkDirectory;
    if (json.ModelStoreFolder) env.FNO_STUDIO_CUSTOM_FOLDER = json.ModelStoreFolder;
    if (!noXref && json.CrossReferencesDatabaseName) {
        env.FNO_STUDIO_XREF_SERVER = json.CrossReferencesDbServerName;
        env.FNO_STUDIO_XREF_DATABASE = json.CrossReferencesDatabaseName;
    }
} else if (viaSettings) {
    settings.config = config;
} else {
    env.XPP_CONFIG = config;
}
if (serverExe) env.XPP_SERVER_EXE = path.resolve(serverExe);
if (allowChanges && !viaSettings) env.FNO_STUDIO_ALLOW_CHANGES = 'true';
if (desktop) {
    // As Claude Desktop starts it: no project folder, the project named in the options.
    env.FNO_STUDIO_HOST = 'claude-desktop';
    if (viaSettings) settings.project = project;
    else env.FNO_STUDIO_PROJECT = project;
    delete env.CLAUDE_PROJECT_DIR;
    delete env.XPP_PROJECT;
}
if (cache) env.FNO_STUDIO_CACHE = path.resolve(cache);
if (viaSettings) {
    if (allowChanges) settings.allowChanges = true;
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings, null, 2));
}
// The environment fno-cloud made active comes before XPP_CONFIG: never let it replace the test configuration.
const stateFile = path.join(env.FNO_STUDIO_CACHE ?? path.join(process.env.LOCALAPPDATA || '', 'fno-studio'), 'configs', 'environments.json');
if (!env.FNO_STUDIO_PACKAGES && fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).active) {
    console.error(`Refused: ${stateFile} names an active environment, which would replace --config. Use --cache <empty folder>.`);
    process.exit(2);
}

const started = Date.now();
const child = spawn(process.execPath, [path.join(root, 'plugins', 'fno-studio', 'launcher', 'launcher.js'), 'serve'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', d => { stderr += d; });
/** @type {Map<number, (msg: any) => void>} */
const pending = new Map();
let buffer = '';
let protocolErrors = 0;
child.stdout.on('data', d => {
    buffer += d;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            protocolErrors++;
            console.log(`NON-JSON ON STDOUT: ${line.slice(0, 200)}`);
            continue;
        }
        const resolve = pending.get(msg.id);
        if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
        }
    }
});
let nextId = 1;
/** @param {string} method @param {object} params @param {number} timeoutMs @returns {Promise<any>} */
function request(method, params, timeoutMs) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`timeout after ${timeoutMs} ms`));
        }, timeoutMs);
        pending.set(id, msg => {
            clearTimeout(timer);
            resolve(msg);
        });
    });
}

let pass = 0;
let fail = 0;
/** @param {boolean} ok @param {string} line */
const report = (ok, line) => {
    ok ? pass++ : fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${line}`);
};

(async () => {
    const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
    try {
        const init = await Promise.race([
            request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fno-studio-e2e', version: '1' } }, InitTimeoutMs),
            exited.then(code => { throw new Error(`launcher exited with ${code}`); }),
        ]);
        const initMs = Date.now() - started;
        const info = init.result?.serverInfo;
        report(!!info, `initialize: ${info?.name} ${info?.version}, instructions ${init.result?.instructions?.length ?? 0} chars (${initMs} ms from start)`);
        const readOnlyNote = /READ-ONLY MODE/.test(init.result?.instructions ?? '');
        report(readOnlyNote === !allowChanges, `instructions ${readOnlyNote ? 'state' : 'do not state'} read-only mode`);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

        let t = Date.now();
        const list = await request('tools/list', {}, CallTimeoutMs);
        const tools = list.result?.tools ?? [];
        const definitions = new Map(JSON.parse(fs.readFileSync(path.join(root, 'upstream', 'xpp-vscode', 'server', 'Resources', 'Tools.json'), 'utf8'))
            .tools.map((/** @type {any} */ x) => [x.name, JSON.stringify(x.inputSchema)]));
        const full = tools.filter((/** @type {any} */ x) => definitions.get(x.name) === JSON.stringify(x.inputSchema));
        const studioNames = new Set(studioTools.map((/** @type {any} */ x) => x.name));
        const listedStudio = tools.filter((/** @type {any} */ x) => studioNames.has(x.name)).length;
        report(tools.length - listedStudio === ExpectedTools && full.length === ExpectedTools && listedStudio === ExpectedStudio,
            `tools/list: ${tools.length - listedStudio} server tools (expected ${ExpectedTools}), ${full.length} with full schemas, ${listedStudio} studio tools (expected ${ExpectedStudio}), ${JSON.stringify(list.result).length} bytes (${Date.now() - t} ms)`);
        const listedChanges = ChangeTools.filter(n => tools.some((/** @type {any} */ x) => x.name === n));
        report(allowChanges ? listedChanges.length === ChangeTools.length : listedChanges.length === 0,
            `change tools listed: ${listedChanges.length ? listedChanges.join(', ') : 'none'}`);
        if (!allowChanges) {
            // Refused before it reaches the metadata: nothing is created even if the policy were missing (the name is a probe name).
            const res = await request('tools/call', { name: 'xpp_create_label', arguments: { labelFileId: 'XvsDemoLabels', labelId: 'XvsE2eReadOnlyProbe', text: 'probe' } }, CallTimeoutMs);
            const text = String(res.result?.content?.[0]?.text ?? res.error?.message ?? '');
            report(res.result?.isError === true && /runs read-only/.test(text), `change call refused: ${text.slice(0, 90)}`);
            const studio = await request('tools/call', { name: 'xpp_scaffold', arguments: { kind: 'feature', name: 'XvsE2eProbeFeature', caption: 'x', summary: 'x' } }, CallTimeoutMs);
            const studioText = String(studio.result?.content?.[0]?.text ?? '');
            report(studio.result?.isError === true && /read-only/.test(studioText), `studio change call refused: ${studioText.slice(0, 90)}`);
        }

        for (const [name, args, expect] of calls) {
            t = Date.now();
            let text;
            let ok = false;
            try {
                const res = await request('tools/call', { name, arguments: args }, CallTimeoutMs);
                text = res.error ? `RPC ERROR ${res.error.message}` : String(res.result?.content?.[0]?.text ?? '');
                // Without the cross-reference database where-used answers with an error that says so.
                const expectError = noXref && (name === 'xpp_find_references' || name === 'xpp_relations' && /** @type {any} */ (args).view === 'hierarchy') || name === 'xpp_checkpoint' && !serverExe && /** @type {any} */ (args).action === 'show';
                ok = !res.error && !!res.result?.isError === expectError && text.includes(expect);
            } catch (err) {
                text = String(/** @type {Error} */ (err).message);
            }
            const first = text.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 2).join(' | ').slice(0, 120);
            report(ok, `${name.padEnd(28)} ${String(text.length).padStart(7)} chars ${String(Date.now() - t).padStart(6)} ms  ${first}`);
        }
    } catch (err) {
        report(false, `session: ${/** @type {Error} */ (err).message}`);
    }
    child.stdin.end();
    const code = await Promise.race([exited, new Promise(r => setTimeout(() => r('timeout'), 30_000))]);
    if (code === 'timeout') {
        child.kill();
        report(false, 'server did not exit within 30 s after stdin closed');
    }
    report(protocolErrors === 0, `stdout carried only JSON-RPC (${protocolErrors} other lines)`);
    const downloaded = /verified \(SHA-256\) and installed/.test(stderr);
    if (expectDownload) report(downloaded, 'first start downloaded and verified the server');
    console.log(`launcher stderr (first lines):\n  ${stderr.split('\n').filter(l => l.startsWith('[fno-studio]')).slice(0, 6).join('\n  ')}`);
    console.log(`exit ${code}, total ${Date.now() - started} ms; passed ${pass}, failed ${fail}`);
    fs.rmSync(work, { recursive: true, force: true });
    process.exit(fail ? 1 : 0);
})();

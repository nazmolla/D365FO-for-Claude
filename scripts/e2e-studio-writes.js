// The plugin's studio tools that change metadata, end to end through the launcher on the test model (changes allowed):
// a wizard (xpp_scaffold), a checkpoint revert that removes what the wizard created, xpp_add_to_privilege, xpp_duplicate_element,
// a designer edit and xpp_rename_element on a probe table, and the cleanup (xpp_delete_object). Every element is an Xvs probe in
// testcust; the project is a copy in .scratch. The checkpoint state file the server shares with F&O Studio for VS Code
// (%LOCALAPPDATA%\XppVsCode\agentSession.json) is restored afterwards.
// Needs a server after 0.23.2 (checkpoints in the agent's server): node scripts/e2e-studio-writes.js --server <exe>  (or FNO_E2E_SERVER)
// Run it under xpp-vscode's scripts/with-test-lock.js.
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
const serverExe = arg('--server', process.env.FNO_E2E_SERVER ?? '');
if (/org2f1d2adc/i.test(config)) {
    console.error('Refused: tests never use the org2f1d2adc configuration.');
    process.exit(2);
}
if (!serverExe) {
    console.error('Give --server <XppVsCode.Server.exe> (a server after 0.23.2).');
    process.exit(2);
}
const work = path.join(root, '.scratch', 'e2e-writes');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(path.join(work, 'home'), { recursive: true });
const project = path.join(work, 'XvsDemo.rnrproj');
fs.copyFileSync('C:\\Users\\Mohamed Nazmi\\source\\repos\\XvsDemo\\XvsDemo.rnrproj', project);
const sessionFile = path.join(process.env.LOCALAPPDATA || '', 'XppVsCode', 'agentSession.json');
const savedSession = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile) : undefined;

/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, XPP_PROJECT: project, CLAUDE_PROJECT_DIR: work, XPP_CONFIG: config, XPP_SERVER_EXE: path.resolve(serverExe),
    FNO_STUDIO_HOME: path.join(work, 'home'), FNO_STUDIO_ALLOW_CHANGES: 'true', FNO_STUDIO_CACHE: path.join(process.env.LOCALAPPDATA || '', 'fno-studio') };
const child = spawn(process.execPath, [path.join(root, 'plugins', 'fno-studio', 'launcher', 'launcher.js'), 'serve'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', d => { stderr += d; });
/** @type {Map<number, (msg: any) => void>} */
const pending = new Map();
let buffer = '';
child.stdout.on('data', d => {
    buffer += d;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
    }
});
let nextId = 1;
/** @returns {Promise<any>} */
function request(/** @type {string} */ method, /** @type {object} */ params, timeoutMs = 300_000) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), timeoutMs);
        pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    });
}
/** @returns {Promise<{ text: string, isError: boolean }>} */
async function call(/** @type {string} */ name, /** @type {object} */ args) {
    const res = await request('tools/call', { name, arguments: args });
    return { text: String(res.result?.content?.[0]?.text ?? res.error?.message ?? ''), isError: !!res.result?.isError || !!res.error };
}
let pass = 0, fail = 0;
const check = (/** @type {boolean} */ ok, /** @type {string} */ what, /** @type {string} */ text) => {
    ok ? pass++ : fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${what}  ${(ok ? text.split('\n').slice(0, 2).join(' | ').slice(0, 160) : text.slice(0, 3000))}`);
};
const exists = async (/** @type {string} */ objectType, /** @type {string} */ objectName) =>
    !(await call('xpp_find_object', { objectName, objectType, exactMatch: true })).text.match(/No objects found|0 object/i)
    && (await call('xpp_find_object', { objectName, objectType, exactMatch: true })).text.includes(objectName);

(async () => {
    const cleanup = [['AxClass', 'XvsE2eFeature'], ['AxSecurityPrivilege', 'XvsE2eGroupMaintain'], ['AxTable', 'XvsE2eProbe'], ['AxTable', 'XvsE2eProbeCopy'], ['AxTable', 'XvsE2eProbeRenamed'],
        ['AxClass', 'XvsE2eGeneratedTest'], ['AxClass', 'testcustScratchRunner']];
    try {
        await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-writes', version: '1' } }, 600_000);
        for (const [objectType, objectName] of cleanup) {
            if (await exists(objectType, objectName)) await call('xpp_delete_object', { objectType, objectName });
        }
        let r = await call('xpp_checkpoint', { action: 'start' });
        check(!r.isError, 'checkpoint start', r.text);
        r = await call('xpp_scaffold', { kind: 'feature', name: 'XvsE2eFeature', caption: 'E2E probe feature', summary: 'Probe.', module: 'AccountsReceivable' });
        check(!r.isError && /would create/.test(r.text) && !(await exists('AxClass', 'XvsE2eFeature')), 'scaffold preview creates nothing', r.text);
        r = await call('xpp_scaffold', { kind: 'feature', name: 'XvsE2eFeature', caption: 'E2E probe feature', summary: 'Probe.', module: 'AccountsReceivable', apply: true });
        check(!r.isError && await exists('AxClass', 'XvsE2eFeature'), 'scaffold feature created', r.text);
        r = await call('xpp_checkpoint', { action: 'show' , id: JSON.parse(fs.readFileSync(sessionFile, 'utf8')).checkpoint });
        check(/AxClass XvsE2eFeature .*created/.test(r.text), 'checkpoint holds the new class', r.text);
        r = await call('xpp_checkpoint', { action: 'revert' });
        check(r.isError && /confirmedByUser/.test(r.text), 'revert needs the user\'s confirmation', r.text);
        r = await call('xpp_checkpoint', { action: 'revert', confirmedByUser: true });
        check(!r.isError && !(await exists('AxClass', 'XvsE2eFeature')), 'revert removed the class', r.text);

        r = await call('xpp_add_to_privilege', { menuItemType: 'AxMenuItemDisplay', menuItemName: 'XvsDemoGroup', privilege: 'XvsE2eGroupMaintain' });
        const priv = await call('xpp_read_object', { objectType: 'AxSecurityPrivilege', objectName: 'XvsE2eGroupMaintain' });
        check(!r.isError && /XvsDemoGroup/.test(priv.text) && /Delete/.test(priv.text), 'add to privilege (new, Maintain grants)', r.text);

        r = await call('xpp_create_object', { objectType: 'AxTable', objectName: 'XvsE2eProbe', modelName: 'testcust', properties: { Label: '@XvsDemoLabels:Group' },
            fields: [{ name: 'ProbeId', extendedDataType: 'XvsDemoGroupId' }], methods: ['public static XvsE2eProbe findFirst()\n{\n    XvsE2eProbe probe;\n    select firstonly probe;\n    return probe;\n}'] });
        check(!r.isError, 'probe table created', r.text);
        r = await call('xpp_edit_element_node', { objectType: 'AxTable', objectName: 'XvsE2eProbe', action: 'setProperty', path: ['Fields', 'ProbeId'], property: 'Mandatory', value: 'Yes' });
        const props = await call('xpp_element_tree', { objectType: 'AxTable', objectName: 'XvsE2eProbe', view: 'properties', path: ['Fields', 'ProbeId'] });
        check(!r.isError && /Mandatory = "Yes"/.test(props.text), 'designer edit: field property', props.text);
        r = await call('xpp_duplicate_element', { objectType: 'AxTable', objectName: 'XvsE2eProbe', newName: 'XvsE2eProbeCopy', modelName: 'testcust' });
        check(!r.isError && await exists('AxTable', 'XvsE2eProbeCopy'), 'duplicate', r.text);
        r = await call('xpp_rename_element', { objectType: 'AxTable', objectName: 'XvsE2eProbe', newName: 'XvsE2eProbeRenamed' });
        check(/preview/.test(r.text) || /cross-reference/i.test(r.text), 'rename preview (or xref not built for the probe)', r.text);
        if (/preview/.test(r.text)) {
            r = await call('xpp_rename_element', { objectType: 'AxTable', objectName: 'XvsE2eProbe', newName: 'XvsE2eProbeRenamed', apply: true });
            const renamed = await call('xpp_read_object', { objectType: 'AxTable', objectName: 'XvsE2eProbeRenamed' });
            check(!r.isError && /XvsE2eProbeRenamed probe;|XvsE2eProbeRenamed findFirst/.test(renamed.text) && !(await exists('AxTable', 'XvsE2eProbe')),
                'rename: copy\'s own code follows, original deleted', r.text);
        }
        const diff = await call('xpp_compare_elements', { objectType: 'AxTable', leftName: 'XvsE2eProbeCopy', rightName: await exists('AxTable', 'XvsE2eProbeRenamed') ? 'XvsE2eProbeRenamed' : 'XvsE2eProbe' });
        check(!diff.isError && /^[-+]/m.test(diff.text), 'compare code of the copy and the renamed table', diff.text);
        // The copy still names XvsE2eProbe: the rename had no cross references for a table no build indexed (its plan says so).
        await call('xpp_delete_object', { objectType: 'AxTable', objectName: 'XvsE2eProbeCopy' });
        r = await call('xpp_generate_tests', { className: 'XvsDemoPostService', testClassName: 'XvsE2eGeneratedTest', modelName: 'testcust' });
        const generated = await call('xpp_read_object', { objectType: 'AxClass', objectName: 'XvsE2eGeneratedTest' });
        check(!r.isError && /SysTestTarget/.test(generated.text) && /\[SysTestMethod\]/.test(generated.text), 'generate SysTest class', r.text);
        r = await call('xpp_run_snippet', { modelName: 'testcust', methods: ['public static void main(Args _args)\n{\n    info(strFmt("%1", 1 + 1));\n}'] });
        check(!r.isError && await exists('AxClass', 'testcustScratchRunner') && /SysClassRunner/.test(r.text), 'run snippet saves the scratch runner', r.text);
        r = await call('xpp_build', { modelName: 'testcust', scope: 'project' });
        check(/BUILD SUCCEEDED/.test(r.text), 'generated code builds', r.text);
    } catch (err) {
        check(false, 'session', String(/** @type {Error} */ (err).message));
    } finally {
        for (const [objectType, objectName] of cleanup) {
            if (await exists(objectType, objectName).catch(() => false)) {
                const r = await call('xpp_delete_object', { objectType, objectName }).catch(e => ({ text: String(e), isError: true }));
                check(!r.isError, `cleanup ${objectName}`, r.text);
            }
        }
        if (savedSession) fs.writeFileSync(sessionFile, savedSession); else fs.rmSync(sessionFile, { force: true });
        // The build above compiled the probes into testcust's package: build again without them.
        const rebuilt = await call('xpp_build', { modelName: 'testcust', scope: 'project' }).catch(e => ({ text: String(e), isError: true }));
        check(/BUILD SUCCEEDED/.test(rebuilt.text), 'testcust rebuilt without the probes', rebuilt.text);
        child.stdin.end();
    }
    await new Promise(r => setTimeout(r, 2000));
    child.kill();
    if (fail) console.log(stderr.split('\n').slice(-15).join('\n'));
    console.log(`passed ${pass}, failed ${fail}`);
    fs.rmSync(work, { recursive: true, force: true });
    process.exit(fail ? 1 : 0);
})();

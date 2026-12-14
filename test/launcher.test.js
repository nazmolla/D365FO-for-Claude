'use strict';
// Unit tests of the launcher, run against the committed bundle (what the plugin ships).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const launcher = require('../plugins/fno-studio/launcher/launcher.js');

const tmp = path.join(__dirname, '.tmp', `launcher-${process.pid}`);
const savedLocalAppData = process.env.LOCALAPPDATA;

/**
 * A zip archive with the given entries (deflated unless stored is set).
 * @param {{ name: string, data?: string, stored?: boolean, crc?: number }[]} entries
 */
function makeZip(entries) {
    const locals = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8');
        const data = Buffer.from(e.data ?? '');
        const body = e.stored ? data : zlib.deflateRawSync(data);
        const crc = e.crc ?? launcher.crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x800, 6);
        local.writeUInt16LE(e.stored ? 0 : 8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, name, body);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x800, 8);
        cd.writeUInt16LE(e.stored ? 0 : 8, 10);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(body.length, 20);
        cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(name.length, 28);
        cd.writeUInt32LE(offset, 42);
        central.push(cd, name);
        offset += local.length + name.length + body.length;
    }
    const cdBuffer = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuffer.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuffer, eocd]);
}

/** @param {Buffer} zip @param {string} [version] */
function manifestFor(zip, version = '1.2.3') {
    const file = `fno-studio-server-${version}.zip`;
    return launcher.checkManifest({
        version, file, exe: 'XppVsCode.Server.exe', sha256: launcher.sha256(zip),
        url: `https://github.com/nazmolla/xpp-vscode/releases/download/v${version}/${file}`,
    });
}

const serverZip = () => makeZip([
    { name: 'XppVsCode.Server.exe', data: 'MZ fake server' },
    { name: 'XppVsCode.Server.exe.config', data: '<configuration/>' },
    { name: 'Release/', data: '' },
    { name: 'Release/XppVsCode.Server.exe', data: 'MZ fake server', stored: true },
]);

const write = (/** @type {string} */ file, text = '') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
};

/** An XPPConfig folder with configurations whose PackagesLocalDirectory exists (or not). */
function machine() {
    const local = path.join(tmp, 'local');
    const pld = path.join(tmp, 'PackagesLocalDirectory');
    fs.mkdirSync(path.join(pld, 'bin'), { recursive: true });
    const xpp = path.join(local, 'Microsoft', 'Dynamics365', 'XPPConfig');
    const config = (/** @type {string} */ name, /** @type {string} */ version, /** @type {object} */ json) => write(path.join(xpp, `${name}___${version}.json`), JSON.stringify(json));
    const files = {
        demoOld: config('Demo', '10.0.1.1', { FrameworkDirectory: pld }),
        demoNew: config('Demo', '10.0.2.1', { FrameworkDirectory: pld }),
        other: config('Other', '10.0.2.1', { FrameworkDirectory: pld }),
        broken: config('Broken', '10.0.2.1', { FrameworkDirectory: path.join(tmp, 'missing') }),
    };
    process.env.LOCALAPPDATA = local;
    return { local, pld, xpp, files };
}

const noRegistry = async () => undefined;
const opts = (env = {}, extra = {}) => ({ env, cwd: path.join(tmp, 'work'), readRegistry: noRegistry, ...extra });

before(() => fs.mkdirSync(tmp, { recursive: true }));
after(() => {
    process.env.LOCALAPPDATA = savedLocalAppData;
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
        fs.rmdirSync(path.dirname(tmp));
    } catch {
        // another test run still uses it
    }
});

test('plugin options: an unsubstituted ${user_config.x} or blank value counts as empty', () => {
    assert.deepEqual(launcher.pluginOptions({ FNO_STUDIO_CONFIG: '${user_config.config}', FNO_STUDIO_PROJECT: '  ', FNO_STUDIO_RULES: '"r.md"' }),
        { config: undefined, project: undefined, rules: 'r.md', packages: undefined, customFolder: undefined, xrefServer: undefined,
            xrefDatabase: undefined, allowChanges: false, sources: { rules: 'plugin option "rules"' } });
});

test('.mcp.json passes no ${user_config.*} (Claude Desktop drops such servers)', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'fno-studio', '.mcp.json'), 'utf8');
    assert.ok(!text.includes('user_config'), '.mcp.json must not reference user_config');
    const servers = JSON.parse(text).mcpServers;
    assert.deepEqual(Object.keys(servers).sort(), ['fno-cloud', 'fno-studio']);
});

test('option precedence: CLAUDE_PLUGIN_OPTION_* > FNO_STUDIO_* > Claude Code plugin settings > settings file > default', () => {
    const home = path.join(tmp, 'home-precedence');
    write(path.join(home, 'settings.json'), JSON.stringify({ config: 'FromFile', project: 'C:\\p\\file.rnrproj', rules: 'C:\\r.md', allowChanges: true, allowData: 'true' }));
    const claudeDir = path.join(tmp, 'claude-config');
    write(path.join(claudeDir, 'settings.json'), JSON.stringify({ pluginConfigs: { 'fno-studio@fno-studio': { options: { rules: 'C:\\claude-rules.md', xrefDatabase: 'XRef_C' } } } }));
    const base = { FNO_STUDIO_HOME: home, CLAUDE_CONFIG_DIR: claudeDir };

    // Settings file only (no plugin root: Claude Code's saved options are not read).
    let o = launcher.resolveOptions(base);
    assert.equal(o.config.value, 'FromFile');
    assert.equal(o.config.origin, 'settings file');
    assert.equal(o.config.from, path.join(home, 'settings.json'));
    assert.equal(o.rules.value, 'C:\\r.md');
    assert.equal(o.xrefDatabase.origin, 'default');
    assert.equal(o.allowChanges.value, 'true');
    assert.equal(o.allowData.value, 'true');
    assert.equal(launcher.pluginOptions(base).allowChanges, true);
    assert.equal(launcher.pluginOptions(base).sources.config, 'settings file "config"');

    // Claude Code's saved options beat the file when Claude Code runs the plugin.
    o = launcher.resolveOptions({ ...base, CLAUDE_PLUGIN_ROOT: 'C:\\plugin' });
    assert.equal(o.rules.value, 'C:\\claude-rules.md');
    assert.equal(o.rules.origin, 'Claude Code plugin settings');
    assert.equal(o.xrefDatabase.value, 'XRef_C');
    assert.equal(o.config.origin, 'settings file');

    // FNO_STUDIO_* (the Desktop bundles) beat both; empty and unsubstituted values fall through.
    o = launcher.resolveOptions({ ...base, CLAUDE_PLUGIN_ROOT: 'C:\\plugin', FNO_STUDIO_RULES: 'C:\\env.md', FNO_STUDIO_CONFIG: '', FNO_STUDIO_PROJECT: '${user_config.project}', FNO_STUDIO_HOST: 'claude-desktop' });
    assert.equal(o.rules.value, 'C:\\env.md');
    assert.equal(o.rules.origin, 'Claude Desktop extension');
    assert.equal(o.config.value, 'FromFile');
    assert.equal(o.project.origin, 'settings file');

    // CLAUDE_PLUGIN_OPTION_<KEY> (uppercased key, or with underscores) beats everything; false is a value too.
    o = launcher.resolveOptions({ ...base, FNO_STUDIO_RULES: 'C:\\env.md', CLAUDE_PLUGIN_OPTION_RULES: 'C:\\opt.md', CLAUDE_PLUGIN_OPTION_ALLOWCHANGES: 'false', CLAUDE_PLUGIN_OPTION_ALLOW_DATA: 'false' });
    assert.equal(o.rules.value, 'C:\\opt.md');
    assert.equal(o.rules.from, 'CLAUDE_PLUGIN_OPTION_RULES');
    assert.equal(o.allowChanges.value, 'false');
    assert.equal(o.allowChanges.from, 'CLAUDE_PLUGIN_OPTION_ALLOWCHANGES');
    assert.equal(o.allowData.from, 'CLAUDE_PLUGIN_OPTION_ALLOW_DATA');
    assert.equal(launcher.pluginOptions({ ...base, CLAUDE_PLUGIN_OPTION_ALLOWCHANGES: 'false' }).allowChanges, false);
    assert.equal(launcher.pluginOptions({ ...base, CLAUDE_PLUGIN_OPTION_ALLOWCHANGES: '' }).allowChanges, true, 'empty option: the file decides');

    // No settings file, no options: defaults (read-only, no data).
    o = launcher.resolveOptions({ FNO_STUDIO_HOME: path.join(tmp, 'nowhere') });
    assert.ok(launcher.OptionKeys.every((/** @type {string} */ k) => o[k].origin === 'default' && o[k].value === undefined));
    assert.equal(launcher.pluginOptions({ FNO_STUDIO_HOME: path.join(tmp, 'nowhere') }).allowChanges, false);
    assert.deepEqual(launcher.pluginOptionEnvNames('allowChanges'), ['CLAUDE_PLUGIN_OPTION_ALLOWCHANGES', 'CLAUDE_PLUGIN_OPTION_ALLOW_CHANGES']);
    assert.deepEqual(launcher.pluginOptionEnvNames('config'), ['CLAUDE_PLUGIN_OPTION_CONFIG']);
});

test('settings file: FNO_STUDIO_HOME, else FNO_STUDIO_CACHE, else %LOCALAPPDATA%\\fno-studio; a broken file counts as empty', () => {
    assert.equal(launcher.settingsFile({ FNO_STUDIO_HOME: 'C:\\H', FNO_STUDIO_CACHE: 'C:\\C', LOCALAPPDATA: 'C:\\L' }), path.join('C:\\H', 'settings.json'));
    assert.equal(launcher.settingsFile({ FNO_STUDIO_CACHE: 'C:\\C', LOCALAPPDATA: 'C:\\L' }), path.join('C:\\C', 'settings.json'));
    assert.equal(launcher.settingsFile({ LOCALAPPDATA: 'C:\\L' }), path.join('C:\\L', 'fno-studio', 'settings.json'));
    assert.equal(launcher.settingsFile({}), undefined);
    const home = path.join(tmp, 'home-broken');
    write(path.join(home, 'settings.json'), '{ not json');
    assert.equal(launcher.resolveOptions({ FNO_STUDIO_HOME: home }).config.origin, 'default');
    assert.throws(() => launcher.writeSettings({ FNO_STUDIO_HOME: home }, { config: 'x' }), /not a JSON object/);
    assert.throws(() => launcher.writeSettings({ FNO_STUDIO_HOME: path.join(tmp, 'home-w') }, { allowChanges: 'true' }), /can't be set here/);
});

test('status: shows each option with its origin and the settings file', async () => {
    const home = path.join(tmp, 'home-status');
    write(path.join(home, 'settings.json'), JSON.stringify({ project: 'C:\\nope\\x.rnrproj' }));
    const { result } = await launcher.statusReport({ FNO_STUDIO_HOME: home, CLAUDE_PLUGIN_OPTION_RULES: 'C:\\opt.md' }, path.join(tmp, 'work'));
    assert.equal(result.settings, path.join(home, 'settings.json'));
    assert.equal(result.options.project, 'C:\\nope\\x.rnrproj (settings file)');
    assert.equal(result.options.rules, 'C:\\opt.md (plugin option CLAUDE_PLUGIN_OPTION_RULES)');
    assert.equal(result.options.allowChanges, 'false (default)');
    assert.match(result.project.error, /settings file "project" is not an existing \.rnrproj/);
});

test('allowChanges: off unless set to true; read-only adds --read-only to the server arguments', async () => {
    for (const value of [undefined, '', '${user_config.allowChanges}', 'false', '0', 'no']) {
        assert.equal(launcher.pluginOptions({ FNO_STUDIO_ALLOW_CHANGES: value }).allowChanges, false, String(value));
    }
    for (const value of ['true', 'TRUE', '1', 'yes']) {
        assert.equal(launcher.pluginOptions({ FNO_STUDIO_ALLOW_CHANGES: value }).allowChanges, true, value);
    }
    const { files } = machine();
    const base = { readRegistry: noRegistry };
    const readOnly = await launcher.resolveAll(launcher.pluginOptions({ FNO_STUDIO_CONFIG: files.demoNew }), opts({}, base));
    assert.equal(readOnly.readOnly, true);
    assert.equal(launcher.serverArgs(readOnly).at(-1), '--read-only');
    const changes = await launcher.resolveAll(launcher.pluginOptions({ FNO_STUDIO_CONFIG: files.demoNew, FNO_STUDIO_ALLOW_CHANGES: 'true' }), opts({}, base));
    assert.ok(!launcher.serverArgs(changes).includes('--read-only'));
    assert.equal(launcher.supportsReadOnly('0.23.1'), false);
    assert.equal(launcher.supportsReadOnly('0.23.2'), true);
    assert.equal(launcher.supportsReadOnly(undefined), undefined);
});

/** A PackagesLocalDirectory under a UDE-style version folder, with the assembly folders mode checks for. */
function packagesFolder() {
    const pld = path.join(tmp, 'Dynamics365', '10.0.9.1', 'PackagesLocalDirectory');
    write(path.join(pld, 'bin', 'Microsoft.Dynamics.AX.Metadata.dll'), 'MZ');
    const custom = path.join(tmp, 'CustomMetadata');
    fs.mkdirSync(custom, { recursive: true });
    return { pld, custom };
}

test('folders mode: writes its own XPPConfig-format file with every template member, stable and idempotent', async () => {
    const { pld, custom } = packagesFolder();
    const configs = path.join(tmp, 'configs');
    fs.rmSync(configs, { recursive: true, force: true });
    const first = await launcher.writeFoldersConfig({ packages: pld, customFolder: custom, xrefDatabase: 'XRef_demo' }, configs, tmp);
    assert.equal(first.written, true);
    assert.equal(path.dirname(first.file), configs);
    assert.match(path.basename(first.file), /^folders-[0-9a-f]{10}___10\.0\.9\.1\.json$/);
    const json = JSON.parse(fs.readFileSync(first.file, 'utf8'));
    assert.ok(Object.keys(launcher.TemplateDefaults).length >= 20);
    for (const key of [...Object.keys(launcher.TemplateDefaults), 'AosWebsiteName', 'AudienceUri', 'DatabaseServer', 'DefaultModelForNewProjects',
        'EnableOfflineAuthentication', 'WebRoleDeploymentFolder']) {
        assert.ok(key in json, key);
    }
    assert.deepEqual(json.ReferencePackagesPaths, [pld]);
    assert.equal(json.FrameworkDirectory, pld);
    assert.equal(json.ModelStoreFolder, custom);
    assert.equal(json.DebugSourceFolder, custom);
    assert.equal(json.CrossReferencesDbServerName, '(LocalDB)\\MSSQLLocalDB');
    assert.equal(json.CrossReferencesDatabaseName, 'XRef_demo');
    assert.equal(json.RuntimePackagesDirectory, undefined);
    const again = await launcher.writeFoldersConfig({ packages: path.dirname(pld), customFolder: custom, xrefDatabase: 'XRef_demo' }, configs, tmp);
    assert.deepEqual(again, { file: first.file, written: false });

    const bare = await launcher.writeFoldersConfig({ packages: pld }, configs, tmp);
    assert.notEqual(bare.file, first.file);
    const bareJson = JSON.parse(fs.readFileSync(bare.file, 'utf8'));
    assert.equal(bareJson.ModelStoreFolder, undefined);
    assert.equal(bareJson.CrossReferencesDatabaseName, undefined);
});

test('folders mode: missing or wrong folders and unsafe cross-reference names are refused', () => {
    const { pld, custom } = packagesFolder();
    assert.throws(() => launcher.checkFolders({ packages: path.join(tmp, 'nope') }, tmp), /does not exist/);
    assert.throws(() => launcher.checkFolders({ packages: custom }, tmp), /not a PackagesLocalDirectory/);
    assert.throws(() => launcher.checkFolders({ packages: pld, customFolder: path.join(tmp, 'nope') }, tmp), /custom metadata folder does not exist/);
    assert.throws(() => launcher.checkFolders({ packages: pld, xrefServer: 'srv' }, tmp), /needs the cross-reference database/);
    assert.throws(() => launcher.checkFolders({ packages: pld, xrefDatabase: 'x]; DROP DATABASE y' }, tmp), /Not a database name/);
    assert.throws(() => launcher.checkFolders({ packages: pld, xrefServer: "srv';--", xrefDatabase: 'db' }, tmp), /Not a SQL Server name/);
    assert.equal(launcher.checkFolders({ packages: pld, xrefServer: '.\\SQLEXPRESS', xrefDatabase: 'db' }, tmp).xrefServer, '.\\SQLEXPRESS');
    assert.equal(launcher.expandEnv('%FNO_TEST_ROOT%\\x', { FNO_TEST_ROOT: 'C:\\r' }), 'C:\\r\\x');
    assert.equal(launcher.expandEnv('%NOT_SET_ANYWHERE%\\x', {}), '%NOT_SET_ANYWHERE%\\x');
});

test('config resolution: option "config", then folders, then the plugin\'s active environment, then XPP_CONFIG, then the registry; a hint names both ways', async () => {
    const { files } = machine();
    const { pld, custom } = packagesFolder();
    const registry = async (/** @type {string} */ name) => name === 'CurrentMetadataConfig' ? files.other : undefined;
    const configsFolder = path.join(tmp, 'configs');
    const pluginStateFile = path.join(tmp, 'state', 'environments.json');
    fs.rmSync(path.dirname(pluginStateFile), { recursive: true, force: true });
    const o = (/** @type {object} */ env = {}) => opts(env, { readRegistry: registry, configsFolder, pluginStateFile });

    let r = await launcher.resolveConfig({ config: files.demoOld, packages: pld }, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.configFile, files.demoOld);
    r = await launcher.resolveConfig({ packages: pld, customFolder: custom }, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.source, 'folders (plugin options)');
    assert.equal(path.dirname(r.configFile), configsFolder);
    assert.equal(r.frameworkDirectory, pld);
    assert.equal(r.applicationVersion, '10.0.9.1');
    r = await launcher.resolveConfig({}, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.source, 'XPP_CONFIG');
    // The environment fno-cloud made active wins over XPP_CONFIG and the registry, but not over the option or the folders.
    write(pluginStateFile, JSON.stringify({ active: files.demoOld, environments: {} }));
    r = await launcher.resolveConfig({}, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.configFile, files.demoOld);
    assert.equal(r.source, launcher.PluginActiveSource);
    r = await launcher.resolveConfig({ packages: pld }, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.source, 'folders (plugin options)');
    write(pluginStateFile, JSON.stringify({ active: path.join(tmp, 'gone.json'), environments: {} }));
    r = await launcher.resolveConfig({}, o({ XPP_CONFIG: files.demoNew }));
    assert.equal(r.source, 'XPP_CONFIG', 'a missing active configuration is skipped');
    fs.rmSync(pluginStateFile);
    r = await launcher.resolveConfig({}, o());
    assert.equal(r.source, 'registry CurrentMetadataConfig');

    await assert.rejects(launcher.resolveConfig({ customFolder: custom }, o()), /need the PackagesLocalDirectory option/);
    await assert.rejects(launcher.resolveConfig({}, opts({}, { configsFolder })), (/** @type {any} */ err) =>
        /Two ways/.test(err.hint) && /xpp_connect_environment/.test(err.hint) && /PackagesLocalDirectory/.test(err.hint));
    // Never Microsoft's XPPConfig folder.
    assert.ok(!fs.readdirSync(path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Dynamics365', 'XPPConfig')).some(f => f.startsWith('folders-')));
});

test('Claude Desktop: no project search and no workspace unless a project is named', async () => {
    const { files } = machine();
    const work = path.join(tmp, 'desk');
    const project = write(path.join(work, 'sub', 'P.rnrproj'));
    const desk = (/** @type {object} */ env = {}) => opts(env, { cwd: work, desktop: true });
    let r = await launcher.resolveAll({ config: files.demoNew }, desk());
    assert.equal(r.project, undefined);
    assert.equal(r.workspace, undefined);
    assert.ok(!launcher.serverArgs(r).includes('--workspace'));
    r = await launcher.resolveAll({ config: files.demoNew, project }, desk());
    assert.equal(r.workspace, path.dirname(project));
    assert.equal(launcher.discoveryOptions({ FNO_STUDIO_HOST: 'claude-desktop', LOCALAPPDATA: 'C:\\L' }).desktop, true);
    assert.equal(launcher.discoveryOptions({ LOCALAPPDATA: 'C:\\L' }).configsFolder, path.join('C:\\L', 'fno-studio', 'configs'));
    assert.equal(launcher.discoveryOptions({ LOCALAPPDATA: 'C:\\L' }).pluginStateFile, path.join('C:\\L', 'fno-studio', 'configs', 'environments.json'));
    assert.equal(launcher.isFoldersOnly({ packages: 'C:\\PLD' }), true);
    assert.equal(launcher.isFoldersOnly({ packages: 'C:\\PLD', config: 'x.json' }), false);
    assert.equal(launcher.isFoldersOnly({ packages: '${user_config.packagesFolder}' }), false);
});

test('config: plugin option, then XPP_CONFIG, then the registry; names resolve to the newest version', async () => {
    const { files } = machine();
    const registry = async (/** @type {string} */ name) => name === 'CurrentMetadataConfig' ? files.other : undefined;

    let r = await launcher.resolveConfig({ config: 'Demo' }, opts({ XPP_CONFIG: files.other }, { readRegistry: registry }));
    assert.equal(r.configFile, files.demoNew);
    assert.equal(r.source, 'plugin option "config"');
    assert.equal(r.applicationVersion, '10.0.2.1');

    r = await launcher.resolveConfig({}, opts({ XPP_CONFIG: 'Demo___10.0.1.1.json' }, { readRegistry: registry }));
    assert.equal(r.configFile, files.demoOld);
    assert.equal(r.source, 'XPP_CONFIG');

    r = await launcher.resolveConfig({}, opts({}, { readRegistry: registry }));
    assert.equal(r.configFile, files.other);
    assert.equal(r.source, 'registry CurrentMetadataConfig');
});

test('config: missing, unknown or without PackagesLocalDirectory fails with a hint', async () => {
    const { files } = machine();
    await assert.rejects(launcher.resolveConfig({}, opts()), (/** @type {any} */ err) => err.name === 'LauncherError' && /No D365FO metadata configuration/.test(err.message)
        && /XPP_CONFIG/.test(err.hint) && /Demo___10\.0\.2\.1/.test(err.hint));
    await assert.rejects(launcher.resolveConfig({ config: 'Nope' }, opts()), /No configuration named "Nope"/);
    await assert.rejects(launcher.resolveConfig({ config: files.broken }, opts()), /missing PackagesLocalDirectory/);
    await assert.rejects(launcher.resolveConfig({}, opts({ XPP_CONFIG: path.join(tmp, 'none.json') })), /does not exist/);
    // A registry value that isn't an existing JSON file (cloud-hosted: DefaultConfig.xml) is skipped.
    await assert.rejects(launcher.resolveConfig({}, opts({}, { readRegistry: async () => 'C:\\x\\DefaultConfig.xml' })), /No D365FO/);
});

test('project: option, XPP_PROJECT, else the shallowest *.rnrproj, skipping hidden and output folders', () => {
    const work = path.join(tmp, 'work');
    fs.rmSync(work, { recursive: true, force: true });
    write(path.join(work, '.git', 'A.rnrproj'));
    write(path.join(work, 'node_modules', 'B.rnrproj'));
    write(path.join(work, 'bin', 'C.rnrproj'));
    const deep = write(path.join(work, 'src', 'x', 'Deep.rnrproj'));
    const shallow = write(path.join(work, 'src', 'Shallow.rnrproj'));
    write(path.join(work, 'a', 'b', 'c', 'd', 'e', 'f', 'TooDeep.rnrproj'));

    assert.deepEqual(launcher.resolveProject({}, opts()), { file: shallow, source: `found under ${work}` });
    assert.deepEqual(launcher.findProjects(work, 10), [shallow, deep]);
    assert.equal(launcher.resolveProject({}, opts({ XPP_PROJECT: deep })).source, 'XPP_PROJECT');
    assert.equal(launcher.resolveProject({ project: 'src/x/Deep.rnrproj' }, opts({ XPP_PROJECT: shallow })).file, deep);
    assert.equal(launcher.resolveProject({}, opts({ CLAUDE_PROJECT_DIR: path.join(work, 'src', 'x') })).file, deep);
    assert.throws(() => launcher.resolveProject({ project: 'missing.rnrproj' }, opts()), /not an existing \.rnrproj/);
    assert.throws(() => launcher.resolveProject({}, opts({ XPP_PROJECT: path.join(work, 'src') })), /not an existing \.rnrproj/);
    assert.equal(launcher.resolveProject({}, opts({ CLAUDE_PROJECT_DIR: path.join(work, 'a') })), undefined);
});

test('rules: option, else .xpp/agent-rules.md in the project folder', () => {
    const work = path.join(tmp, 'rules');
    assert.equal(launcher.resolveRules({}, opts({ CLAUDE_PROJECT_DIR: work })), undefined);
    const file = write(path.join(work, '.xpp', 'agent-rules.md'), '# rules');
    assert.equal(launcher.resolveRules({}, opts({ CLAUDE_PROJECT_DIR: work })).file, file);
    assert.throws(() => launcher.resolveRules({ rules: 'nope.md' }, opts({ CLAUDE_PROJECT_DIR: work })), /does not exist/);
});

test('server arguments: full tool list, workspace, read-only, never --allow-data', () => {
    const args = launcher.serverArgs({
        projectDir: 'C:\\w', config: { configFile: 'C:\\c.json', source: 's', frameworkDirectory: 'C:\\p' },
        project: { file: 'C:\\w\\P.rnrproj', source: 's' }, rules: { file: 'C:\\w\\r.md', source: 's' }, workspace: 'C:\\w', readOnly: true,
    });
    assert.deepEqual(args, ['--config', 'C:\\c.json', '--project', 'C:\\w\\P.rnrproj', '--rules', 'C:\\w\\r.md',
        '--workspace', 'C:\\w', '--activity-log', '--tool-list', 'full', '--read-only']);
    assert.ok(!args.includes('--allow-data'));
});

test('manifest: the shipped one is valid; other hosts, versions or hashes are refused', () => {
    const shipped = launcher.loadManifest(path.join(__dirname, '..', 'plugins', 'fno-studio', 'server-manifest.json'));
    assert.match(shipped.sha256, /^[0-9a-f]{64}$/);
    assert.equal(shipped.url, `https://github.com/nazmolla/xpp-vscode/releases/download/v${shipped.version}/${shipped.file}`);
    const good = { version: '1.2.3', file: 'f.zip', exe: 'a.exe', sha256: 'a'.repeat(64), url: 'https://github.com/nazmolla/xpp-vscode/releases/download/v1.2.3/f.zip' };
    assert.doesNotThrow(() => launcher.checkManifest(good));
    assert.throws(() => launcher.checkManifest({ ...good, url: 'https://evil.example/v1.2.3/f.zip' }), /url must be/);
    assert.throws(() => launcher.checkManifest({ ...good, url: good.url.replace('v1.2.3', 'v9.9.9') }), /url must be/);
    assert.throws(() => launcher.checkManifest({ ...good, sha256: 'xyz' }), /sha256/);
    assert.throws(() => launcher.checkManifest({ ...good, file: '../f.zip' }), /file must be/);
});

test('install: a matching archive is extracted into the cache; a SHA-256 mismatch installs nothing', () => {
    const root = path.join(tmp, 'cache1');
    const zip = serverZip();
    const manifest = manifestFor(zip);

    const tampered = Buffer.from(zip);
    tampered[40] ^= 0xff;
    assert.throws(() => launcher.installServer(tampered, manifest, root), (/** @type {any} */ err) => /SHA-256 .* does not match/.test(err.message));
    assert.equal(fs.existsSync(launcher.serverFolder(root, manifest.version)), false);
    assert.equal(launcher.cachedServer(root, manifest), undefined);

    const exe = launcher.installServer(zip, manifest, root);
    assert.equal(exe, path.join(root, 'server', '1.2.3', 'XppVsCode.Server.exe'));
    assert.equal(fs.readFileSync(exe, 'utf8'), 'MZ fake server');
    assert.equal(launcher.cachedServer(root, manifest), exe);
    assert.deepEqual(fs.readdirSync(path.join(root, 'server')), ['1.2.3']);
    // A cache entry from another archive is not trusted.
    assert.equal(launcher.cachedServer(root, { ...manifest, sha256: 'b'.repeat(64) }), undefined);
});

test('install: zip slip and unsafe entries are refused before anything is written', () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '..\\evil.txt', 'C:/evil.txt', '/evil.txt', 'a/b:stream', 'con./x']) {
        const root = path.join(tmp, 'slip');
        const zip = makeZip([{ name: 'XppVsCode.Server.exe', data: 'MZ' }, { name, data: 'evil' }]);
        assert.throws(() => launcher.installServer(zip, manifestFor(zip), root), /Refused archive entry/, name);
        assert.equal(fs.existsSync(path.join(tmp, 'evil.txt')), false);
        assert.equal(fs.existsSync(path.join(root, 'server', '1.2.3')), false);
        assert.deepEqual(fs.existsSync(path.join(root, 'server')) ? fs.readdirSync(path.join(root, 'server')) : [], [], 'no staging folder left');
    }
    assert.equal(launcher.safeEntryPath('Release/XppVsCode.Server.exe'), path.join('Release', 'XppVsCode.Server.exe'));
});

test('zip: corrupt data and archives without the server are refused', () => {
    assert.throws(() => launcher.readZip(makeZip([{ name: 'a.txt', data: 'abc', crc: 1 }])), /CRC/);
    assert.throws(() => launcher.readZip(Buffer.from('not a zip')), /Not a zip/);
    const zip = makeZip([{ name: 'other.exe', data: 'MZ' }]);
    assert.throws(() => launcher.installServer(zip, manifestFor(zip), path.join(tmp, 'noexe')), /has no XppVsCode\.Server\.exe/);
});

test('ensureServer: downloads once, verifies, then uses the cache; XPP_SERVER_EXE wins', async () => {
    const root = path.join(tmp, 'cache2');
    const zip = serverZip();
    const manifest = manifestFor(zip, '2.0.0');
    let calls = 0;
    const fetch = async (/** @type {string} */ url) => {
        calls++;
        assert.equal(url, manifest.url);
        return { ok: true, status: 200, statusText: 'OK', url: 'https://objects.example/x', headers: { get: () => String(zip.length) }, arrayBuffer: async () => zip };
    };
    /** @type {string[]} */
    const logs = [];
    const env = { FNO_STUDIO_CACHE: root };
    const first = await launcher.ensureServer(manifest, env, (/** @type {string} */ m) => logs.push(m), fetch);
    assert.equal(first.source, 'downloaded');
    const second = await launcher.ensureServer(manifest, env, (/** @type {string} */ m) => logs.push(m), fetch);
    assert.equal(second.source, 'cache');
    assert.equal(second.exe, first.exe);
    assert.equal(calls, 1);
    assert.ok(logs.some(l => /verified \(SHA-256\)/.test(l)));

    const own = await launcher.ensureServer(manifest, { ...env, XPP_SERVER_EXE: first.exe }, () => { }, fetch);
    assert.deepEqual([own.source, calls], ['XPP_SERVER_EXE', 1]);
    await assert.rejects(launcher.ensureServer(manifest, { XPP_SERVER_EXE: path.join(tmp, 'none.exe') }, () => { }, fetch), /does not exist/);

    const bad = async () => ({ ok: true, status: 200, statusText: 'OK', url: 'https://x', headers: { get: () => null }, arrayBuffer: async () => Buffer.from('evil') });
    await assert.rejects(launcher.ensureServer(manifestFor(zip, '3.0.0'), env, () => { }, bad), /SHA-256/);
    assert.equal(fs.existsSync(path.join(root, 'server', '3.0.0')), false);
});

test('download: HTTPS only, HTTP errors and size limit reported', async () => {
    await assert.rejects(launcher.download('http://github.com/x.zip'), /non-HTTPS/);
    const res = (/** @type {object} */ o) => async () => ({ ok: true, status: 200, statusText: 'OK', url: 'https://x', headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(10), ...o });
    await assert.rejects(launcher.download('https://x/y.zip', { fetch: res({ ok: false, status: 404, statusText: 'Not Found' }) }), /HTTP 404/);
    await assert.rejects(launcher.download('https://x/y.zip', { fetch: res({ url: 'http://x/y.zip' }) }), /non-HTTPS/);
    await assert.rejects(launcher.download('https://x/y.zip', { fetch: res({}), maxBytes: 5 }), /limit 5/);
});

test('pruneServers keeps the current and one previous version', () => {
    const root = path.join(tmp, 'prune');
    for (const v of ['1.0.0', '1.1.0', '1.10.0', '2.0.0']) fs.mkdirSync(path.join(root, 'server', v), { recursive: true });
    launcher.pruneServers(root, '2.0.0');
    assert.deepEqual(fs.readdirSync(path.join(root, 'server')).sort(), ['1.10.0', '2.0.0']);
});

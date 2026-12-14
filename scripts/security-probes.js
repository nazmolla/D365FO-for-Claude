// Runs F&O Studio's security probes (upstream/xpp-vscode/scripts/security-probes.js) against the server started
// through the plugin's launcher, the way Claude Code starts it. The probe script is used unchanged except for the
// line that starts the server. Usage: node scripts/security-probes.js [--config <XPPConfig json>] [--model testcust]
// (the configuration comes from --config or XPP_TEST_CONFIG, as in xpp-vscode).
'use strict';
const fs = require('fs');
const Module = require('module');
const path = require('path');

const root = path.resolve(__dirname, '..');
const probes = path.join(root, 'upstream', 'xpp-vscode', 'scripts', 'security-probes.js');
const launcher = path.join(root, 'plugins', 'fno-studio', 'launcher', 'launcher.js');
const original = "const child = spawn(path.resolve(__dirname, '..', 'server', 'bin', 'XppVsCode.Server.exe'), ['--config', config], { windowsHide: true });";

const source = fs.readFileSync(probes, 'utf8').replace(/\r\n/g, '\n');
if (!source.includes(original)) {
    console.error('upstream security-probes.js no longer starts the server the expected way: update scripts/security-probes.js.');
    process.exit(2);
}
if (/org2f1d2adc/i.test(process.argv.join(' ') + (process.env.XPP_TEST_CONFIG ?? ''))) {
    console.error('Refused: tests never use the org2f1d2adc configuration.');
    process.exit(2);
}
const patched = source.replace(original,
    `const child = spawn(process.execPath, [${JSON.stringify(launcher)}, 'serve'], { windowsHide: true, `
    + `env: { ...process.env, XPP_CONFIG: config, XPP_PROJECT: '', XPP_SERVER_EXE: '', FNO_STUDIO_PACKAGES: '', FNO_STUDIO_CONFIG: '', `
    // The probes test the write defenses (ownership, traversal, scope), so changes are allowed; e2e.js covers read-only.
    + `FNO_STUDIO_ALLOW_CHANGES: 'true', CLAUDE_PROJECT_DIR: ${JSON.stringify(path.join(root, '.scratch'))}, `
    // Never the user's settings file (it comes before XPP_CONFIG); the server cache stays where it is.
    + `FNO_STUDIO_HOME: ${JSON.stringify(path.join(root, '.scratch', 'probes-home'))}, `
    + `FNO_STUDIO_CACHE: ${JSON.stringify(process.env.FNO_STUDIO_CACHE || path.join(process.env.LOCALAPPDATA || '', 'fno-studio'))} } });\n`
    + "child.stderr.on('data', d => { if (/^\\[fno-studio\\]/m.test(String(d))) process.stderr.write(String(d)); });");

// The environment fno-cloud made active comes before XPP_CONFIG: never let it replace the test configuration.
const stateFile = path.join(process.env.FNO_STUDIO_CACHE || path.join(process.env.LOCALAPPDATA || '', 'fno-studio'), 'configs', 'environments.json');
if (fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).active) {
    console.error(`Refused: ${stateFile} names an active environment, which would replace the test configuration (set FNO_STUDIO_CACHE to an empty folder).`);
    process.exit(2);
}
fs.mkdirSync(path.join(root, '.scratch'), { recursive: true });
/** @type {any} */
const m = new Module(probes, module);
m.filename = probes;
m.paths = /** @type {any} */ (Module)._nodeModulePaths(path.dirname(probes));
m._compile(patched, probes);

'use strict';
// The SessionStart prerequisite hook: plain PowerShell, read-only, always exits 0 and tells Claude what is missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const plugin = path.join(__dirname, '..', 'plugins', 'fno-studio');
const script = path.join(plugin, 'hooks', 'prereqs.ps1');
const windows = process.platform === 'win32';
const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** @param {string[]} extraPath @param {(home: string) => void} [setup] */
function run(extraPath, setup) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fno-prereqs-'));
    try {
        setup?.(home);
        const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
        const env = {
            SystemRoot: process.env.SystemRoot, ProgramFiles: process.env.ProgramFiles, PATHEXT: process.env.PATHEXT,
            'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
            PATH: [...extraPath, system, path.dirname(powershell)].join(path.delimiter),
            USERPROFILE: home, LOCALAPPDATA: home, FNO_STUDIO_HOME: home,
        };
        const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
            { env, encoding: 'utf8', timeout: 60_000 });
        return { status: result.status, out: result.stdout };
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
}

test('the plugin registers the prerequisite check as a SessionStart command hook without Node.js', () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf8'));
    const [entry] = hooks.hooks.SessionStart;
    assert.equal(entry.matcher, 'startup');
    assert.match(entry.hooks[0].command, /^powershell\.exe .*-File "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/prereqs\.ps1"$/);
    assert.ok(fs.existsSync(script));
});

test('a machine without Node.js or the Azure CLI gets required items, install hints and consent rules', { skip: !windows }, () => {
    const { status, out } = run([]);
    assert.equal(status, 0);
    assert.match(out, /REQUIRED, missing:\r?\n- Node\.js 20 or later \(not found on PATH\)/);
    assert.match(out, /- Azure CLI .*Install: (winget install --id Microsoft\.AzureCLI|download and run the installer from https:\/\/aka\.ms\/installazurecliwindows)/);
    assert.match(out, /Install only after the user explicitly agrees/);
    assert.match(out, /Never run az login or handle credentials/);
});

test('Node.js 20+ and a signed-in Azure CLI are not reported as missing', { skip: !windows }, () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fno-prereqs-bin-'));
    try {
        fs.writeFileSync(path.join(bin, 'az.cmd'), '@echo off\r\n');
        const { status, out } = run([path.dirname(process.execPath), bin], (/** @type {string} */ home) => {
            fs.mkdirSync(path.join(home, '.azure'));
            fs.writeFileSync(path.join(home, '.azure', 'azureProfile.json'), '\uFEFF{"subscriptions":[{"id":"x"}]}');
        });
        assert.equal(status, 0);
        assert.doesNotMatch(out, /Node\.js 20 or later/);
        assert.doesNotMatch(out, /Azure CLI \(|not signed in/);
    } finally {
        fs.rmSync(bin, { recursive: true, force: true });
    }
});

import { readFileSync, statSync } from 'fs';
import * as path from 'path';
import { listConfigurations } from '../../upstream/xpp-vscode/core/src/environment/discovery';
import { xppConfigFolder } from '../launcher/discovery';
import { checkFolders, DatabaseName, expandEnv, ServerName } from '../launcher/folders';
import { PathOptionKey, PathOptionKeys, readSettings, resolveOptions, settingsFile, UserOnlyKeys, writeSettings } from '../shared/options';
import { CloudError, invalid } from './errors';

/** What fno_configure tells the model after a change: the metadata server reads the settings only when it starts. */
export const RestartNote = 'The fno-studio metadata server reads these settings when it starts: tell the user to quit and reopen Claude Desktop '
    + '(or start a new Claude Code session, or restart the server with /mcp). fno-cloud uses them from its next call.';

const isFile = (file: string) => {
    try {
        return statSync(file).isFile();
    } catch {
        return false;
    }
};
const isDirectory = (dir: string) => {
    try {
        return statSync(dir).isDirectory();
    } catch {
        return false;
    }
};

/** The JSON a user puts in the settings file to turn on changes and business data themselves. */
export function userOnlyHint(env: NodeJS.ProcessEnv): string {
    const file = settingsFile(env) ?? '%LOCALAPPDATA%\\fno-studio\\settings.json';
    return `Only the user turns these on: they open ${file} in an editor and add "allowChanges": true and/or "allowData": true to the JSON `
        + `object, for example {"allowChanges": true, "allowData": true} (keep the other entries), save it, then quit and reopen Claude Desktop. `
        + 'In Claude Code the plugin options dialog (/plugin, then the plugin\'s options) does the same. Never edit that file for them.';
}

/** An absolute local path after %VAR% expansion; refuses relative paths, control characters and UNC/device paths. */
function absolutePath(key: string, value: string, env: NodeJS.ProcessEnv): string {
    const expanded = expandEnv(value, env);
    if (/[\u0000-\u001f]/.test(expanded)) throw invalid(`${key}: control characters are not allowed.`);
    if (/^[\\/]{2}/.test(expanded)) throw invalid(`${key}: network and device paths (\\\\server\\...) are not allowed; give a local folder.`);
    if (!path.isAbsolute(expanded)) throw invalid(`${key}: give an absolute path (C:\\...), not "${value}".`);
    return path.resolve(expanded);
}

/** Checks one value; returns what is stored (an absolute path, a configuration name, a SQL name). */
async function checkValue(key: PathOptionKey, value: string, env: NodeJS.ProcessEnv): Promise<string> {
    switch (key) {
        case 'config': {
            if (!/[\\/]/.test(value)) {
                if (/\.json$/i.test(value)) {
                    const file = path.join(xppConfigFolder(), value);
                    if (!isFile(file)) throw invalid(`config: no configuration file ${value} in ${xppConfigFolder()}.`);
                    return value;
                }
                const names = await listConfigurations().catch(() => []);
                if (!names.some(c => c.name.toLowerCase() === value.toLowerCase())) {
                    throw invalid(`config: no configuration named "${value}" in ${xppConfigFolder()}. Known: ${names.slice(0, 10).map(c => c.name).join(', ') || 'none'}.`);
                }
                return value;
            }
            const file = absolutePath(key, value, env);
            if (!/\.json$/i.test(file) || !isFile(file)) throw invalid(`config: not an existing configuration (.json) file: ${file}`);
            let framework = '';
            try {
                framework = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.FrameworkDirectory ?? '';
            } catch {
                throw invalid(`config: ${file} is not readable JSON.`);
            }
            if (typeof framework !== 'string' || !framework || !isDirectory(path.join(framework, 'bin'))) {
                throw invalid(`config: ${file} points to a missing PackagesLocalDirectory ("${framework}").`);
            }
            return file;
        }
        case 'project': {
            const file = absolutePath(key, value, env);
            if (!/\.rnrproj$/i.test(file) || !isFile(file)) throw invalid(`project: not an existing .rnrproj file: ${file}`);
            return file;
        }
        case 'rules': {
            const file = absolutePath(key, value, env);
            if (!isFile(file)) throw invalid(`rules: the file does not exist: ${file}`);
            return file;
        }
        case 'packagesFolder': {
            const folder = absolutePath(key, value, env);
            try {
                return checkFolders({ packages: folder }, folder).packages;
            } catch (err) {
                throw invalid(`packagesFolder: ${(err as Error).message}`);
            }
        }
        case 'customFolder': {
            const folder = absolutePath(key, value, env);
            if (!isDirectory(folder)) throw invalid(`customFolder: the folder does not exist: ${folder}`);
            return folder;
        }
        case 'xrefServer':
            if (!ServerName.test(value)) throw invalid(`xrefServer: not a SQL Server name: "${value}".`);
            return value;
        case 'xrefDatabase':
            if (!DatabaseName.test(value)) throw invalid(`xrefDatabase: not a database name: "${value}" (letters, digits, _ . - only).`);
            return value;
    }
}

/**
 * fno_configure: checks the given path options and saves them in the F&O Studio settings file. Refuses allowChanges and
 * allowData (the user's own decision) and unknown keys; an empty string clears a value.
 */
export async function configure(env: NodeJS.ProcessEnv, args: Record<string, unknown>): Promise<string> {
    const userOnly = UserOnlyKeys.filter(k => k in args);
    if (userOnly.length) {
        throw new CloudError('REFUSED', `${userOnly.join(' and ')} can't be set by Claude: turning on changes or business data is the user's own decision. Nothing was saved.`,
            userOnlyHint(env));
    }
    const unknown = Object.keys(args).filter(k => !(PathOptionKeys as readonly string[]).includes(k));
    if (unknown.length) throw invalid(`unknown setting ${unknown.map(k => `"${k}"`).join(', ')}; settable: ${PathOptionKeys.join(', ')}.`);
    const given = PathOptionKeys.filter(k => args[k] !== undefined);
    if (!given.length) throw invalid(`give at least one of ${PathOptionKeys.join(', ')} (an empty string clears it).`);
    const changes: Partial<Record<PathOptionKey, string>> = {};
    for (const key of given) {
        const raw = args[key];
        if (typeof raw !== 'string') throw invalid(`${key} must be a string.`);
        const value = raw.trim().replace(/^"(.*)"$/, '$1').trim();
        if (value.length > 1024) throw invalid(`${key} is longer than 1024 characters.`);
        changes[key] = value ? await checkValue(key, value, env) : '';
    }
    const before = readSettings(env);
    const merged = { ...before, ...changes } as Record<string, unknown>;
    const has = (k: string) => typeof merged[k] === 'string' && !!merged[k];
    if ((has('customFolder') || has('xrefServer') || has('xrefDatabase')) && !has('packagesFolder') && !resolveOptions(env).packagesFolder.value) {
        throw invalid('customFolder, xrefServer and xrefDatabase belong to folders mode: set packagesFolder too.');
    }
    if (has('xrefServer') && !has('xrefDatabase')) {
        throw invalid('xrefServer needs xrefDatabase too (the cross-reference database name).');
    }
    const file = writeSettings(env, changes);
    const lines = [`Saved in ${file}:`];
    for (const key of given) {
        const old = typeof before[key] === 'string' && before[key] ? before[key] : '(empty)';
        lines.push(`  ${key}: ${old} -> ${changes[key] || '(empty)'}`);
    }
    const after = resolveOptions(env);
    const shadowed = given.filter(k => after[k].origin !== 'settings file' && after[k].origin !== 'default');
    if (shadowed.length) {
        lines.push(`Note: ${shadowed.map(k => `${k} (${after[k].origin}${after[k].from ? ` ${after[k].from}` : ''})`).join(', ')} `
            + 'is set by a plugin option, which takes precedence over the settings file; the saved value applies once that option is cleared.');
    }
    if (has('config') && has('packagesFolder')) {
        lines.push('Note: config and packagesFolder are both set; config wins (folders mode needs config empty).');
    }
    lines.push(`NEXT: ${RestartNote}`);
    return lines.join('\n');
}

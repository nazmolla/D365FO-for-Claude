import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { DiscoveryOptions, pluginOptions, projectDirectory, Resolved, resolveConfig, resolveProject, resolveRules } from './discovery';
import { cacheRoot, cachedServer, loadManifest, ServerManifest } from './install';
import { LauncherError } from './log';
import { isDesktopHost } from '../shared/mode';
import { OptionKeys, resolveOptions, settingsFile } from '../shared/options';

/** The plugin root (or a Claude Desktop bundle's root): the launcher and fno-cloud bundles live one folder below it. */
export const pluginRoot = () => path.resolve(__dirname, '..');
export const manifestFile = () => path.join(pluginRoot(), 'server-manifest.json');

export function discoveryOptions(env: NodeJS.ProcessEnv, cwd = process.cwd()): DiscoveryOptions {
    let fnoStudio: string | undefined;
    try {
        fnoStudio = cacheRoot(env);
    } catch {
        fnoStudio = undefined;
    }
    return {
        env, cwd,
        localConfigFolder: fnoStudio && path.join(fnoStudio, 'config'),
        configsFolder: fnoStudio && path.join(fnoStudio, 'configs'),
        pluginStateFile: fnoStudio && path.join(fnoStudio, 'configs', 'environments.json'),
        desktop: isDesktopHost(env),
    };
}

/** The plugin's version (Claude Code / Claude Desktop plugin: plugin.json), or the bundle's (Claude Desktop .mcpb: manifest.json). */
export function pluginVersion(): string | undefined {
    for (const file of [path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), path.join(pluginRoot(), 'manifest.json')]) {
        try {
            return JSON.parse(readFileSync(file, 'utf8')).version;
        } catch {
            // next
        }
    }
    return undefined;
}

const lastStartFile = (env: NodeJS.ProcessEnv) => path.join(cacheRoot(env), 'last-start.json');

/** What the metadata MCP server last started with; fno_status and `launcher.js status` show it next to their own resolution. */
export function recordStart(env: NodeJS.ProcessEnv, resolved: Resolved, exe: string, version?: string): void {
    try {
        mkdirSync(cacheRoot(env), { recursive: true });
        writeFileSync(lastStartFile(env), JSON.stringify({
            time: new Date().toISOString(), projectDir: resolved.projectDir, config: resolved.config.configFile, configSource: resolved.config.source,
            project: resolved.project?.file, rules: resolved.rules?.file, server: exe, serverVersion: version, readOnly: resolved.readOnly,
        }, null, 2));
    } catch {
        // informational only
    }
}

function lastStart(env: NodeJS.ProcessEnv): unknown {
    try {
        return JSON.parse(readFileSync(lastStartFile(env), 'utf8'));
    } catch {
        return undefined;
    }
}

function serverStatus(manifest: ServerManifest, env: NodeJS.ProcessEnv): Record<string, unknown> {
    if (env.XPP_SERVER_EXE?.trim()) {
        return { exe: env.XPP_SERVER_EXE.trim(), source: 'XPP_SERVER_EXE', exists: existsSync(env.XPP_SERVER_EXE.trim()) };
    }
    let cached: string | undefined;
    try {
        cached = cachedServer(cacheRoot(env), manifest);
    } catch {
        cached = undefined;
    }
    return cached ? { version: manifest.version, exe: cached, source: 'cache' }
        : { version: manifest.version, source: `not downloaded yet: downloaded from ${manifest.url} and SHA-256 checked on the first start` };
}

/**
 * What F&O Studio resolves from these options: plugin version, mode, configuration, project, rules, pinned server and
 * the metadata server's last start. `ok` is false when something can't be resolved (the entry then holds error and hint).
 */
export async function statusReport(env: NodeJS.ProcessEnv, cwd = process.cwd()): Promise<{ ok: boolean; result: Record<string, unknown> }> {
    const options = discoveryOptions(env, cwd);
    const plugin = pluginOptions(env);
    const result: Record<string, unknown> = {
        plugin: pluginVersion(), projectDir: options.desktop ? 'none (Claude Desktop)' : projectDirectory(options),
        mode: options.desktop && !plugin.sources?.allowChanges ? 'set in the F&O Studio extension (lastStart readOnly shows it)'
            : plugin.allowChanges ? 'changes allowed (option allowChanges)' : 'read-only (turn on Allow changes, option allowChanges, to make changes)',
    };
    result.options = optionSources(env);
    result.settings = settingsFile(env) ?? 'none (LOCALAPPDATA is not set)';
    let ok = true;
    const fail = (key: string, err: unknown) => {
        ok = false;
        result[key] = { error: (err as Error).message, hint: (err as LauncherError).hint };
    };
    try {
        result.config = await resolveConfig(plugin, options);
    } catch (err) {
        fail('config', err);
    }
    try {
        result.project = resolveProject(plugin, options) ?? 'none (the server starts without a project; xpp_select_project picks one)';
    } catch (err) {
        fail('project', err);
    }
    try {
        result.rules = resolveRules(plugin, options) ?? 'none';
    } catch (err) {
        fail('rules', err);
    }
    try {
        result.server = serverStatus(loadManifest(manifestFile()), env);
    } catch (err) {
        fail('server', err);
    }
    try {
        result.lastStart = lastStart(env) ?? 'the metadata MCP server has not started yet';
    } catch (err) {
        fail('lastStart', err);
    }
    return { ok, result };
}

/** One line per entry: `key  a: 1 | b: 2`. */
export function formatStatus(result: Record<string, unknown>): string {
    return Object.entries(result).map(([key, value]) => `${key.padEnd(11)} ${format(value)}`).join('\n');
}

function format(value: unknown): string {
    if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join(' | ');
    }
    return String(value ?? '');
}

/** Each option's value and where it came from: plugin option (variable), Claude Desktop extension, Claude Code plugin settings, settings file or default. */
export function optionSources(env: NodeJS.ProcessEnv): Record<string, string> {
    const values = resolveOptions(env);
    const out: Record<string, string> = {};
    for (const key of OptionKeys) {
        const v = values[key];
        const shown = v.value ?? (key === 'allowChanges' || key === 'allowData' ? 'false' : '(empty)');
        const from = v.from && v.origin !== 'settings file' ? ` ${v.from}` : '';
        out[key] = v.origin === 'default' ? `${shown} (default)` : `${shown} (${v.origin}${from})`;
    }
    return out;
}
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { compareVersions, listConfigurations, readRegistryValue } from '../../upstream/xpp-vscode/core/src/environment/discovery';
import {
    DiscoveryOptions, findProjects, pluginOptions, projectDirectory, Resolved, resolveAll, resolveConfig, resolveProject, resolveRules,
} from './discovery';
import { cacheRoot, cachedServer, ensureServer, loadManifest, ServerManifest } from './install';
import { LauncherError, Log, stderrLog } from './log';
import { isDesktopHost } from '../shared/mode';

export * from './discovery';
export * from './folders';
export * from './install';
export * from './zip';
export { LauncherError } from './log';
export { isDesktopHost, isFoldersOnly } from '../shared/mode';

/** The plugin root: the launcher bundle lives in <plugin>/launcher. */
const pluginRoot = () => path.resolve(__dirname, '..');
export const manifestFile = () => path.join(pluginRoot(), 'server-manifest.json');

/**
 * Arguments for XppVsCode.Server.exe. Never --allow-data: the MCP server the model drives gets no business data.
 * --read-only unless the user allowed changes.
 */
export function serverArgs(resolved: Resolved): string[] {
    const args = ['--config', resolved.config.configFile];
    if (resolved.project) args.push('--project', resolved.project.file);
    if (resolved.rules) args.push('--rules', resolved.rules.file);
    if (resolved.workspace) args.push('--workspace', resolved.workspace);
    args.push('--activity-log', '--tool-list', 'full');
    if (resolved.readOnly) args.push('--read-only');
    return args;
}

/** The last server release without --read-only: an older server ignores the flag, so the launcher refuses to start it read-only. */
export const LastServerWithoutReadOnly = '0.23.1';

export function supportsReadOnly(version: string | undefined): boolean | undefined {
    return version ? compareVersions(version, LastServerWithoutReadOnly) > 0 : undefined;
}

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

/** Starts the server as this process's MCP server: stdio passed straight through, exit code forwarded. */
async function serve(env: NodeJS.ProcessEnv, log: Log): Promise<number> {
    if (process.platform !== 'win32') {
        throw new LauncherError(`F&O Studio needs Windows (this is ${process.platform}): the server loads the D365FO assemblies of a Windows development environment.`);
    }
    const resolved = await resolveAll(pluginOptions(env), discoveryOptions(env));
    const server = await ensureServer(loadManifest(manifestFile()), env, log);
    if (resolved.readOnly && supportsReadOnly(server.version) === false) {
        throw new LauncherError(`The F&O Studio server ${server.version} cannot run read-only (--read-only came after ${LastServerWithoutReadOnly}).`,
            'Update the plugin (it pins a newer server), or turn on the option `allowChanges` if changes are what you want.');
    }
    if (resolved.readOnly && server.version === undefined) {
        log('XPP_SERVER_EXE: started with --read-only; a server of version ' + LastServerWithoutReadOnly + ' or older ignores it.');
    }
    log(`server ${server.version ?? ''} (${server.source}) | config ${resolved.config.configFile} (${resolved.config.source}) | `
        + `mode ${resolved.readOnly ? 'read-only' : 'changes allowed'} | project ${resolved.project ? `${resolved.project.file} (${resolved.project.source})` : 'none'} | rules ${resolved.rules?.file ?? 'none'}`);
    recordStart(env, resolved, server.exe);
    const child = spawn(server.exe, serverArgs(resolved), { stdio: 'inherit', windowsHide: true });
    const stop = () => {
        if (child.exitCode === null && !child.killed) child.kill();
    };
    process.on('exit', stop);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
        process.on(signal, () => {
            stop();
            process.exit(1);
        });
    }
    return new Promise<number>(resolve => {
        child.on('error', err => {
            log(`Server not started: ${err.message}`);
            resolve(1);
        });
        child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
}

/** The plugin's version (Claude Code), or the bundle's (Claude Desktop .mcpb: manifest.json). */
function pluginVersion(): string | undefined {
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

/**
 * What the MCP server last started with. The CLI runs in Claude's shell, which doesn't get the plugin options, so
 * `status` shows this next to its own resolution.
 */
function recordStart(env: NodeJS.ProcessEnv, resolved: Resolved, exe: string): void {
    try {
        mkdirSync(cacheRoot(env), { recursive: true });
        writeFileSync(lastStartFile(env), JSON.stringify({
            time: new Date().toISOString(), projectDir: resolved.projectDir, config: resolved.config.configFile, configSource: resolved.config.source,
            project: resolved.project?.file, rules: resolved.rules?.file, server: exe, readOnly: resolved.readOnly,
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

async function status(env: NodeJS.ProcessEnv, json: boolean): Promise<number> {
    const options = discoveryOptions(env);
    const plugin = pluginOptions(env);
    const result: Record<string, unknown> = {
        plugin: pluginVersion(), projectDir: projectDirectory(options),
        mode: plugin.allowChanges ? 'changes allowed (option allowChanges)' : 'read-only (turn on Allow changes, option allowChanges, to make changes)',
    };
    let ok = true;
    const attempt = <T>(key: string, f: () => T) => {
        try {
            return f();
        } catch (err) {
            ok = false;
            result[key] = { error: (err as Error).message, hint: (err as LauncherError).hint };
            return undefined;
        }
    };
    try {
        result.config = await resolveConfig(plugin, options);
    } catch (err) {
        ok = false;
        result.config = { error: (err as Error).message, hint: (err as LauncherError).hint };
    }
    const project = attempt('project', () => resolveProject(plugin, options));
    if (!result.project) result.project = project ?? 'none (the server starts without a project; xpp_select_project picks one)';
    const rules = attempt('rules', () => resolveRules(plugin, options));
    if (!result.rules) result.rules = rules ?? 'none';
    const manifest = attempt('server', () => loadManifest(manifestFile()));
    if (manifest) result.server = serverStatus(manifest, env);
    const last = attempt('lastStart', () => lastStart(env));
    if (!result.lastStart) result.lastStart = last ?? 'the MCP server has not started yet';
    if (json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
        for (const [key, value] of Object.entries(result)) {
            process.stdout.write(`${key.padEnd(11)} ${format(value)}\n`);
        }
    }
    return ok ? 0 : 1;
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

function format(value: unknown): string {
    if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join(' | ');
    }
    return String(value ?? '');
}

async function configList(): Promise<number> {
    const active = await readRegistryValue('CurrentMetadataConfig');
    const configs = await listConfigurations();
    if (!configs.length) {
        process.stdout.write('No configurations in %LOCALAPPDATA%\\Microsoft\\Dynamics365\\XPPConfig.\n');
        return 1;
    }
    for (const c of configs.slice(0, 50)) {
        const mark = active && path.resolve(active).toLowerCase() === path.resolve(c.configFile).toLowerCase() ? '*' : ' ';
        process.stdout.write(`${mark} ${c.name} ${c.applicationVersion}  org ${c.org}  ${c.configFile}\n`);
    }
    if (configs.length > 50) process.stdout.write(`... and ${configs.length - 50} more\n`);
    process.stdout.write('* = registry CurrentMetadataConfig. Choose one with the plugin option "config" or XPP_CONFIG.\n');
    return 0;
}

function projectList(env: NodeJS.ProcessEnv): number {
    const options = discoveryOptions(env);
    const dir = projectDirectory(options);
    const found = findProjects(dir, 20);
    let chosen: string | undefined;
    try {
        chosen = resolveProject(pluginOptions(env), options)?.file;
    } catch (err) {
        process.stdout.write(`${(err as Error).message}\n`);
    }
    if (!found.length) process.stdout.write(`No *.rnrproj under ${dir} (4 folders deep).\n`);
    for (const file of found) process.stdout.write(`${file === chosen ? '*' : ' '} ${file}\n`);
    if (chosen && !found.includes(chosen)) process.stdout.write(`* ${chosen}\n`);
    process.stdout.write('* = the project the server starts with. Choose one with the plugin option "project" or XPP_PROJECT.\n');
    return 0;
}

const Usage = `fno-studio: F&O Studio for Claude Code

  fno-studio status [--json]   configuration, project, rules, mode and server the MCP server starts with
  fno-studio config            metadata configurations on this machine
  fno-studio project           X++ projects (*.rnrproj) under the project folder
  launcher.js serve            run the F&O Studio MCP server over stdio (used by .mcp.json)
`;

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, log: Log = stderrLog): Promise<number> {
    const [command = 'serve', ...rest] = argv;
    try {
        switch (command) {
            case 'serve': return await serve(env, log);
            case 'status': return await status(env, rest.includes('--json'));
            case 'config': return await configList();
            case 'project': return projectList(env);
            case 'help': case '--help': case '-h':
                process.stdout.write(Usage);
                return 0;
            default:
                process.stderr.write(Usage);
                return 2;
        }
    } catch (err) {
        if (err instanceof LauncherError) {
            log(err.message);
            if (err.hint) log(err.hint);
        } else {
            log(`Unexpected error: ${(err as Error).stack ?? err}`);
        }
        return 1;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then(code => process.exit(code));
}

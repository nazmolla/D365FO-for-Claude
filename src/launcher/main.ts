import { spawn } from 'child_process';
import * as path from 'path';
import { compareVersions, listConfigurations, normalizeFinOpsUrl, readConfig, readRegistryValue } from '../../upstream/xpp-vscode/core/src/environment/discovery';
import { findProjects, pluginOptions, projectDirectory, Resolved, resolveAll, resolveProject } from './discovery';
import { ensureServer, loadManifest } from './install';
import { attachProxy } from './proxy';
import { runGit } from './studio/tools';
import { discoveryOptions, formatStatus, manifestFile, recordStart, statusReport } from './status';
import { LauncherError, Log, stderrLog } from './log';

export * from './discovery';
export * from './folders';
export * from './install';
export * from './zip';
export * from './status';
export * from './proxy';
export * as studio from './studio/tools';
export * from '../shared/options';
export { LauncherError } from './log';
export { isDesktopHost, isFoldersOnly } from '../shared/mode';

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
    recordStart(env, resolved, server.exe, server.version);
    const child = spawn(server.exe, serverArgs(resolved), { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const finOpsUrl = normalizeFinOpsUrl((await readConfig(resolved.config.configFile).catch(() => undefined))?.CloudInstanceURL);
    attachProxy(child, process.stdin, process.stdout, {
        readOnly: resolved.readOnly,
        services: { configFile: resolved.config.configFile, projectFile: resolved.project?.file, finOpsUrl, git: runGit },
        log,
    });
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

const Usage = `F&O Studio launcher: node <plugin>/launcher/launcher.js <command>

  status [--json]   configuration, project, rules, mode and server the MCP server starts with (the fno_status tool shows the same)
  config            metadata configurations on this machine
  project           X++ projects (*.rnrproj) under the project folder
  serve             run the F&O Studio MCP server over stdio (used by .mcp.json)
`;

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, log: Log = stderrLog): Promise<number> {
    const [command = 'serve', ...rest] = argv;
    try {
        switch (command) {
            case 'serve': return await serve(env, log);
            case 'status': {
                const { ok, result } = await statusReport(env);
                process.stdout.write((rest.includes('--json') ? JSON.stringify(result, null, 2) : formatStatus(result)) + '\n');
                return ok ? 0 : 1;
            }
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

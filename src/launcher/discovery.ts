import { Dirent, existsSync, readdirSync, readFileSync, statSync } from 'fs';
import * as path from 'path';
import {
    compareVersions, dynamics365Folder, listConfigurations, loadEnvironment, readConfig, readRegistryValue,
} from '../../upstream/xpp-vscode/core/src/environment/discovery';
import { clean, isFoldersOnly } from '../shared/mode';
import { describeOrigin, isTrue, OptionKey, OptionKeys, resolveOptions } from '../shared/options';
import { writeFoldersConfig } from './folders';
import { LauncherError } from './log';

/** Values of the plugin's userConfig (Claude Desktop: the extension's user_config), passed through the launcher's environment (see .mcp.json). */
export interface PluginOptions {
    config?: string;
    project?: string;
    rules?: string;
    /** Folders mode: PackagesLocalDirectory, the custom metadata folder and the cross-reference database. */
    packages?: string;
    customFolder?: string;
    xrefServer?: string;
    xrefDatabase?: string;
    /** Off (the default): the server runs read-only. */
    allowChanges?: boolean;
    /** Where each value came from (status lines and error messages); unset = "plugin option". */
    sources?: Partial<Record<OptionKey, string>>;
}

export interface DiscoveryOptions {
    env: NodeJS.ProcessEnv;
    cwd: string;
    /** Reads a value under HKCU\Software\Microsoft\Dynamics\AX7\Development\Configurations; the registry by default. */
    readRegistry?: (name: string) => Promise<string | undefined>;
    /** Where a configuration for a cloud-hosted or VHD environment (no XPPConfig) is written; unset = not looked for. */
    localConfigFolder?: string;
    /** Where folders-mode configurations are written (%LOCALAPPDATA%\fno-studio\configs); unset = folders mode unavailable. */
    configsFolder?: string;
    /** Claude Desktop: no project folder, so no *.rnrproj search and no workspace unless the options name a project. */
    desktop?: boolean;
    /** fno-cloud's environments.json: its active environment (xpp_connect_environment / xpp_select_environment); unset = not looked for. */
    pluginStateFile?: string;
}

export interface ResolvedConfig {
    configFile: string;
    source: string;
    frameworkDirectory: string;
    applicationVersion?: string;
}

export interface Resolved {
    projectDir: string;
    config: ResolvedConfig;
    project?: { file: string; source: string };
    rules?: { file: string; source: string };
    /** The folder the server may read files from besides the metadata (--workspace); none on Claude Desktop without a project. */
    workspace?: string;
    /** --read-only unless the user allowed changes. */
    readOnly: boolean;
}

export const RulesFile = path.join('.xpp', 'agent-rules.md');
const SkippedFolders = new Set(['node_modules', 'bin', 'obj', 'packages', 'upstream']);

/**
 * The plugin options: CLAUDE_PLUGIN_OPTION_*, else the FNO_STUDIO_* variables (Claude Desktop bundles), else Claude Code's
 * saved plugin options, else the settings file (src/shared/options.ts); an unsubstituted ${user_config.x} counts as empty.
 */
export function pluginOptions(env: NodeJS.ProcessEnv): PluginOptions {
    const o = resolveOptions(env);
    const sources: Partial<Record<OptionKey, string>> = {};
    for (const key of OptionKeys) {
        if (o[key].origin !== 'default') sources[key] = describeOrigin(key, o[key]);
    }
    return {
        config: o.config.value, project: o.project.value, rules: o.rules.value,
        packages: o.packagesFolder.value, customFolder: o.customFolder.value,
        xrefServer: o.xrefServer.value, xrefDatabase: o.xrefDatabase.value,
        allowChanges: isTrue(o.allowChanges.value),
        sources,
    };
}

const sourceOf = (plugin: PluginOptions, key: OptionKey) => plugin.sources?.[key] ?? `plugin option "${key}"`;

export { clean };

/** The folder Claude Code works in: CLAUDE_PROJECT_DIR, else the working directory. */
export function projectDirectory(options: DiscoveryOptions): string {
    return path.resolve(clean(options.env.CLAUDE_PROJECT_DIR) ?? options.cwd);
}

export const PluginActiveSource = 'plugin (xpp_connect_environment / xpp_select_environment)';

export const xppConfigFolder = () => path.join(dynamics365Folder(), 'XPPConfig');

/**
 * The metadata configuration: the plugin option "config", else the folders the user gave (folders mode), else the
 * environment the plugin's cloud tools made active (fno-cloud), else XPP_CONFIG, else Visual Studio's active one (registry
 * CurrentMetadataConfig), else the local AOS of a cloud-hosted or VHD environment.
 */
export async function resolveConfig(plugin: PluginOptions, options: DiscoveryOptions): Promise<ResolvedConfig> {
    if (plugin.config) {
        return checkConfig(await configFromValue(plugin.config, sourceOf(plugin, 'config'), options), sourceOf(plugin, 'config'));
    }
    if (isFoldersOnly(plugin) && plugin.packages) {
        if (!options.configsFolder) {
            throw new LauncherError('Folders mode needs %LOCALAPPDATA% (where the configuration is written).');
        }
        const { file } = await writeFoldersConfig({
            packages: plugin.packages, customFolder: plugin.customFolder, xrefServer: plugin.xrefServer, xrefDatabase: plugin.xrefDatabase,
        }, options.configsFolder, projectDirectory(options));
        return checkConfig(file, plugin.sources?.packagesFolder?.startsWith('settings file') ? 'folders (settings file)' : 'folders (plugin options)');
    }
    if (plugin.customFolder || plugin.xrefServer || plugin.xrefDatabase) {
        throw new LauncherError('The custom metadata folder and cross-reference database options need the PackagesLocalDirectory option too.', await configHint());
    }
    const own = pluginActiveConfig(options.pluginStateFile);
    if (own) {
        return checkConfig(own, PluginActiveSource);
    }
    const fromEnv = clean(options.env.XPP_CONFIG);
    if (fromEnv) {
        return checkConfig(await configFromValue(fromEnv, 'XPP_CONFIG', options), 'XPP_CONFIG');
    }
    const registered = await (options.readRegistry ?? readRegistryValue)('CurrentMetadataConfig');
    if (registered && /\.json$/i.test(registered) && existsSync(registered)) {
        return checkConfig(registered, 'registry CurrentMetadataConfig');
    }
    if (options.localConfigFolder) {
        const local = await loadEnvironment(undefined, { localConfigFolder: options.localConfigFolder, readRegistry: async () => undefined })
            .catch(() => undefined);
        if (local) {
            return checkConfig(local.configFile, 'local AOS (cloud-hosted or VHD environment)');
        }
    }
    throw new LauncherError('No D365FO metadata configuration found.', await configHint());
}

/** The active configuration in fno-cloud's environments.json, when it names an existing file. */
export function pluginActiveConfig(stateFile: string | undefined): string | undefined {
    if (!stateFile) {
        return undefined;
    }
    try {
        const active = JSON.parse(readFileSync(stateFile, 'utf8'))?.active;
        return typeof active === 'string' && /\.json$/i.test(active) && existsSync(active) ? active : undefined;
    } catch {
        return undefined;
    }
}

/** A configuration given as a path, an XPPConfig file name, or a configuration name (newest application version). */
async function configFromValue(value: string, origin: string, options: DiscoveryOptions): Promise<string> {
    if (/[\\/]/.test(value) || /\.json$/i.test(value)) {
        const file = /[\\/]/.test(value) ? path.resolve(projectDirectory(options), value) : path.join(xppConfigFolder(), value);
        if (!existsSync(file)) {
            throw new LauncherError(`The configuration in ${origin} does not exist: ${file}`, await configHint());
        }
        return file;
    }
    const name = value.toLowerCase();
    const matches = (await listConfigurations()).filter(c => c.name.toLowerCase() === name);
    const newest = matches.reduce<typeof matches[number] | undefined>((best, c) =>
        !best || compareVersions(c.applicationVersion, best.applicationVersion) > 0 ? c : best, undefined);
    if (!newest) {
        throw new LauncherError(`No configuration named "${value}" (${origin}) in ${xppConfigFolder()}.`, await configHint());
    }
    return newest.configFile;
}

async function checkConfig(configFile: string, source: string): Promise<ResolvedConfig> {
    let json: any;
    try {
        json = await readConfig(configFile);
    } catch (err) {
        throw new LauncherError(`The configuration ${configFile} (${source}) is not readable JSON: ${(err as Error).message}`);
    }
    const frameworkDirectory = typeof json?.FrameworkDirectory === 'string' ? json.FrameworkDirectory : '';
    if (!frameworkDirectory || !existsSync(path.join(frameworkDirectory, 'bin'))) {
        throw new LauncherError(`The configuration ${configFile} (${source}) points to a missing PackagesLocalDirectory: "${frameworkDirectory}".`,
            'Download the metadata again (Connect to environment in F&O Studio for VS Code or Visual Studio), or choose another configuration.');
    }
    const version = /___(\d+(?:\.\d+)+)\.json$/i.exec(path.basename(configFile))?.[1];
    return { configFile: path.resolve(configFile), source, frameworkDirectory, applicationVersion: version };
}

async function configHint(): Promise<string> {
    const names = (await listConfigurations().catch(() => [])).map(c => `${c.name}___${c.applicationVersion}`);
    const known = names.length
        ? ` Configurations on this machine: ${names.slice(0, 15).join(', ')}${names.length > 15 ? `, and ${names.length - 15} more` : ''}.`
        : ` No configurations in ${xppConfigFolder()}.`;
    return 'F&O Studio needs D365FO metadata. Two ways to give it: (1) connect to your environment: the fno-cloud tool '
        + 'xpp_connect_environment (or xpp_select_environment for one already on this machine), F&O Studio for VS Code or Visual '
        + 'Studio download the metadata and register it (registry value CurrentMetadataConfig); (2) give the folders: the option '
        + '"PackagesLocalDirectory" (required), optionally the custom metadata folder and the cross-reference database. An XPPConfig '
        + 'file or configuration name also works (option "config" or XPP_CONFIG). Without a plugin options dialog (Claude Desktop), the '
        + 'fno-cloud tool fno_configure saves these in %LOCALAPPDATA%\\fno-studio\\settings.json.' + known;
}

/** The X++ project: the plugin option, else XPP_PROJECT, else the first *.rnrproj under the project folder. */
export function resolveProject(plugin: PluginOptions, options: DiscoveryOptions): { file: string; source: string } | undefined {
    const dir = projectDirectory(options);
    const search = !options.desktop || !!clean(options.env.CLAUDE_PROJECT_DIR);
    for (const [value, source] of [[plugin.project, sourceOf(plugin, 'project')], [clean(options.env.XPP_PROJECT), 'XPP_PROJECT']] as const) {
        if (!value) {
            continue;
        }
        const file = path.resolve(dir, value);
        if (!/\.rnrproj$/i.test(file) || !isFile(file)) {
            throw new LauncherError(`The project in ${source} is not an existing .rnrproj file: ${file}`);
        }
        return { file, source };
    }
    const found = search ? findProjects(dir, 1)[0] : undefined;
    return found ? { file: found, source: `found under ${dir}` } : undefined;
}

/**
 * *.rnrproj files under a folder, breadth first (shallowest first, then by name), at most maxDepth folders deep and
 * maxFolders folders read; skips hidden folders and build/dependency output.
 */
export function findProjects(root: string, limit: number, maxDepth = 4, maxFolders = 2000): string[] {
    const found: string[] = [];
    let queue = [root];
    let read = 0;
    for (let depth = 0; depth <= maxDepth && queue.length && found.length < limit; depth++) {
        const next: string[] = [];
        for (const dir of queue) {
            if (read++ >= maxFolders || found.length >= limit) {
                break;
            }
            let entries: Dirent[];
            try {
                entries = readdirSync(dir, { withFileTypes: true });
            } catch {
                continue;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.isFile() && /\.rnrproj$/i.test(entry.name) && found.length < limit) {
                    found.push(path.join(dir, entry.name));
                } else if (entry.isDirectory() && !entry.name.startsWith('.') && !SkippedFolders.has(entry.name.toLowerCase())) {
                    next.push(path.join(dir, entry.name));
                }
            }
        }
        queue = next;
    }
    return found;
}

/** The team rules file: the plugin option, else .xpp/agent-rules.md in the project folder. */
export function resolveRules(plugin: PluginOptions, options: DiscoveryOptions): { file: string; source: string } | undefined {
    const dir = projectDirectory(options);
    if (plugin.rules) {
        const file = path.resolve(dir, plugin.rules);
        if (!isFile(file)) {
            throw new LauncherError(`The rules file in ${sourceOf(plugin, 'rules')} does not exist: ${file}`);
        }
        return { file, source: sourceOf(plugin, 'rules') };
    }
    if (options.desktop && !clean(options.env.CLAUDE_PROJECT_DIR)) {
        return undefined;
    }
    const file = path.join(dir, RulesFile);
    return isFile(file) ? { file, source: `${RulesFile} in the project folder` } : undefined;
}

export async function resolveAll(plugin: PluginOptions, options: DiscoveryOptions): Promise<Resolved> {
    const projectDir = projectDirectory(options);
    const project = resolveProject(plugin, options);
    const workspace = !options.desktop || clean(options.env.CLAUDE_PROJECT_DIR) ? projectDir : project ? path.dirname(project.file) : undefined;
    return {
        projectDir,
        config: await resolveConfig(plugin, options),
        project,
        rules: resolveRules(plugin, options),
        workspace,
        readOnly: !plugin.allowChanges,
    };
}

function isFile(file: string): boolean {
    try {
        return statSync(file).isFile();
    } catch {
        return false;
    }
}

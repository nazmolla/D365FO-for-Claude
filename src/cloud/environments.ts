import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { resolveDataverseUrl } from '../../upstream/xpp-vscode/core/src/dataverse';
import {
    configurationOrg, listConfigurations, loadEnvironment, readConfig, readRegistryValue, XppEnvironment,
} from '../../upstream/xpp-vscode/core/src/environment/discovery';
import { pluginOptions, resolveConfig } from '../launcher/discovery';
import { isFoldersOnly } from '../shared/mode';
import { LauncherError } from '../launcher/log';
import { CloudError, noEnvironment, notAvailable } from './errors';

/**
 * The environments fno-cloud works with. The plugin keeps its own list and active choice in
 * %LOCALAPPDATA%\fno-studio\configs (environments.json and a copy of each configuration it set up), so connecting an
 * environment here never changes Visual Studio's active configuration (registry CurrentMetadataConfig) unless asked.
 */

export interface EnvironmentRecord {
    org: string;
    dataverseUrl: string;
    /** The plugin's configuration file (in configs\), used by the plugin's servers. */
    configFile: string;
    /** The configuration in Microsoft's XPPConfig folder that the setup wrote (shared with Visual Studio). */
    xppConfigFile?: string;
    applicationVersion?: string;
    connectedAt?: string;
}

export interface PluginState {
    /** Configuration file of the active environment. */
    active?: string;
    environments: Record<string, EnvironmentRecord>;
}

export interface ActiveEnvironment {
    env: XppEnvironment;
    /** Unset for a cloud-hosted or VHD environment (local AOS, no Dataverse). */
    dataverseUrl?: string;
    /** Where the configuration came from. */
    source: string;
}

export interface EnvironmentsOptions {
    root: string;
    env: NodeJS.ProcessEnv;
    cwd: string;
    readRegistry?: (name: string) => Promise<string | undefined>;
    /** Finds the Dataverse URL of a unified environment's F&O URL; DNS lookups by default. */
    resolveDataverse?: (finOpsUrl: string) => Promise<string>;
}

export class Environments {
    readonly configsFolder: string;
    private readonly stateFile: string;
    /** Dataverse URLs found for F&O URLs (DNS lookups), for this process. */
    private readonly dataverseUrls = new Map<string, string>();

    constructor(private readonly options: EnvironmentsOptions) {
        this.configsFolder = path.join(options.root, 'configs');
        this.stateFile = path.join(this.configsFolder, 'environments.json');
    }

    async state(): Promise<PluginState> {
        try {
            const json = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
            return { active: typeof json.active === 'string' ? json.active : undefined, environments: json.environments ?? {} };
        } catch {
            return { environments: {} };
        }
    }

    async saveState(state: PluginState): Promise<void> {
        await fs.mkdir(this.configsFolder, { recursive: true });
        const temp = `${this.stateFile}.${process.pid}.tmp`;
        await fs.writeFile(temp, JSON.stringify(state, null, 2), 'utf8');
        await fs.rename(temp, this.stateFile);
    }

    /** Records an environment set up (or selected) by the plugin and makes it the active one. */
    async remember(record: EnvironmentRecord): Promise<void> {
        const state = await this.state();
        state.environments[record.org] = record;
        state.active = record.configFile;
        await this.saveState(state);
    }

    async setActive(configFile: string | undefined): Promise<void> {
        const state = await this.state();
        state.active = configFile;
        await this.saveState(state);
    }

    private readRegistry(name: string): Promise<string | undefined> {
        return (this.options.readRegistry ?? readRegistryValue)(name);
    }

    /**
     * The configuration of the environment the tools work on, in the launcher's order (resolveConfig): the plugin option
     * "config", else (folders-only mode: NOT AVAILABLE) the plugin's active environment, else XPP_CONFIG, else Visual
     * Studio's active configuration, else the local AOS.
     */
    async activeConfig(what: string): Promise<{ configFile: string; source: string }> {
        this.requireEnvironmentMode(what);
        const plugin = pluginOptions(this.options.env);
        try {
            const resolved = await resolveConfig(plugin, {
                env: this.options.env, cwd: this.options.cwd, readRegistry: name => this.readRegistry(name),
                localConfigFolder: path.join(this.options.root, 'config'), pluginStateFile: this.stateFile,
            });
            return { configFile: resolved.configFile, source: resolved.source };
        } catch (err) {
            throw noEnvironment(err instanceof LauncherError ? `${err.message}${err.hint ? ` ${err.hint}` : ''}` : (err as Error).message);
        }
    }
    /** Folders-only mode (src/shared/mode.ts): no environment behind the metadata, so environment work is NOT AVAILABLE. */
    requireEnvironmentMode(what: string): void {
        if (isFoldersOnly(pluginOptions(this.options.env))) {
            throw notAvailable(what);
        }
    }

    /** The active environment with its Dataverse URL (unified environments). */
    async active(what: string): Promise<ActiveEnvironment> {
        const { configFile, source } = await this.activeConfig(what);
        const env = await loadEnvironment(undefined, { configFile, readRegistry: async () => undefined });
        if (env.local) {
            return { env, source };
        }
        if (!env.finOpsUrl) {
            throw noEnvironment(`The configuration ${configFile} has no CloudInstanceURL, so its environment is unknown.`);
        }
        const state = await this.state();
        const record = Object.values(state.environments).find(r => r.org === env.name || sameFile(r.configFile, configFile));
        const known = record?.dataverseUrl ?? this.dataverseUrls.get(env.finOpsUrl);
        if (known) {
            return { env, dataverseUrl: known, source };
        }
        const dataverseUrl = await (this.options.resolveDataverse ?? resolveDataverseUrl)(env.finOpsUrl)
            .catch(err => { throw noEnvironment(`The Dataverse URL of ${env.finOpsUrl} is unknown: ${(err as Error).message}`); });
        this.dataverseUrls.set(env.finOpsUrl, dataverseUrl);
        return { env, dataverseUrl, source };
    }

    /** Lines for xpp_environments: the active one, the plugin's, and the configurations of this machine. */
    async describe(): Promise<string[]> {
        const lines: string[] = [];
        let activeFile: string | undefined;
        try {
            const active = await this.active('Listing the active environment');
            activeFile = active.env.configFile;
            lines.push(`ACTIVE: ${active.env.name} (${active.env.local ? 'cloud-hosted/VHD, local AOS' : 'unified developer environment'}`
                + `${active.env.applicationVersion ? `, application ${active.env.applicationVersion}` : ''})`
                + `${active.dataverseUrl ? `, Dataverse ${active.dataverseUrl}` : ''}${active.env.finOpsUrl ? `, F&O ${active.env.finOpsUrl}` : ''}`
                + `, configuration ${active.env.configFile} [${active.source}]`);
        } catch (err) {
            lines.push(err instanceof CloudError ? `ACTIVE: none (${err.code}: ${err.message})` : `ACTIVE: none (${(err as Error).message})`);
        }
        const state = await this.state();
        const records = Object.values(state.environments);
        lines.push(records.length ? 'Connected by the plugin:' : 'Connected by the plugin: none yet.');
        for (const r of records.slice(0, 20)) {
            const missing = existsSync(r.configFile) ? '' : ' (configuration missing: connect again)';
            lines.push(`  ${sameFile(r.configFile, activeFile) ? '*' : ' '} ${r.org}  ${r.applicationVersion ?? ''}  ${r.dataverseUrl}  ${r.configFile}${missing}`);
        }
        const registered = await this.readRegistry('CurrentMetadataConfig').catch(() => undefined);
        const configs = await listConfigurations().catch(() => []);
        lines.push(configs.length ? 'Configurations in XPPConfig (shared with Visual Studio):' : 'Configurations in XPPConfig: none.');
        for (const c of configs.slice(0, 30)) {
            const marks = `${sameFile(c.configFile, activeFile) ? '*' : ' '}${sameFile(c.configFile, registered) ? 'V' : ' '}`;
            lines.push(`  ${marks} ${c.name}  org ${c.org}  ${c.applicationVersion}${c.finOpsUrl ? `  ${c.finOpsUrl}` : ''}`);
        }
        if (configs.length > 30) {
            lines.push(`  … and ${configs.length - 30} more`);
        }
        lines.push('* = active for F&O Studio in Claude; V = Visual Studio\'s active configuration (registry CurrentMetadataConfig).');
        return lines;
    }

    /** Makes a configuration (plugin record org, configuration name or file) the active one. */
    async select(value: string): Promise<{ configFile: string; org: string }> {
        this.requireEnvironmentMode('Selecting an environment');
        const state = await this.state();
        const wanted = value.trim().toLowerCase();
        const record = Object.values(state.environments).find(r => r.org === wanted || sameFile(r.configFile, value));
        if (record && existsSync(record.configFile)) {
            await this.setActive(record.configFile);
            return { configFile: record.configFile, org: record.org };
        }
        const configs = await listConfigurations().catch(() => []);
        const match = configs.find(c => c.name.toLowerCase() === wanted || sameFile(c.configFile, value))
            ?? configs.find(c => c.org === wanted && c.canonical);
        if (!match) {
            throw new CloudError('NO ENVIRONMENT', `No environment or configuration named "${value}" on this machine.`,
                'Call xpp_environments for the names, or xpp_connect_environment to set the environment up.');
        }
        const json = await readConfig(match.configFile);
        await this.setActive(match.configFile);
        return { configFile: match.configFile, org: configurationOrg(match.configFile, json) };
    }
}

function sameFile(a: string | undefined, b: string | undefined): boolean {
    return !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

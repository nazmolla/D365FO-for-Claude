import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clean } from './mode';

/**
 * The plugin options and where each value comes from. Claude Desktop's host bridge drops a plugin MCP server whose
 * .mcp.json references ${user_config.*}, so .mcp.json passes no options. Each value is read, first non-empty wins, from:
 *  1. CLAUDE_PLUGIN_OPTION_<KEY> (Claude Code's name for a plugin option: the key uppercased, e.g. ALLOWCHANGES;
 *     ALLOW_CHANGES is accepted too). Documented for hook processes; read here when present, not relied on;
 *  2. FNO_STUDIO_<NAME> (the Claude Desktop .mcpb bundles set these from their own user_config; also set by hand);
 *  3. Claude Code's saved plugin options (pluginConfigs in its user settings.json), only when Claude Code started the
 *     process as a plugin (CLAUDE_PLUGIN_ROOT set);
 *  4. the F&O Studio settings file, %LOCALAPPDATA%\fno-studio\settings.json (FNO_STUDIO_HOME, else FNO_STUDIO_CACHE,
 *     moves the folder);
 *  5. the default (empty; allowChanges and allowData off).
 */
export const OptionKeys = ['config', 'project', 'rules', 'packagesFolder', 'customFolder', 'xrefServer', 'xrefDatabase', 'allowChanges', 'allowData'] as const;
export type OptionKey = typeof OptionKeys[number];

/** The options the model may set with fno_configure; allowChanges and allowData stay with the user. */
export const PathOptionKeys = ['config', 'project', 'rules', 'packagesFolder', 'customFolder', 'xrefServer', 'xrefDatabase'] as const;
export type PathOptionKey = typeof PathOptionKeys[number];
export const UserOnlyKeys = ['allowChanges', 'allowData'] as const;

/** The FNO_STUDIO_* variable of each option (the .mcpb bundles' manifests set these). */
export const BundleEnv: Record<OptionKey, string> = {
    config: 'FNO_STUDIO_CONFIG', project: 'FNO_STUDIO_PROJECT', rules: 'FNO_STUDIO_RULES', packagesFolder: 'FNO_STUDIO_PACKAGES',
    customFolder: 'FNO_STUDIO_CUSTOM_FOLDER', xrefServer: 'FNO_STUDIO_XREF_SERVER', xrefDatabase: 'FNO_STUDIO_XREF_DATABASE',
    allowChanges: 'FNO_STUDIO_ALLOW_CHANGES', allowData: 'FNO_STUDIO_ALLOW_DATA',
};

export type OptionOrigin = 'plugin option' | 'Claude Desktop extension' | 'environment' | 'Claude Code plugin settings' | 'settings file' | 'default';

export interface OptionValue {
    value?: string;
    origin: OptionOrigin;
    /** The variable or file the value came from. */
    from?: string;
}

export type OptionValues = Record<OptionKey, OptionValue>;

/** CLAUDE_PLUGIN_OPTION_ALLOWCHANGES (Claude Code: the key uppercased) and CLAUDE_PLUGIN_OPTION_ALLOW_CHANGES. */
export function pluginOptionEnvNames(key: string): string[] {
    const upper = `CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`;
    const snake = `CLAUDE_PLUGIN_OPTION_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`;
    return upper === snake ? [upper] : [upper, snake];
}

/** The folder of the settings file: FNO_STUDIO_HOME, else FNO_STUDIO_CACHE, else %LOCALAPPDATA%\fno-studio; unset without any. */
export function settingsFolder(env: NodeJS.ProcessEnv): string | undefined {
    const home = clean(env.FNO_STUDIO_HOME) ?? clean(env.FNO_STUDIO_CACHE);
    if (home) {
        return path.resolve(home);
    }
    return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'fno-studio') : undefined;
}

export function settingsFile(env: NodeJS.ProcessEnv): string | undefined {
    const folder = settingsFolder(env);
    return folder && path.join(folder, 'settings.json');
}

/** A JSON value as an option string: strings trimmed, booleans and numbers as text, anything else unset. */
function asText(value: unknown): string | undefined {
    if (typeof value === 'string') return clean(value);
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    return undefined;
}

function readJson(file: string | undefined): Record<string, unknown> | undefined {
    if (!file) return undefined;
    try {
        const json = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        return json && typeof json === 'object' && !Array.isArray(json) ? json : undefined;
    } catch {
        return undefined;
    }
}

/** The F&O Studio settings file's values (unreadable or missing: none). */
export function readSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
    return readJson(settingsFile(env)) ?? {};
}

/** Claude Code's user settings.json (CLAUDE_CONFIG_DIR, else ~/.claude). */
export function claudeSettingsFile(env: NodeJS.ProcessEnv): string | undefined {
    const dir = clean(env.CLAUDE_CONFIG_DIR) ?? path.join(env.USERPROFILE || env.HOME || os.homedir(), '.claude');
    return path.join(dir, 'settings.json');
}

/** The options Claude Code saved for this plugin (pluginConfigs["fno-studio@<marketplace>"].options), read only when it runs us as a plugin. */
export function claudePluginConfig(env: NodeJS.ProcessEnv): { options: Record<string, unknown>; file: string } | undefined {
    if (!clean(env.CLAUDE_PLUGIN_ROOT)) {
        return undefined;
    }
    const file = claudeSettingsFile(env);
    const configs = readJson(file)?.pluginConfigs;
    if (!file || !configs || typeof configs !== 'object') {
        return undefined;
    }
    const ids = Object.keys(configs).filter(id => /^fno-studio@/i.test(id)).sort((a, b) => Number(b === 'fno-studio@fno-studio') - Number(a === 'fno-studio@fno-studio'));
    const options = ids.length ? (configs as Record<string, any>)[ids[0]]?.options : undefined;
    return options && typeof options === 'object' ? { options, file } : undefined;
}

/** Every option with its value and origin (see the order above). */
export function resolveOptions(env: NodeJS.ProcessEnv): OptionValues {
    const desktopBundle = /^claude-desktop$/i.test(env.FNO_STUDIO_HOST?.trim() ?? '');
    const claude = claudePluginConfig(env);
    const file = settingsFile(env);
    const settings = readJson(file) ?? {};
    const result = {} as OptionValues;
    for (const key of OptionKeys) {
        result[key] = resolveOne(key);
    }
    return result;

    function resolveOne(key: OptionKey): OptionValue {
        for (const name of pluginOptionEnvNames(key)) {
            const value = clean(env[name]);
            if (value) return { value, origin: 'plugin option', from: name };
        }
        const bundle = clean(env[BundleEnv[key]]);
        if (bundle) return { value: bundle, origin: desktopBundle ? 'Claude Desktop extension' : 'environment', from: BundleEnv[key] };
        const saved = claude && asText(claude.options[key]);
        if (saved) return { value: saved, origin: 'Claude Code plugin settings', from: claude?.file };
        const own = asText(settings[key]);
        if (own) return { value: own, origin: 'settings file', from: file };
        return { origin: 'default' };
    }
}

export function isTrue(value: string | undefined): boolean {
    return /^(1|true|yes|on)$/i.test(clean(value) ?? '');
}

/** How a resolved value names its source in status lines and errors: options (env, bundle or Claude Code) stay "plugin option". */
export function describeOrigin(key: string, value: OptionValue): string {
    switch (value.origin) {
        case 'settings file': return `settings file "${key}"`;
        case 'default': return 'default';
        default: return `plugin option "${key}"`;
    }
}


/**
 * Writes the given values into the settings file (others kept, empty string removes a value); atomic (temp file and
 * rename). Returns the file. allowChanges and allowData are never written here.
 */
export function writeSettings(env: NodeJS.ProcessEnv, values: Partial<Record<PathOptionKey, string>>): string {
    const file = settingsFile(env);
    if (!file) {
        throw new Error('LOCALAPPDATA is not set: no folder for the F&O Studio settings file.');
    }
    const current = readJson(file);
    if (!current && existsSync(file)) {
        throw new Error(`${file} is not a JSON object; fix or delete it first.`);
    }
    const next: Record<string, unknown> = current ?? {};
    for (const [key, value] of Object.entries(values)) {
        if (!(PathOptionKeys as readonly string[]).includes(key)) {
            throw new Error(`"${key}" can't be set here.`);
        }
        if (value) next[key] = value;
        else delete next[key];
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n');
    renameSync(temp, file);
    return file;
}

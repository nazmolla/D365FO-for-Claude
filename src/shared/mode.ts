/**
 * How the user started F&O Studio, shared by the launcher (fno-studio) and fno-cloud so both read the same signal from
 * the same plugin options (environment variables set in .mcp.json / the Desktop manifest).
 */

/** An option value; an unsubstituted ${user_config.x} or an empty/quoted-empty value counts as unset. */
export function clean(value: string | undefined): string | undefined {
    const text = (value ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
    return !text || /^\$\{[^}]*\}$/.test(text) ? undefined : text;
}

/**
 * Folders-only mode: the user gave the metadata folders (option "packagesFolder", env FNO_STUDIO_PACKAGES) and no
 * configuration (option "config", env FNO_STUDIO_CONFIG). The launcher then starts the server from the folders and
 * fno-cloud's environment tools answer NOT AVAILABLE, as there is no environment behind them.
 */
export function isFoldersOnly(options: { config?: string; packages?: string }): boolean {
    return !clean(options.config) && !!clean(options.packages);
}

/** Claude Desktop (the .mcpb bundles set FNO_STUDIO_HOST=claude-desktop): no project folder to search. */
export function isDesktopHost(env: NodeJS.ProcessEnv): boolean {
    return /^claude-desktop$/i.test(env.FNO_STUDIO_HOST?.trim() ?? '');
}

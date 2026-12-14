import { clean } from '../shared/mode';
import { cacheRoot } from '../launcher/install';

/** The plugin's userConfig and environment as fno-cloud sees them (see plugins/fno-studio/.mcp.json). */
export interface CloudOptions {
    /** Lists the data tools (credentials, query, reconcile). Off unless the user turns it on. */
    allowData: boolean;
    /** %LOCALAPPDATA%\fno-studio: plugin configurations, deploy state, operations log. */
    root: string;
}

export function isTrue(value: string | undefined): boolean {
    return /^(1|true|yes|on)$/i.test(clean(value) ?? '');
}

export function cloudOptions(env: NodeJS.ProcessEnv): CloudOptions & { problems: string[] } {
    return {
        allowData: isTrue(env.FNO_STUDIO_ALLOW_DATA),
        root: cacheRoot(env),
        problems: [],
    };
}

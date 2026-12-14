import { cacheRoot } from '../launcher/install';
import { isTrue, resolveOptions } from '../shared/options';

export { isTrue };

/** The plugin options as fno-cloud sees them (src/shared/options.ts: option variables, bundle variables, settings file). */
export interface CloudOptions {
    /** Lists the data tools (credentials, query, reconcile). Off unless the user turns it on. */
    allowData: boolean;
    /** %LOCALAPPDATA%\fno-studio: plugin configurations, deploy state, operations log. */
    root: string;
}

export function cloudOptions(env: NodeJS.ProcessEnv): CloudOptions & { problems: string[] } {
    return {
        allowData: isTrue(resolveOptions(env).allowData.value),
        root: cacheRoot(env),
        problems: [],
    };
}

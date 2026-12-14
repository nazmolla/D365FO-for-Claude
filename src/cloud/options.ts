import { clean } from '../launcher/discovery';
import { cacheRoot } from '../launcher/install';

/** The plugin's userConfig and environment as fno-cloud sees them (see plugins/fno-studio/.mcp.json). */
export interface CloudOptions {
    /** Microsoft Entra public client (application) ID for the browser sign-in; unset = Azure CLI only. */
    clientId?: string;
    /** Tenant ID or domain; unset = "organizations" (any work account). */
    tenant?: string;
    /** Lists the data tools (credentials, query, reconcile). Off unless the user turns it on. */
    allowData: boolean;
    /** Folders-only mode (the launcher reads metadata folders, no environment): environment tools answer NOT AVAILABLE. */
    foldersOnly: boolean;
    /** %LOCALAPPDATA%\fno-studio: token cache, credentials, plugin configurations, operations log. */
    root: string;
}

const GuidOrDomain = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9][a-z0-9.-]*\.[a-z]{2,}|organizations|common)$/i;
const Guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTrue(value: string | undefined): boolean {
    return /^(1|true|yes|on)$/i.test(clean(value) ?? '');
}

/** Reads the options; an invalid client or tenant ID is ignored (reported by xpp_sign_in), never guessed. */
export function cloudOptions(env: NodeJS.ProcessEnv): CloudOptions & { problems: string[] } {
    const problems: string[] = [];
    let clientId = clean(env.FNO_STUDIO_CLIENT_ID);
    if (clientId && !Guid.test(clientId)) {
        problems.push(`The plugin option "clientId" is not an application (client) ID: ${clientId.slice(0, 60)}`);
        clientId = undefined;
    }
    let tenant = clean(env.FNO_STUDIO_TENANT);
    if (tenant && !GuidOrDomain.test(tenant)) {
        problems.push(`The plugin option "tenant" is not a tenant ID or domain: ${tenant.slice(0, 60)}`);
        tenant = undefined;
    }
    const mode = (clean(env.FNO_STUDIO_MODE) ?? '').toLowerCase();
    return {
        clientId,
        tenant,
        allowData: isTrue(env.FNO_STUDIO_ALLOW_DATA),
        foldersOnly: mode === 'folders' || !!clean(env.FNO_STUDIO_FOLDERS),
        root: cacheRoot(env),
        problems,
    };
}

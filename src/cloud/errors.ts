/**
 * Stable error codes of the fno-cloud tools. Every result that stops a tool starts with the code and ends with a NEXT
 * line, so the model (and a hook or monitor) can act on it without parsing prose.
 */
export type ErrorCode =
    | 'NO ENVIRONMENT'
    | 'NOT SIGNED IN'
    | 'NO DATABASE ACCESS'
    | 'NOT AVAILABLE'
    | 'BUSY'
    | 'REFUSED'
    | 'PREREQUISITES MISSING'
    | 'INVALID INPUT'
    | 'FAILED';

export class CloudError extends Error {
    constructor(readonly code: ErrorCode, message: string, readonly next?: string) {
        super(message);
        this.name = 'CloudError';
    }

    toText(): string {
        return `${this.code}: ${redact(this.message)}${this.next ? `\nNEXT: ${this.next}` : ''}`;
    }
}

export const Next = {
    signIn: 'Call xpp_sign_in; the user completes the sign-in in the browser window it opens (never in the chat), then run this again.',
    connect: 'Call xpp_environments to see the environments on this machine, then xpp_select_environment or xpp_connect_environment (or set the plugin option "config").',
    credentials: 'Call xpp_request_database_credentials (reason, role Reader), then run this again.',
    status: 'Call xpp_environment_status; wait until it answers READY, never start another deploy or sync meanwhile.',
};

export const noEnvironment = (detail = 'No D365FO environment is connected for F&O Studio.') => new CloudError('NO ENVIRONMENT', detail, Next.connect);
export const notSignedIn = (resource: string) => new CloudError('NOT SIGNED IN', `No sign-in for ${resource}.`, Next.signIn);
export const notAvailable = (what: string) => new CloudError('NOT AVAILABLE',
    `${what} needs a connected environment; this session runs in folders-only mode (metadata folders, no environment).`,
    'Tell the user. The metadata tools (fno-studio) work from the folders. To work against an environment, the user clears the '
    + 'PackagesLocalDirectory option or sets the option "config", then restarts the plugin\'s MCP servers (/mcp).');
export const invalid = (message: string) => new CloudError('INVALID INPUT', message);

/** The text of any error: a CloudError's own form, anything else as FAILED. Never includes a stack trace. */
export function errorText(err: unknown): string {
    if (err instanceof CloudError) {
        return err.toText();
    }
    return `FAILED: ${redact((err as Error)?.message ?? String(err))}`;
}

/** Removes what looks like a token, a password or a SAS signature from a text that leaves the process. */
export function redact(text: string): string {
    return text
        .replace(/\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted token]')
        .replace(/\b(password|pwd|sqljitpassword|accesstoken|access_token|refresh_token|id_token|client_secret|secret)(["']?\s*[:=]\s*["']?)[^"'\s;,}&]+/gi, '$1$2[redacted]')
        .replace(/([?&](?:sig|skoid|sktid|skt|ske|sks|skv|code)=)[^&\s"']+/gi, '$1[redacted]');
}

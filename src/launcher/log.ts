/** Launcher messages go to stderr only: stdout belongs to the MCP protocol of the server it starts. */
export type Log = (message: string) => void;

export const stderrLog: Log = message => process.stderr.write(`[fno-studio] ${message}\n`);

/** A failure the user can fix (no configuration, wrong path, not Windows): reported without a stack trace. */
export class LauncherError extends Error {
    constructor(message: string, readonly hint?: string) {
        super(message);
        this.name = 'LauncherError';
    }
}

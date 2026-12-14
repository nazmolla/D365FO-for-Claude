import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';

/**
 * Windows Data Protection (DPAPI, CurrentUser scope): what msal-node-extensions' FilePersistenceWithDataProtection uses,
 * without its native modules (the plugin installs from git, without npm, so it can't carry .node binaries). The data
 * goes to PowerShell's ProtectedData through stdin and comes back through stdout, never on a command line.
 */
export interface Protector {
    protect(data: Buffer): Promise<Buffer>;
    unprotect(data: Buffer): Promise<Buffer>;
}

const Entropy = 'fno-studio/1';

function powershell(mode: 'Protect' | 'Unprotect', input: Buffer): Promise<Buffer> {
    const script = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Security',
        '$in = [Console]::In.ReadToEnd().Trim()',
        `$entropy = [Text.Encoding]::UTF8.GetBytes('${Entropy}')`,
        `$out = [Security.Cryptography.ProtectedData]::${mode}([Convert]::FromBase64String($in), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
        '[Console]::Out.Write([Convert]::ToBase64String($out))',
    ].join('; ');
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve, reject) => {
        const child = execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
            (err, stdout) => {
                if (err) {
                    // Never the data: only that it failed.
                    reject(new Error(`Windows data protection (${mode.toLowerCase()}) failed.`));
                    return;
                }
                resolve(Buffer.from(stdout.trim(), 'base64'));
            });
        child.stdin?.end(input.toString('base64'));
    });
}

export const dpapi: Protector = {
    protect: data => powershell('Protect', data),
    unprotect: data => powershell('Unprotect', data),
};

/** A file whose content is DPAPI-protected; written through a temporary file and a rename. */
export class ProtectedFile {
    constructor(readonly file: string, private readonly protector: Protector) {}

    async read(): Promise<Buffer | undefined> {
        const data = await fs.readFile(this.file).catch(() => undefined);
        if (!data?.length) {
            return undefined;
        }
        return this.protector.unprotect(data).catch(() => undefined);
    }

    async write(data: Buffer): Promise<void> {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(temp, await this.protector.protect(data));
        await fs.rename(temp, this.file);
    }

    async remove(): Promise<void> {
        await fs.rm(this.file, { force: true });
    }

    async mtime(): Promise<number | undefined> {
        return (await fs.stat(this.file).catch(() => undefined))?.mtimeMs;
    }
}

import { execFile } from 'child_process';
import * as path from 'path';
import type { TokenProvider, TokenRequestOptions } from '../../upstream/xpp-vscode/core/src/host';
import { CloudError } from './errors';

/**
 * Sign-in of fno-cloud: the user's own Azure CLI sign-in, nothing else. Tokens come from
 * `az account get-access-token --resource <origin>` (tenant and account of the user's az sign-in) and are kept in this
 * process's memory until shortly before they expire: no token cache on disk. fno-cloud never signs in, never signs out
 * and never opens a browser: when az is missing or not signed in, tools answer NOT SIGNED IN and the user runs
 * `az login` in their own terminal.
 */

export interface SignedInAccount {
    username: string;
    tenantId?: string;
    source: 'Azure CLI';
}

export type AzAccountState =
    | { state: 'signed-in'; account: SignedInAccount }
    | { state: 'not-signed-in' }
    | { state: 'missing' };

export interface AzToken {
    token: string;
    /** Epoch milliseconds; undefined when az didn't say. */
    expiresAt?: number;
}

/** Azure CLI as a token source; never signs in or out. */
export interface AzureCli {
    account(): Promise<AzAccountState>;
    token(resource: string): Promise<AzToken | undefined>;
}

const HttpsOrigin = /^https:\/\/[a-z0-9][a-z0-9.-]*(:\d+)?$/i;

/** The origin of a resource URL (https only), the form az --resource takes. */
export function resourceOrigin(resource: string): string {
    let origin: string;
    try {
        origin = new URL(resource).origin;
    } catch {
        throw new CloudError('INVALID INPUT', `Not a resource URL: ${resource.slice(0, 100)}`);
    }
    if (!HttpsOrigin.test(origin)) {
        throw new CloudError('INVALID INPUT', `Only https resources get tokens: ${origin}`);
    }
    return origin;
}

export const GlobalDiscovery = 'https://globaldisco.crm.dynamics.com';

export const AzLoginHint = 'Ask the user to open a terminal and run `az login` (they sign in in their browser), then try again. '
    + 'Never run az login yourself and never ask for a password, a code or a token in the chat.';
export const AzInstallHint = 'Ask the user to install the Azure CLI (https://aka.ms/installazurecliwindows), then open a terminal and run `az login` '
    + '(they sign in in their browser), then try again. Never run az login yourself and never ask for credentials in the chat.';

/** Tokens are reused until this long before they expire. */
const ExpiryMarginMs = 5 * 60_000;
/** Without an expiry from az, a token is reused this long. */
const DefaultLifetimeMs = 30 * 60_000;

export class SignIn implements TokenProvider {
    private readonly tokens = new Map<string, { token: string; until: number }>();

    constructor(private readonly az: AzureCli, private readonly now: () => number = Date.now) {}

    /**
     * A token for the resource from the user's Azure CLI sign-in, or undefined. `interactive` is ignored on purpose:
     * nothing in fno-cloud starts a sign-in.
     */
    async getToken(resource: string, _options?: TokenRequestOptions): Promise<string | undefined> {
        const origin = resourceOrigin(resource);
        const cached = this.tokens.get(origin);
        if (cached && cached.until > this.now()) {
            return cached.token;
        }
        this.tokens.delete(origin);
        const result = await this.az.token(origin).catch(() => undefined);
        if (!result) {
            return undefined;
        }
        const until = (result.expiresAt ?? this.now() + DefaultLifetimeMs) - ExpiryMarginMs;
        if (until > this.now()) {
            this.tokens.set(origin, { token: result.token, until });
        }
        return result.token;
    }

    /** The Azure CLI account (never a token). */
    async status(): Promise<AzAccountState> {
        return this.az.account().catch(() => ({ state: 'missing' as const }));
    }

    async account(): Promise<SignedInAccount | undefined> {
        const status = await this.status();
        return status.state === 'signed-in' ? status.account : undefined;
    }

    /** The NOT SIGNED IN error for a resource, saying why: az missing, not signed in, or no token for this resource. */
    async notSignedIn(resource: string): Promise<CloudError> {
        const status = await this.status();
        if (status.state === 'missing') {
            return new CloudError('NOT SIGNED IN', 'The Azure CLI (az) is not installed or not on PATH; F&O Studio signs in only through it.', AzInstallHint);
        }
        if (status.state === 'not-signed-in') {
            return new CloudError('NOT SIGNED IN', 'The Azure CLI is not signed in.', AzLoginHint);
        }
        return new CloudError('NOT SIGNED IN', `The Azure CLI is signed in as ${status.account.username}${status.account.tenantId ? ` (tenant ${status.account.tenantId})` : ''} `
            + `but returns no token for ${resource} (another tenant, or the sign-in expired).`,
            'Ask the user to open a terminal and run `az login` (with `--tenant <the environment\'s tenant>` if it is another tenant), then try again. '
            + 'Never run az login yourself and never ask for credentials in the chat.');
    }
}

export interface AzRun {
    ok: boolean;
    stdout: string;
    /** az itself was not found. */
    missing?: boolean;
}

export type Run = (args: string[]) => Promise<AzRun>;

/** The only az commands fno-cloud runs. Anything else (login, logout, account set â€¦) is refused before a process starts. */
export function isAllowedAzCommand(args: readonly string[]): boolean {
    return args[0] === 'account' && (args[1] === 'show' || args[1] === 'get-access-token');
}

/** `az` through cmd.exe (az is a .cmd); arguments are fixed words and a checked https origin. */
export const runAz: Run = args => new Promise((resolve, reject) => {
    if (!isAllowedAzCommand(args)) {
        reject(new Error(`Refused az command: ${args.slice(0, 2).join(' ')}`));
        return;
    }
    const comspec = process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    execFile(comspec, ['/d', '/c', 'az', ...args], {
        windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024,
        env: { ...process.env, AZURE_CORE_NO_COLOR: '1', AZURE_CORE_ONLY_SHOW_ERRORS: '1' },
    }, (err, stdout, stderr) => {
        const code: unknown = (err as { code?: unknown } | null)?.code;
        const missing = !!err && (code === 9009 || /is not recognized as an internal or external command/i.test(String(stderr ?? '')));
        resolve({ ok: !err, stdout: String(stdout ?? ''), missing });
    });
});

const TokenText = /^[A-Za-z0-9\-._~+/]+=*$/;

/** Azure CLI as the token source. `az account show` must succeed first; its result is remembered for a minute. */
export function azureCli(run: Run = runAz): AzureCli {
    let known: { at: number; value: AzAccountState } | undefined;
    const account = async (): Promise<AzAccountState> => {
        if (known && Date.now() - known.at < 60_000) {
            return known.value;
        }
        const shown = await run(['account', 'show', '--output', 'json']);
        let value: AzAccountState = { state: shown.missing ? 'missing' : 'not-signed-in' };
        if (shown.ok) {
            try {
                const json = JSON.parse(shown.stdout);
                if (json?.user?.name) {
                    value = { state: 'signed-in', account: { username: String(json.user.name), tenantId: json.tenantId, source: 'Azure CLI' } };
                }
            } catch {
                // not signed in
            }
        }
        known = { at: Date.now(), value };
        return value;
    };
    return {
        account,
        token: async resource => {
            if ((await account()).state !== 'signed-in') {
                return undefined;
            }
            const result = await run(['account', 'get-access-token', '--resource', resourceOrigin(resource), '--output', 'json']);
            if (!result.ok) {
                return undefined;
            }
            try {
                const json = JSON.parse(result.stdout);
                const token = String(json?.accessToken ?? '');
                if (!TokenText.test(token)) {
                    return undefined;
                }
                const epoch = Number(json.expires_on);
                const expiresAt = Number.isFinite(epoch) && epoch > 0 ? epoch * 1000 : (json.expiresOn ? Date.parse(json.expiresOn) : NaN);
                return { token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined };
            } catch {
                return undefined;
            }
        },
    };
}

import { execFile } from 'child_process';
import * as path from 'path';
import type { AccountInfo, ICachePlugin, TokenCacheContext } from '@azure/msal-node';
import type { TokenProvider, TokenRequestOptions } from '../../upstream/xpp-vscode/core/src/host';
import { CloudError, redact } from './errors';
import { ProtectedFile, Protector } from './dpapi';

/**
 * Sign-in of fno-cloud. Two sources, both without a secret ever passing through the chat or a terminal:
 *  1. MSAL Node with the plugin option clientId (a public client app registration): interactive sign-in in the system
 *     browser (authorization code + PKCE, loopback redirect http://localhost), started only by xpp_sign_in; afterwards
 *     tokens come silently from the DPAPI-protected cache (refresh token). Never device code, never username/password.
 *  2. Azure CLI, only when `az account show` already succeeds silently (the user signed in to az on their own); the
 *     plugin never runs `az login`.
 * Tool calls never open a browser: getToken is silent whatever `interactive` says; NOT SIGNED IN tells the model to call
 * xpp_sign_in, which the user sees and completes in the browser.
 */

export interface SignedInAccount {
    username: string;
    source: 'browser sign-in' | 'Azure CLI';
    tenantId?: string;
}

/** The parts of MSAL's PublicClientApplication fno-cloud uses (a fake in tests). */
export interface MsalClient {
    getAccounts(): Promise<AccountInfo[]>;
    acquireTokenSilent(request: { account: AccountInfo; scopes: string[] }): Promise<{ accessToken: string } | null>;
    acquireTokenInteractive(request: {
        scopes: string[];
        openBrowser: (url: string) => Promise<void>;
        successTemplate: string;
        errorTemplate: string;
        prompt?: string;
    }): Promise<{ accessToken: string; account: AccountInfo | null }>;
    removeAccount(account: AccountInfo): Promise<void>;
}

/** Azure CLI as a token source; never signs in. */
export interface AzureCli {
    account(): Promise<{ username: string; tenantId?: string } | undefined>;
    token(resource: string): Promise<string | undefined>;
}

const HttpsOrigin = /^https:\/\/[a-z0-9][a-z0-9.-]*(:\d+)?$/i;

/** The origin of a resource URL (https only), the form scopes and az --resource take. */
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

export const scopeFor = (resource: string) => `${resourceOrigin(resource)}/.default`;

const Page = (title: string, text: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>`
    + `<body style="font-family:Segoe UI,sans-serif;margin:3em"><h2>${title}</h2><p>${text}</p></body></html>`;
const SuccessPage = Page('Signed in to F&O Studio', 'You can close this window and go back to Claude.');
const ErrorPage = Page('F&O Studio sign-in failed', 'Close this window and go back to Claude; it shows what to do next.');

/** Opens a URL in the default browser (no shell: the URL is one argument). */
export function openInBrowser(url: string): Promise<void> {
    if (!/^https:\/\//i.test(url)) {
        return Promise.reject(new Error('Refused to open a non-https URL.'));
    }
    const rundll = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe');
    return new Promise((resolve, reject) => execFile(rundll, ['url.dll,FileProtocolHandler', url], { windowsHide: true }, err => err ? reject(err) : resolve()));
}

export interface SignInOptions {
    msal?: MsalClient;
    az?: AzureCli;
    /** Why there is no MSAL client (no clientId, invalid option); shown by xpp_sign_in. */
    msalMissing?: string;
    openBrowser?: (url: string) => Promise<void>;
    /** Resource signed in to when xpp_sign_in names none: Dataverse's global discovery service. */
    defaultResource?: string;
}

export const GlobalDiscovery = 'https://globaldisco.crm.dynamics.com';

export class SignIn implements TokenProvider {
    constructor(private readonly options: SignInOptions) {}

    get browserSignInAvailable(): boolean {
        return !!this.options.msal;
    }

    /**
     * A token without user interaction, or undefined. `interactive` is ignored on purpose: only xpp_sign_in opens the
     * browser, so a tool never pops up a sign-in the user didn't ask for.
     */
    async getToken(resource: string, _options?: TokenRequestOptions): Promise<string | undefined> {
        const scope = scopeFor(resource);
        const msal = this.options.msal;
        if (msal) {
            const account = (await msal.getAccounts().catch(() => []))[0];
            if (account) {
                const result = await msal.acquireTokenSilent({ account, scopes: [scope] }).catch(() => null);
                if (result?.accessToken) {
                    return result.accessToken;
                }
            }
        }
        return this.options.az?.token(resourceOrigin(resource)).catch(() => undefined);
    }

    async account(): Promise<SignedInAccount | undefined> {
        const msalAccount = this.options.msal ? (await this.options.msal.getAccounts().catch(() => []))[0] : undefined;
        if (msalAccount) {
            return { username: msalAccount.username, tenantId: msalAccount.tenantId, source: 'browser sign-in' };
        }
        const az = await this.options.az?.account().catch(() => undefined);
        return az && { username: az.username, tenantId: az.tenantId, source: 'Azure CLI' };
    }

    /**
     * Interactive sign-in in the system browser (MSAL, PKCE, loopback redirect). Resolves when the user finished it in
     * the browser. Without a client ID it can only report what is possible.
     */
    async signInInteractive(resource?: string): Promise<SignedInAccount> {
        const msal = this.options.msal;
        if (!msal) {
            const az = await this.options.az?.account().catch(() => undefined);
            if (az) {
                return { username: az.username, tenantId: az.tenantId, source: 'Azure CLI' };
            }
            throw new CloudError('NOT SIGNED IN', `Browser sign-in is not configured: ${this.options.msalMissing ?? 'the plugin option "clientId" is empty'}.`,
                'Ask the user to set the plugin options "clientId" (and "tenant") to their Microsoft Entra app registration (see the plugin README, '
                + '"Sign-in"), or to sign in to the Azure CLI themselves in their own terminal. Never ask for a password or a token in the chat.');
        }
        const scope = scopeFor(resource ?? this.options.defaultResource ?? GlobalDiscovery);
        const result = await msal.acquireTokenInteractive({
            scopes: [scope],
            openBrowser: this.options.openBrowser ?? openInBrowser,
            successTemplate: SuccessPage,
            errorTemplate: ErrorPage,
            prompt: 'select_account',
        });
        const account = result.account ?? (await msal.getAccounts())[0];
        if (!account) {
            throw new CloudError('FAILED', 'The sign-in finished without an account.');
        }
        return { username: account.username, tenantId: account.tenantId, source: 'browser sign-in' };
    }

    /** Removes the plugin's own sign-in (the token cache). Azure CLI's sign-in is the user's and stays. */
    async signOut(): Promise<string> {
        const msal = this.options.msal;
        const accounts = msal ? await msal.getAccounts().catch(() => []) : [];
        for (const account of accounts) {
            await msal!.removeAccount(account);
        }
        const az = await this.options.az?.account().catch(() => undefined);
        return `Signed out${accounts.length ? ` ${accounts.map(a => a.username).join(', ')}` : ''}: the plugin's token cache is empty.`
            + (az ? ` Azure CLI is still signed in as ${az.username} (the user's own sign-in; fno-cloud uses it as a fallback). To stop that, the user runs "az logout" themselves.` : '');
    }
}

/** MSAL's cache in a DPAPI-protected file, reloaded when another fno-cloud process changed it. */
export class ProtectedCachePlugin implements ICachePlugin {
    private loaded: number | undefined;
    private readonly file: ProtectedFile;

    constructor(file: string, protector: Protector) {
        this.file = new ProtectedFile(file, protector);
    }

    async beforeCacheAccess(context: TokenCacheContext): Promise<void> {
        const mtime = await this.file.mtime();
        if (mtime === undefined || mtime === this.loaded) {
            return;
        }
        const data = await this.file.read();
        if (data) {
            context.tokenCache.deserialize(data.toString('utf8'));
        }
        this.loaded = mtime;
    }

    async afterCacheAccess(context: TokenCacheContext): Promise<void> {
        if (!context.cacheHasChanged) {
            return;
        }
        await this.file.write(Buffer.from(context.tokenCache.serialize(), 'utf8'));
        this.loaded = await this.file.mtime();
    }
}

export interface MsalSetup {
    clientId: string;
    tenant?: string;
    cacheFile: string;
    protector: Protector;
}

/** The real MSAL Node public client with the protected cache (loaded lazily: the bundle starts fast without it). */
export function createMsalClient(setup: MsalSetup): MsalClient {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PublicClientApplication, LogLevel } = require('@azure/msal-node') as typeof import('@azure/msal-node');
    const app = new PublicClientApplication({
        auth: { clientId: setup.clientId, authority: `https://login.microsoftonline.com/${setup.tenant ?? 'organizations'}` },
        cache: { cachePlugin: new ProtectedCachePlugin(setup.cacheFile, setup.protector) },
        system: {
            loggerOptions: {
                // MSAL's own log never reaches stdout (the protocol) and holds no personal data.
                logLevel: LogLevel.Warning,
                piiLoggingEnabled: false,
                loggerCallback: (_level, message) => process.stderr.write(`[fno-cloud] msal: ${redact(message)}\n`),
            },
        },
    });
    const cache = app.getTokenCache();
    return {
        getAccounts: () => cache.getAllAccounts(),
        acquireTokenSilent: request => app.acquireTokenSilent(request),
        acquireTokenInteractive: request => app.acquireTokenInteractive(request as Parameters<typeof app.acquireTokenInteractive>[0]),
        removeAccount: account => cache.removeAccount(account),
    };
}

type Run = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

/** `az` through cmd.exe (az is a .cmd); arguments are fixed words and a checked https origin. */
const runAz: Run = args => new Promise(resolve => {
    const comspec = process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    execFile(comspec, ['/d', '/c', 'az', ...args], { windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024, env: { ...process.env, AZURE_CORE_NO_COLOR: '1', AZURE_CORE_ONLY_SHOW_ERRORS: '1' } },
        (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? '') }));
});

/** Azure CLI as a fallback token source. `az account show` is checked first and must succeed silently. */
export function azureCli(run: Run = runAz): AzureCli {
    let known: { at: number; value: { username: string; tenantId?: string } | undefined } | undefined;
    const account = async () => {
        if (known && Date.now() - known.at < 5 * 60_000) {
            return known.value;
        }
        const shown = await run(['account', 'show', '--output', 'json']);
        let value: { username: string; tenantId?: string } | undefined;
        if (shown.ok) {
            try {
                const json = JSON.parse(shown.stdout);
                value = json?.user?.name ? { username: String(json.user.name), tenantId: json.tenantId } : undefined;
            } catch {
                value = undefined;
            }
        }
        known = { at: Date.now(), value };
        return value;
    };
    return {
        account,
        token: async resource => {
            if (!await account()) {
                return undefined;
            }
            const result = await run(['account', 'get-access-token', '--resource', resourceOrigin(resource), '--query', 'accessToken', '--output', 'tsv']);
            const token = result.stdout.trim();
            return result.ok && /^[A-Za-z0-9\-._~+/]+=*$/.test(token) ? token : undefined;
        },
    };
}

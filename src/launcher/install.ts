import { createHash, randomBytes } from 'crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';
import { LauncherError, Log } from './log';
import { extractZip } from './zip';

/** server-manifest.json: the F&O Studio server release the plugin version is pinned to. */
export interface ServerManifest {
    version: string;
    file: string;
    url: string;
    sha256: string;
    exe: string;
}

export const ServerExe = 'XppVsCode.Server.exe';
const ReleasePrefix = 'https://github.com/nazmolla/xpp-vscode/releases/download/';
const Marker = '.fno-studio-server.json';

/** Reads and checks server-manifest.json: the download URL must be an xpp-vscode release asset on github.com. */
export function loadManifest(file: string): ServerManifest {
    let json: any;
    try {
        json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
        throw new LauncherError(`The server manifest ${file} is not readable: ${(err as Error).message}`);
    }
    return checkManifest(json);
}

export function checkManifest(json: any): ServerManifest {
    const problems: string[] = [];
    if (typeof json?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(json.version)) problems.push('version must be X.Y.Z');
    if (typeof json?.file !== 'string' || !/^[\w.-]+\.zip$/.test(json.file)) problems.push('file must be a .zip file name');
    if (typeof json?.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(json.sha256)) problems.push('sha256 must be 64 hex digits');
    if (typeof json?.exe !== 'string' || !/^[\w.-]+\.exe$/.test(json.exe)) problems.push('exe must be an .exe file name');
    if (typeof json?.url !== 'string' || !json.url.startsWith(ReleasePrefix)
        || json.url !== `${ReleasePrefix}v${json.version}/${json.file}`) {
        problems.push(`url must be ${ReleasePrefix}v<version>/<file>`);
    }
    if (problems.length) {
        throw new LauncherError(`Invalid server manifest: ${problems.join('; ')}.`);
    }
    return { version: json.version, file: json.file, url: json.url, sha256: json.sha256.toLowerCase(), exe: json.exe };
}

/** %LOCALAPPDATA%\fno-studio (FNO_STUDIO_CACHE, else FNO_STUDIO_HOME, overrides it). */
export function cacheRoot(env: NodeJS.ProcessEnv): string {
    const override = env.FNO_STUDIO_CACHE?.trim() || env.FNO_STUDIO_HOME?.trim();
    if (override) {
        return path.resolve(override);
    }
    if (!env.LOCALAPPDATA) {
        throw new LauncherError('LOCALAPPDATA is not set: no folder for the server cache.');
    }
    return path.join(env.LOCALAPPDATA, 'fno-studio');
}

export const serverFolder = (root: string, version: string) => path.join(root, 'server', version);

/** The cached server of this manifest, when it was installed completely from the same archive. */
export function cachedServer(root: string, manifest: ServerManifest): string | undefined {
    const dir = serverFolder(root, manifest.version);
    const exe = path.join(dir, manifest.exe);
    try {
        const marker = JSON.parse(readFileSync(path.join(dir, Marker), 'utf8'));
        return marker.sha256 === manifest.sha256 && statSync(exe).isFile() ? exe : undefined;
    } catch {
        return undefined;
    }
}

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * Installs a downloaded server archive: refuses it unless its SHA-256 matches the manifest, extracts it into a new
 * folder next to the cache entry and moves that folder into place in one rename (another launcher may race us).
 */
export function installServer(zip: Buffer, manifest: ServerManifest, root: string): string {
    const actual = sha256(zip);
    if (actual !== manifest.sha256) {
        throw new LauncherError(`Refused the server download ${manifest.file}: SHA-256 ${actual} does not match the plugin's manifest (${manifest.sha256}).`,
            'The download was changed or corrupted. Nothing was installed. Try again later, or report it.');
    }
    const dir = serverFolder(root, manifest.version);
    const staging = `${dir}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
        extractZip(zip, staging);
        if (!existsSync(path.join(staging, manifest.exe))) {
            throw new LauncherError(`The server archive ${manifest.file} has no ${manifest.exe} at its root.`);
        }
        writeFileSync(path.join(staging, Marker), JSON.stringify({ version: manifest.version, sha256: manifest.sha256, file: manifest.file }, null, 2));
        if (existsSync(dir) && !cachedServer(root, manifest)) {
            rmSync(dir, { recursive: true, force: true });
        }
        renameWithRetry(staging, dir, () => !!cachedServer(root, manifest));
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
    const exe = cachedServer(root, manifest);
    if (!exe) {
        throw new LauncherError(`The server could not be installed into ${dir}.`);
    }
    return exe;
}

/**
 * Moves the staged install into place. Windows can refuse the rename for a moment right after the files were written
 * (an antivirus or indexer still holds one: EPERM/EACCES/EBUSY), so it retries for up to 3 s. Another launcher that
 * installed the same version meanwhile counts as success.
 */
function renameWithRetry(from: string, to: string, installedByOther: () => boolean): void {
    for (let attempt = 0; ; attempt++) {
        try {
            renameSync(from, to);
            return;
        } catch (err) {
            if (installedByOther()) {
                return;
            }
            const code = (err as NodeJS.ErrnoException).code;
            if (attempt >= 30 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
                throw err;
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
    }
}

export type Fetch = (url: string, init: { signal: AbortSignal; redirect: 'follow' }) => Promise<{
    ok: boolean; status: number; statusText: string; url: string; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Downloads over HTTPS without credentials, with a timeout and a size limit. */
export async function download(url: string, options: { fetch?: Fetch; timeoutMs?: number; maxBytes?: number } = {}): Promise<Buffer> {
    if (!url.startsWith('https://')) {
        throw new LauncherError(`Refused to download over a non-HTTPS URL: ${url}`);
    }
    const maxBytes = options.maxBytes ?? 200 * 1024 * 1024;
    const fetcher = options.fetch ?? (globalThis.fetch as unknown as Fetch);
    let response: Awaited<ReturnType<Fetch>>;
    try {
        response = await fetcher(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 180_000), redirect: 'follow' });
    } catch (err) {
        throw new LauncherError(`Download of ${url} failed: ${(err as Error).message}`, 'Check the network connection (github.com must be reachable).');
    }
    if (!response.ok) {
        throw new LauncherError(`Download of ${url} failed: HTTP ${response.status} ${response.statusText}`);
    }
    if (!response.url.startsWith('https://')) {
        throw new LauncherError(`Download of ${url} was redirected to a non-HTTPS URL.`);
    }
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > maxBytes) {
        throw new LauncherError(`Download of ${url} is ${length} bytes (limit ${maxBytes}).`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) {
        throw new LauncherError(`Download of ${url} is ${data.length} bytes (limit ${maxBytes}).`);
    }
    return data;
}

export interface ServerLocation {
    exe: string;
    source: string;
    version?: string;
}

/** The server to start: XPP_SERVER_EXE, else the cached release, else the release downloaded, verified and cached now. */
export async function ensureServer(manifest: ServerManifest, env: NodeJS.ProcessEnv, log: Log, fetch?: Fetch): Promise<ServerLocation> {
    const override = env.XPP_SERVER_EXE?.trim();
    if (override) {
        if (!existsSync(override)) {
            throw new LauncherError(`XPP_SERVER_EXE does not exist: ${override}`);
        }
        return { exe: path.resolve(override), source: 'XPP_SERVER_EXE' };
    }
    const root = cacheRoot(env);
    const cached = cachedServer(root, manifest);
    if (cached) {
        return { exe: cached, source: 'cache', version: manifest.version };
    }
    log(`Downloading the F&O Studio server ${manifest.version} from ${manifest.url} (first start of this version).`);
    const started = Date.now();
    const zip = await download(manifest.url, { fetch });
    const exe = installServer(zip, manifest, root);
    log(`Server ${manifest.version} verified (SHA-256) and installed in ${path.dirname(exe)} (${zip.length} bytes, ${Date.now() - started} ms).`);
    pruneServers(root, manifest.version, log);
    return { exe, source: 'downloaded', version: manifest.version };
}

/** Keeps the current server version and the newest older one (for rollback); removes the rest and stale staging folders. */
export function pruneServers(root: string, keep: string, log?: Log): void {
    const base = path.join(root, 'server');
    let names: string[];
    try {
        names = readdirSync(base);
    } catch {
        return;
    }
    const versions = names.filter(n => /^\d+\.\d+\.\d+$/.test(n) && n !== keep)
        .sort((a, b) => compare(b, a));
    const remove = [...versions.slice(1), ...names.filter(n => /\.tmp-\d+-[0-9a-f]+$/.test(n) && isOld(path.join(base, n)))];
    for (const name of remove) {
        try {
            rmSync(path.join(base, name), { recursive: true, force: true });
            log?.(`Removed old server folder ${name}.`);
        } catch {
            // in use by a running server: left for the next start
        }
    }
}

function compare(a: string, b: string): number {
    const x = a.split('.').map(Number), y = b.split('.').map(Number);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function isOld(dir: string): boolean {
    try {
        return Date.now() - statSync(dir).mtimeMs > 60 * 60 * 1000;
    } catch {
        return false;
    }
}

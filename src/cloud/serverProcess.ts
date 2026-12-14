import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import type { DataTransport } from '../../upstream/xpp-vscode/core/src/data/client';
import type { ObjectReader } from '../../upstream/xpp-vscode/core/src/tests';
import { redact } from './errors';

/**
 * fno-cloud's private F&O Studio server (XppVsCode.Server.exe) for what the cloud tools need from it: reading test
 * classes (bridge read_object) and, only when the plugin option allowData is on, business data (xpp/data, which exists
 * only with --allow-data). The model never talks to this process: it is not an MCP server of the session, and the
 * fno-studio MCP server the model drives never gets --allow-data. Started on first use, stopped when idle.
 */

export interface ServerLaunch {
    /** The executable (XppVsCode.Server.exe, or node for a test double). */
    command: string;
    /** Arguments before fno-cloud's own (a test double's script). */
    prefix?: string[];
}

interface Pending {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: NodeJS.Timeout;
}

const IdleMs = 10 * 60_000;
const StartTimeoutMs = 300_000;
const RequestTimeoutMs = 180_000;

export class PrivateServer implements DataTransport, ObjectReader {
    private child: ChildProcessWithoutNullStreams | undefined;
    private starting: Promise<void> | undefined;
    private key: string | undefined;
    private buffer = '';
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    private idle: NodeJS.Timeout | undefined;

    /**
     * launch: where the server is (resolved on first use: it may be downloaded); configFile: the active environment's
     * configuration; allowData: start with --allow-data.
     */
    constructor(
        private readonly launch: () => Promise<ServerLaunch>,
        private readonly configFile: () => Promise<string>,
        private readonly allowData: boolean,
        private readonly log: (line: string) => void,
    ) {}

    async bridge(action: 'read_object', body: { objectType: 'AxClass'; objectName: string }): Promise<any> {
        const raw = await this.request('xpp/bridge', { action, body });
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    }

    async data(action: string, body: object, timeoutMs = RequestTimeoutMs): Promise<any> {
        if (!this.allowData) {
            throw new Error('Business data is off (plugin option allowData).');
        }
        const raw = await this.request('xpp/data', { action, body }, timeoutMs);
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    }

    stop(): void {
        clearTimeout(this.idle);
        this.child?.kill();
        this.child = undefined;
        this.starting = undefined;
        this.key = undefined;
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error('The F&O Studio server stopped.'));
        }
        this.pending.clear();
    }

    private async ensure(): Promise<void> {
        const config = await this.configFile();
        if (this.child && this.key !== config) {
            // The active environment changed: its metadata is another configuration.
            this.stop();
        }
        if (this.child) {
            return;
        }
        this.starting ??= this.start(config).catch(err => {
            this.stop();
            throw err;
        }).finally(() => { this.starting = undefined; });
        return this.starting;
    }

    private async start(config: string): Promise<void> {
        const launch = await this.launch();
        const args = [...launch.prefix ?? [], '--config', config, ...this.allowData ? ['--allow-data'] : []];
        this.log(`starting the private F&O Studio server${this.allowData ? ' (business data on)' : ''} for ${config}`);
        const child = spawn(launch.command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        this.key = config;
        this.buffer = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => this.onData(chunk));
        child.stderr.on('data', (chunk: Buffer) => {
            for (const line of chunk.toString().split(/\r?\n/).filter(Boolean)) {
                this.log(`server: ${redact(line).slice(0, 400)}`);
            }
        });
        child.on('exit', code => {
            if (this.child === child) {
                this.log(`private server exited (${code})`);
                this.stop();
            }
        });
        child.on('error', err => {
            if (this.child === child) {
                this.log(`private server could not run: ${err.message}`);
                this.stop();
            }
        });
        await this.send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fno-cloud', version: '0' } }, StartTimeoutMs);
    }

    private async request(method: string, params: object, timeoutMs = RequestTimeoutMs): Promise<unknown> {
        await this.ensure();
        clearTimeout(this.idle);
        try {
            return await this.send(method, params, timeoutMs);
        } finally {
            this.idle = setTimeout(() => this.stop(), IdleMs);
            this.idle.unref();
        }
    }

    private send(method: string, params: object, timeoutMs: number): Promise<unknown> {
        const child = this.child;
        if (!child) {
            return Promise.reject(new Error('The F&O Studio server is not running.'));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`The F&O Studio server did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }

    private onData(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (!line) {
                continue;
            }
            let message: { id?: number; result?: unknown; error?: { message: string } };
            try {
                message = JSON.parse(line);
            } catch {
                continue;
            }
            const pending = message.id === undefined ? undefined : this.pending.get(message.id);
            if (!pending) {
                continue;
            }
            this.pending.delete(message.id!);
            clearTimeout(pending.timer);
            if (message.error) {
                pending.reject(new Error(message.error.message));
            } else {
                pending.resolve(message.result);
            }
        }
    }
}

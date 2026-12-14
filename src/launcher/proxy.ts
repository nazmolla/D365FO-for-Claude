import { Readable, Writable } from 'stream';
import { Log } from './log';
import { StudioContext, StudioServices, StudioTool, studioTools, toolResultText } from './studio/tools';

/**
 * The launcher between Claude and XppVsCode.Server.exe: MCP over stdio (one JSON-RPC message per line) passes through
 * unchanged, except
 * - tools/list answers get the plugin's studio tools appended (the ones that change something only when changes are
 *   allowed; a server tool of the same name wins);
 * - tools/call of a studio tool is answered here. Studio tools call the same server process through its own requests
 *   (xpp/bridge, xpp/lang, tools/call) with ids of their own, whose answers never reach Claude. So they share the server's
 *   metadata, its --read-only policy and its agent rules (ownership, scope, checkpoints).
 */

const InternalPrefix = 'fno-studio:';
const InternalTimeoutMs = 600_000;

interface Pending {
    resolve: (value: any) => void;
    reject: (reason: Error) => void;
    timer: NodeJS.Timeout;
}

export interface ProxyOptions {
    readOnly: boolean;
    services: StudioServices;
    log: Log;
    tools?: StudioTool[];
}

export class StudioProxy {
    private readonly pending = new Map<string, Pending>();
    private readonly listRequests = new Set<string>();
    private nextId = 1;
    private readonly tools: Map<string, StudioTool>;
    private readonly context: StudioContext;

    constructor(private readonly toClient: Writable, private readonly toServer: Writable, private readonly options: ProxyOptions) {
        this.tools = new Map((options.tools ?? studioTools()).map(t => [t.name, t]));
        this.context = {
            readOnly: options.readOnly,
            ...options.services,
            bridge: (action, body) => this.internal('xpp/bridge', { action, body: body ?? {} }).then(parseResult),
            lang: (action, body) => this.internal('xpp/lang', { action, body: body ?? {} }).then(parseResult),
            tool: async (name, args) => {
                const result = await this.internal('tools/call', { name, arguments: args ?? {} });
                return { text: toolResultText(result), isError: !!result?.isError };
            },
            log: options.log,
        };
    }

    /** Lines from Claude. */
    fromClient(line: string): void {
        const message = tryParse(line);
        if (message?.method === 'tools/call' && this.tools.has(message.params?.name) && message.id !== undefined) {
            void this.callStudioTool(message.id, message.params.name, message.params.arguments ?? {});
            return;
        }
        if (message?.method === 'tools/list' && message.id !== undefined) {
            this.listRequests.add(JSON.stringify(message.id));
        }
        this.write(this.toServer, line);
    }

    /** Lines from the server. */
    fromServer(line: string): void {
        const message = tryParse(line);
        if (message && typeof message.id === 'string' && message.id.startsWith(InternalPrefix)) {
            const pending = this.pending.get(message.id);
            if (pending) {
                this.pending.delete(message.id);
                clearTimeout(pending.timer);
                if (message.error) {
                    pending.reject(new Error(message.error.message ?? 'The F&O Studio server refused the request.'));
                } else {
                    pending.resolve(message.result);
                }
            }
            return;
        }
        const key = message && message.id !== undefined ? JSON.stringify(message.id) : undefined;
        if (key && this.listRequests.delete(key) && Array.isArray(message.result?.tools)) {
            const names = new Set(message.result.tools.map((t: { name: string }) => t.name));
            for (const tool of this.tools.values()) {
                if (!names.has(tool.name) && !(tool.changes && this.options.readOnly)) {
                    message.result.tools.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
                }
            }
            this.write(this.toClient, JSON.stringify(message));
            return;
        }
        this.write(this.toClient, line);
    }

    /** The server stopped: internal requests fail. */
    close(): void {
        for (const [, p] of this.pending) {
            clearTimeout(p.timer);
            p.reject(new Error('The F&O Studio server stopped.'));
        }
        this.pending.clear();
    }

    private async callStudioTool(id: unknown, name: string, args: Record<string, unknown>): Promise<void> {
        const tool = this.tools.get(name)!;
        let text: string;
        let isError = false;
        if (tool.changes && this.options.readOnly) {
            text = `${name} changes metadata and F&O Studio runs read-only (the default). Ask the user to turn on the plugin option allowChanges if they want changes.`;
            isError = true;
        } else {
            try {
                const result = await tool.handler(args, this.context);
                text = typeof result === 'string' ? result : result.text;
                isError = typeof result === 'string' ? false : !!result.isError;
            } catch (err) {
                text = (err as Error).message || String(err);
                isError = true;
            }
        }
        this.write(this.toClient, JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError } }));
    }

    private internal(method: string, params: object): Promise<any> {
        const id = `${InternalPrefix}${this.nextId++}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`The F&O Studio server did not answer ${method} within ${InternalTimeoutMs / 1000} s.`));
            }, InternalTimeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.write(this.toServer, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        });
    }

    private write(stream: Writable, line: string): void {
        if (!stream.destroyed && stream.writable) {
            stream.write(line + '\n');
        }
    }
}

function tryParse(line: string): any {
    if (!line.startsWith('{')) {
        return undefined;
    }
    try {
        return JSON.parse(line);
    } catch {
        return undefined;
    }
}

/** xpp/bridge and xpp/lang answer with the action's JSON (an object, or a string holding it). */
function parseResult(raw: unknown): any {
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        } catch {
            return { success: false, message: raw };
        }
    }
    return raw ?? { success: false, message: 'No result.' };
}

/** Calls onLine for every complete line of the stream (newline-delimited JSON). */
export function readLines(stream: Readable, onLine: (line: string) => void, onEnd?: () => void): void {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            if (line.trim()) {
                onLine(line);
            }
        }
    });
    stream.on('end', () => {
        if (buffer.trim()) {
            onLine(buffer.trim());
        }
        buffer = '';
        onEnd?.();
    });
}

/** Wires a spawned server (stdio pipes) to this process's stdio through the proxy. */
export function attachProxy(child: { stdin: Writable; stdout: Readable; once(event: 'exit', listener: () => void): unknown }, input: Readable, output: Writable, options: ProxyOptions): StudioProxy {
    const proxy = new StudioProxy(output, child.stdin, options);
    readLines(input, line => proxy.fromClient(line), () => child.stdin.end());
    readLines(child.stdout, line => proxy.fromServer(line));
    child.once('exit', () => proxy.close());
    child.stdin.on('error', err => options.log(`server input: ${err.message}`));
    return proxy;
}

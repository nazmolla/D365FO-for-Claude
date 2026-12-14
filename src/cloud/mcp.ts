import { errorText, redact } from './errors';

/**
 * A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0, as Claude Code and Claude Desktop speak it):
 * initialize, ping, tools/list, tools/call, progress notifications and cancellation. stdout carries the protocol only;
 * logs go to stderr.
 */

export interface JsonSchema {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
    additionalProperties?: boolean;
}

export interface CallContext {
    signal: AbortSignal;
    /** Sends an MCP progress notification when the client asked for progress (a progressToken); else nothing. */
    progress(message: string): void;
}

export interface Tool {
    name: string;
    title?: string;
    description: string;
    inputSchema: JsonSchema;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
    /** Returns the text result; a thrown error becomes an error result (isError) with its code. */
    run(args: Record<string, unknown>, context: CallContext): Promise<string>;
}

export interface ServerInfo {
    name: string;
    version: string;
    instructions: string;
}

const SupportedVersions = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** Tool results are cut here: the model's context is the budget. */
export const MaxResultChars = 12_000;

type Message = { jsonrpc?: string; id?: number | string | null; method?: string; params?: any };

export class McpServer {
    private readonly running = new Map<string, AbortController>();
    private buffer = '';

    constructor(private readonly info: ServerInfo, private readonly tools: () => Tool[], private readonly write: (line: string) => void,
        private readonly log: (line: string) => void = () => undefined) {}

    /** Feeds stdin data; complete lines are handled. */
    receive(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) {
                void this.handleLine(line);
            }
        }
    }

    async handleLine(line: string): Promise<void> {
        let message: Message;
        try {
            message = JSON.parse(line);
        } catch {
            this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }
        if (Array.isArray(message)) {
            this.send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } });
            return;
        }
        const { id, method, params } = message;
        const isRequest = id !== undefined && id !== null;
        try {
            switch (method) {
                case 'initialize': {
                    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
                    this.reply(id, {
                        protocolVersion: SupportedVersions.includes(requested) ? requested : SupportedVersions[0],
                        capabilities: { tools: { listChanged: false } },
                        serverInfo: { name: this.info.name, version: this.info.version },
                        instructions: this.info.instructions,
                    });
                    return;
                }
                case 'ping':
                    this.reply(id, {});
                    return;
                case 'tools/list':
                    this.reply(id, {
                        tools: this.tools().map(t => ({
                            name: t.name, ...t.title ? { title: t.title } : {}, description: t.description, inputSchema: t.inputSchema,
                            ...t.annotations ? { annotations: t.annotations } : {},
                        })),
                    });
                    return;
                case 'tools/call':
                    await this.call(id, params);
                    return;
                case 'notifications/cancelled': {
                    const key = String(params?.requestId);
                    this.running.get(key)?.abort();
                    return;
                }
                default:
                    if (method?.startsWith('notifications/') || !isRequest) {
                        return;
                    }
                    this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method).slice(0, 80)}` } });
            }
        } catch (err) {
            if (isRequest) {
                this.send({ jsonrpc: '2.0', id, error: { code: -32603, message: redact((err as Error).message) } });
            }
        }
    }

    private async call(id: Message['id'], params: any): Promise<void> {
        const name = params?.name;
        const tool = this.tools().find(t => t.name === name);
        if (!tool) {
            // Tools that are switched off (business data) are unknown, not just hidden from the list.
            this.send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name).slice(0, 80)}` } });
            return;
        }
        const args = params?.arguments ?? {};
        const problem = validate(tool.inputSchema, args);
        if (problem) {
            this.reply(id, { content: [{ type: 'text', text: `INVALID INPUT: ${problem}` }], isError: true });
            return;
        }
        const controller = new AbortController();
        const key = String(id);
        this.running.set(key, controller);
        const token = params?._meta?.progressToken;
        let step = 0;
        const context: CallContext = {
            signal: controller.signal,
            progress: message => {
                if (token !== undefined && !controller.signal.aborted) {
                    this.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++step, message: redact(message).slice(0, 300) } });
                }
            },
        };
        let text: string;
        let isError = false;
        try {
            text = await tool.run(args, context);
        } catch (err) {
            text = errorText(err);
            isError = true;
            this.log(`${tool.name}: ${text.split('\n')[0]}`);
        } finally {
            this.running.delete(key);
        }
        if (controller.signal.aborted) {
            // A cancelled request gets no response (MCP).
            return;
        }
        text = redact(text);
        if (text.length > MaxResultChars) {
            text = `${text.slice(0, MaxResultChars)}\n… output cut at ${MaxResultChars} characters.`;
        }
        this.reply(id, { content: [{ type: 'text', text }], ...isError ? { isError: true } : {} });
    }

    private reply(id: Message['id'], result: unknown): void {
        if (id !== undefined && id !== null) {
            this.send({ jsonrpc: '2.0', id, result });
        }
    }

    private send(message: unknown): void {
        this.write(JSON.stringify(message) + '\n');
    }
}

/** Checks arguments against the tool's schema: object, required members, known members and their types. */
export function validate(schema: JsonSchema, args: unknown): string | undefined {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return 'arguments must be an object.';
    }
    const values = args as Record<string, unknown>;
    for (const name of schema.required ?? []) {
        if (values[name] === undefined || values[name] === null || values[name] === '') {
            return `"${name}" is required.`;
        }
    }
    for (const [name, value] of Object.entries(values)) {
        const property = schema.properties[name];
        if (!property) {
            if (schema.additionalProperties === false) {
                return `unknown argument "${name}".`;
            }
            continue;
        }
        const problem = checkType(property, value, name);
        if (problem) {
            return problem;
        }
    }
    return undefined;
}

function checkType(property: any, value: unknown, name: string): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    switch (property.type) {
        case 'string':
            if (typeof value !== 'string') return `"${name}" must be a string.`;
            if (property.enum && !property.enum.includes(value)) return `"${name}" must be one of ${property.enum.join(', ')}.`;
            if (property.maxLength && value.length > property.maxLength) return `"${name}" is longer than ${property.maxLength} characters.`;
            return undefined;
        case 'number':
        case 'integer':
            return typeof value === 'number' && Number.isFinite(value) ? undefined : `"${name}" must be a number.`;
        case 'boolean':
            return typeof value === 'boolean' ? undefined : `"${name}" must be true or false.`;
        case 'array': {
            if (!Array.isArray(value)) return `"${name}" must be an array.`;
            if (property.maxItems && value.length > property.maxItems) return `"${name}" has more than ${property.maxItems} items.`;
            for (const [i, item] of value.entries()) {
                const problem = property.items ? checkType(property.items, item, `${name}[${i}]`) : undefined;
                if (problem) return problem;
            }
            return undefined;
        }
        case 'object': {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return `"${name}" must be an object.`;
            if (property.properties) {
                const problem = validate({ type: 'object', properties: property.properties, required: property.required }, value);
                return problem ? `${name}: ${problem}` : undefined;
            }
            return undefined;
        }
        default:
            return undefined;
    }
}

import { azureCli, SignIn } from '../cloud/auth';

const Protocol = '2025-03-26';
const MaxBytes = 64 * 1024;
const MaxEvents = 32;

type Failure = 'NOT_SIGNED_IN' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'UNAVAILABLE'
    | 'REDIRECT_REFUSED' | 'HTTP_ERROR' | 'PROTOCOL_ERROR' | 'LIMIT_EXCEEDED'
    | 'TIMEOUT' | 'CONNECTION_FAILED';

export type ErpStatus =
    | { state: 'CONNECTED'; endpoint: string; protocolVersion: string; toolsAdvertised: boolean }
    | { state: 'INITIALIZED'; endpoint: string; protocolVersion: string; toolsAdvertised: boolean; pingSupported: false; next: string }
    | { state: Failure; endpoint: string; next: string };

export interface ErpStatusDependencies {
    signIn?: Pick<SignIn, 'getToken'>;
    fetch?: typeof globalThis.fetch;
    /** Whole check, including sign-in; at most 30 seconds. */
    timeoutMs?: number;
}

const Next: Record<Failure, string> = {
    NOT_SIGNED_IN: 'Ask the user to run az login in their own terminal for the intended tenant. Never request credentials in chat.',
    UNAUTHORIZED: 'Check the user sign-in, tenant and F&O token audience. Azure CLI bearer compatibility is community-tested, not guaranteed by Microsoft.',
    FORBIDDEN: 'Ask an administrator to review F&O user access and Allowed MCP clients for the Azure CLI client. This helper changes neither.',
    UNAVAILABLE: 'Verify that ERP MCP is enabled at the explicitly configured environment. Legacy HTTP+SSE is not supported by this helper.',
    REDIRECT_REFUSED: 'Verify the configured F&O origin. Redirects are never followed, even to the same host.',
    HTTP_ERROR: 'Check ERP MCP availability with the environment administrator. No upstream error text is returned.',
    PROTOCOL_ERROR: 'The endpoint did not complete the supported MCP initialization and ping protocol.',
    LIMIT_EXCEEDED: 'The endpoint exceeded the bounded status response limits.',
    TIMEOUT: 'The status check timed out. No retry or environment action was attempted.',
    CONNECTION_FAILED: 'The connection could not be validated. Check connectivity and TLS; no upstream diagnostics are returned.',
};

class StatusFailure extends Error {
    constructor(readonly state: Failure) { super(state); }
}
class PingUnsupported extends Error {}

/** Commercial-cloud F&O origins only. No aliases, ports, credentials, paths or URL normalization tricks. */
export function erpOrigin(value: string): string {
    if (typeof value !== 'string' || value.length > 255
        || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.operations\.dynamics\.com\/?$/i.test(value)) {
        throw new Error('ERP environment must be an explicit https://<environment>.operations.dynamics.com origin.');
    }
    return new URL(value).origin;
}

function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parse(text: string): unknown {
    try { return JSON.parse(text); } catch { throw new StatusFailure('PROTOCOL_ERROR'); }
}

function rpcResult(value: unknown, id: number, allowUnsupportedPing = false): Record<string, unknown> {
    if (allowUnsupportedPing && object(value) && value.jsonrpc === '2.0' && value.id === id
        && !('result' in value) && !('method' in value) && object(value.error)
        && value.error.code === -32601 && typeof value.error.message === 'string') {
        throw new PingUnsupported();
    }
    if (!object(value) || value.jsonrpc !== '2.0' || value.id !== id
        || 'error' in value || 'method' in value || !object(value.result)) {
        throw new StatusFailure('PROTOCOL_ERROR');
    }
    return value.result;
}

/**
 * Streamable HTTP JSON or SSE response. No server instructions, requests, links, event IDs or
 * notifications are acted on. The stream is cancelled as soon as the matching response arrives.
 */
export async function readMcpResponseResult(
    response: Response, id: number, signal: AbortSignal, maxBytes = MaxBytes, allowUnsupportedPing = false,
): Promise<Record<string, unknown>> {
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.body || (type !== 'application/json' && type !== 'text/event-stream')) {
        void response.body?.cancel().catch(() => {});
        throw new StatusFailure('PROTOCOL_ERROR');
    }
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    let events = 0;
    // SSE recognizes CR, LF and CRLF, including when a CRLF is split between chunks.
    let pendingCR = false;
    const normalize = (chunk: string, final: boolean): string => {
        if (pendingCR) {
            chunk = '\r' + chunk;
            pendingCR = false;
        }
        if (!final && chunk.endsWith('\r')) {
            pendingCR = true;
            chunk = chunk.slice(0, -1);
        }
        return chunk.replace(/\r\n?/g, '\n');
    };
    try {
        if (signal.aborted) { throw new StatusFailure('TIMEOUT'); }
        while (true) {
            const chunk = await reader.read();
            bytes += chunk.value?.byteLength ?? 0;
            if (bytes > maxBytes) { throw new StatusFailure('LIMIT_EXCEEDED'); }
            const decoded = decoder.decode(chunk.value, { stream: !chunk.done });
            text += type === 'text/event-stream' ? normalize(decoded, chunk.done) : decoded;
            if (type === 'text/event-stream') {
                let end: number;
                while ((end = text.indexOf('\n\n')) !== -1) {
                    if (++events > MaxEvents) { throw new StatusFailure('LIMIT_EXCEEDED'); }
                    const event = text.slice(0, end);
                    text = text.slice(end + 2);
                    const data = event.split('\n').filter(line => line.startsWith('data:'))
                        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
                    if (!data) { continue; }
                    const message = parse(data);
                    if (!object(message) || message.jsonrpc !== '2.0') { throw new StatusFailure('PROTOCOL_ERROR'); }
                    // Fail closed on server requests (sampling, roots, elicitation, etc.).
                    if ('method' in message) {
                        if ('id' in message || typeof message.method !== 'string') { throw new StatusFailure('PROTOCOL_ERROR'); }
                        continue; // Ignore notifications, including log messages containing sensitive text.
                    }
                    return rpcResult(message, id, allowUnsupportedPing);
                }
            }
            if (chunk.done) {
                if (type === 'application/json') { return rpcResult(parse(text), id, allowUnsupportedPing); }
                throw new StatusFailure('PROTOCOL_ERROR');
            }
        }
    } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
        reader.releaseLock();
    }
}

/**
 * Bind once to host-owned, explicitly configured environment settings, NOT to a model-selected tool
 * argument or active registry configuration. Calling the returned function makes at most three
 * protocol-only POSTs: initialize, notifications/initialized, ping. No tools/list or tools/call.
 *
 * This is a health probe, not a read-only proxy or a protection for other clients' write actions.
 */
export function createErpStatus(environment: string, dependencies: ErpStatusDependencies = {}): () => Promise<ErpStatus> {
    const origin = erpOrigin(environment); // Validate BEFORE auth or transport.
    const endpoint = `${origin}/mcp`;
    const timeoutMs = dependencies.timeoutMs ?? 15_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
        throw new Error('ERP status timeout must be between 1 and 30000 milliseconds.');
    }
    const signIn = dependencies.signIn ?? new SignIn(azureCli());
    const fetch = dependencies.fetch ?? globalThis.fetch;

    return async () => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new StatusFailure('TIMEOUT'));
            }, timeoutMs);
        });
        const probe = async (): Promise<ErpStatus> => {
            let token: string | undefined;
            try { token = await signIn.getToken(origin, { interactive: false }); }
            catch { throw new StatusFailure('NOT_SIGNED_IN'); }
            if (controller.signal.aborted) { throw new StatusFailure('TIMEOUT'); }
            if (!token || token.length > 32_768 || !/^[A-Za-z0-9\-._~+/]+=*$/.test(token)) {
                throw new StatusFailure('NOT_SIGNED_IN');
            }
            let session: string | undefined;
            // Deliberately private and closed over the endpoint: not an arbitrary JSON-RPC transport.
            const post = async (method: 'initialize' | 'notifications/initialized' | 'ping', id?: number) => {
                if (controller.signal.aborted) { throw new StatusFailure('TIMEOUT'); }
                const headers: Record<string, string> = {
                    Authorization: `Bearer ${token}`,
                    Accept: 'application/json, text/event-stream',
                    'Content-Type': 'application/json',
                };
                if (session) { headers['Mcp-Session-Id'] = session; }
                if (method !== 'initialize') { headers['MCP-Protocol-Version'] = Protocol; }
                const response = await fetch(endpoint, {
                    method: 'POST', headers, redirect: 'manual', credentials: 'omit',
                    referrerPolicy: 'no-referrer', signal: controller.signal,
                    body: JSON.stringify({
                        jsonrpc: '2.0', method, ...(id === undefined ? {} : { id }),
                        ...(method === 'initialize' ? { params: {
                            protocolVersion: Protocol, capabilities: {},
                            clientInfo: { name: 'fno-studio-erp-status', version: '0.1.0' },
                        } } : {}),
                    }),
                });
                if (controller.signal.aborted) {
                    void response.body?.cancel().catch(() => {});
                    throw new StatusFailure('TIMEOUT');
                }
                // Only ping's HTTP 400 body is parsed, bounded, to identify an exact method-not-found envelope.
                let failure: Failure | undefined;
                if (response.status >= 300 && response.status < 400) { failure = 'REDIRECT_REFUSED'; }
                else if (response.status === 401) { failure = 'UNAUTHORIZED'; }
                else if (response.status === 403) { failure = 'FORBIDDEN'; }
                else if (response.status === 404 || response.status === 405) { failure = 'UNAVAILABLE'; }
                else if (!response.ok && !(method === 'ping' && response.status === 400)) { failure = 'HTTP_ERROR'; }
                if (failure) {
                    void response.body?.cancel().catch(() => {});
                    throw new StatusFailure(failure);
                }
                if (method === 'notifications/initialized') {
                    void response.body?.cancel().catch(() => {});
                    if (response.status !== 202) { throw new StatusFailure('PROTOCOL_ERROR'); }
                    return {};
                }
                if (method === 'initialize') {
                    const assigned = response.headers.get('mcp-session-id');
                    if (assigned !== null) {
                        if (!/^[\x21-\x7e]{1,1024}$/.test(assigned)) {
                            void response.body?.cancel().catch(() => {});
                            throw new StatusFailure('PROTOCOL_ERROR');
                        }
                        session = assigned;
                    }
                }
                const result = await readMcpResponseResult(response, id!, controller.signal, MaxBytes, method === 'ping');
                if (!response.ok) throw new StatusFailure('PROTOCOL_ERROR');
                return result;
            };
            const initialized = await post('initialize', 1);
            if (initialized.protocolVersion !== Protocol || !object(initialized.capabilities)
                || !object(initialized.serverInfo) || typeof initialized.serverInfo.name !== 'string'
                || typeof initialized.serverInfo.version !== 'string') {
                throw new StatusFailure('PROTOCOL_ERROR');
            }
            await post('notifications/initialized');
            const info = { endpoint, protocolVersion: Protocol, toolsAdvertised: object(initialized.capabilities.tools) };
            try {
                const pong = await post('ping', 2);
                if (Object.keys(pong).length !== 0) { throw new StatusFailure('PROTOCOL_ERROR'); }
            } catch (error) {
                if (!(error instanceof PingUnsupported)) throw error;
                return { state: 'INITIALIZED', ...info, pingSupported: false,
                    next: 'Authentication and MCP initialization succeeded, but this server does not implement ping (-32601). '
                        + 'Ping did not pass. Verify required business access with a separate narrow read-only entity discovery; initialization is not authorization for business operations.' };
            }
            return {
                state: 'CONNECTED', ...info,
            };
        };
        try {
            return await Promise.race([probe(), expired]);
        } catch (error) {
            const state = controller.signal.aborted ? 'TIMEOUT'
                : error instanceof StatusFailure ? error.state : 'CONNECTION_FAILED';
            return { state, endpoint, next: Next[state] };
        } finally {
            if (timer !== undefined) { clearTimeout(timer); }
            controller.abort(); // Close any outstanding response stream. No retries or background polling.
        }
    };
}

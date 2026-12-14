import { randomBytes } from 'crypto';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'fs';
import * as path from 'path';
import type { Log, Progress } from '../../upstream/xpp-vscode/core/src/host';
import { CloudError, errorText, redact } from './errors';

/**
 * Long operations (deploy, database sync, tests, environment setup, browser sign-in) run in the background: the tool
 * that starts one returns an operation id at once (or the result, when it finished within a short wait), and
 * fno_operation_status waits at most 60 s per call, so no tool call outlives Claude's MCP timeout.
 */

export type OperationState = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface OperationContext {
    log: Log;
    progress: Progress;
    signal: AbortSignal;
}

export interface Operation {
    id: string;
    kind: string;
    title: string;
    /** Environment the operation works on; one environment-changing operation at a time per environment. */
    environment?: string;
    state: OperationState;
    startedAt: number;
    endedAt?: number;
    result?: string;
    lines: string[];
    progress?: string;
}

const MaxLines = 200;
const ShownLines = 15;
const MaxWaitSeconds = 60;
const MaxLogBytes = 1024 * 1024;

export class Operations {
    private readonly operations = new Map<string, Operation>();
    private readonly controllers = new Map<string, AbortController>();
    private readonly done = new Map<string, Promise<void>>();
    private readonly listeners = new Map<string, Set<(message: string) => void>>();

    /** logFile: operations.log for monitors (one line per event, no secrets); stderr: the server's log. */
    constructor(private readonly logFile?: string, private readonly stderr: (line: string) => void = () => undefined) {}

    /** The running operation that holds an environment, if any. */
    runningOn(environment: string): Operation | undefined {
        return [...this.operations.values()].find(o => o.state === 'running' && o.environment === environment);
    }

    start(kind: string, title: string, environment: string | undefined, work: (context: OperationContext) => Promise<string>): Operation {
        if (environment) {
            const running = this.runningOn(environment);
            if (running) {
                throw new CloudError('BUSY', `${running.title} (operation ${running.id}) runs on ${environment}.`,
                    `Call fno_operation_status with operationId ${running.id} and wait for it to end; never start another deploy, sync or test run meanwhile.`);
            }
        }
        const id = `op-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex')}`;
        const op: Operation = { id, kind, title, environment, state: 'running', startedAt: Date.now(), lines: [] };
        const controller = new AbortController();
        this.operations.set(id, op);
        this.controllers.set(id, controller);
        this.event(op, 'started', title);
        const context: OperationContext = {
            log: { line: text => this.line(op, text) },
            progress: { report: message => this.progress(op, message) },
            signal: controller.signal,
        };
        this.done.set(id, (async () => {
            try {
                op.result = redact(await work(context));
                op.state = controller.signal.aborted ? 'cancelled' : 'succeeded';
            } catch (err) {
                op.state = controller.signal.aborted ? 'cancelled' : 'failed';
                op.result = errorText(err);
            } finally {
                op.endedAt = Date.now();
                this.controllers.delete(id);
                this.event(op, op.state, op.result?.split('\n')[0] ?? '');
            }
        })());
        this.prune();
        return op;
    }

    get(id: string): Operation | undefined {
        return this.operations.get(id);
    }

    list(): Operation[] {
        return [...this.operations.values()].sort((a, b) => b.startedAt - a.startedAt);
    }

    /** Waits until the operation ends or waitSeconds (at most 60) pass, forwarding its progress to onProgress. */
    async wait(id: string, waitSeconds: number, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<Operation> {
        const op = this.operations.get(id);
        if (!op) {
            throw new CloudError('INVALID INPUT', `No operation ${id} in this session (operations live as long as the fno-cloud server).`,
                'Call fno_operation_status without an operationId to list the operations, or xpp_environment_status for the environment\'s own history.');
        }
        if (op.state !== 'running') {
            return op;
        }
        const seconds = Math.max(0, Math.min(MaxWaitSeconds, Number.isFinite(waitSeconds) ? waitSeconds : 30));
        const listeners = this.listeners.get(id) ?? new Set();
        this.listeners.set(id, listeners);
        if (onProgress) listeners.add(onProgress);
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                this.done.get(id),
                new Promise<void>(resolve => { timer = setTimeout(resolve, seconds * 1000); }),
                new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true })),
            ]);
        } finally {
            clearTimeout(timer);
            if (onProgress) listeners.delete(onProgress);
        }
        return op;
    }

    cancel(id: string): boolean {
        const controller = this.controllers.get(id);
        controller?.abort();
        return !!controller;
    }

    /** Bounded text of an operation for the model: state, result or progress, last log lines. */
    format(op: Operation): string {
        const seconds = Math.round(((op.endedAt ?? Date.now()) - op.startedAt) / 1000);
        const lines: string[] = [];
        if (op.state === 'running') {
            lines.push(`RUNNING: ${op.title} (operation ${op.id}, ${seconds} s so far)${op.progress ? `: ${op.progress}` : ''}`);
        } else if (op.state === 'succeeded') {
            lines.push(op.result ?? `SUCCEEDED: ${op.title}`, `(operation ${op.id}: ${op.title}, ${seconds} s)`);
        } else {
            // The result carries the error code (NOT SIGNED IN, BUSY, FAILED…) on its first line.
            lines.push(op.state === 'cancelled' ? `CANCELLED: ${op.title}. ${op.result ?? ''}`.trim() : op.result ?? 'FAILED',
                `(operation ${op.id}: ${op.title}, ${op.state} after ${seconds} s)`);
        }
        const tail = op.lines.slice(-ShownLines);
        if (tail.length && op.state !== 'succeeded') {
            lines.push('Last log lines:', ...tail.map(l => `  ${l}`));
        }
        if (op.state === 'running') {
            lines.push(`NEXT: call fno_operation_status with operationId ${op.id} (waitSeconds up to 60) until it ends.`);
        }
        return lines.join('\n');
    }

    private line(op: Operation, text: string): void {
        const clean = redact(text).slice(0, 500);
        op.lines.push(clean);
        if (op.lines.length > MaxLines) {
            op.lines.splice(0, op.lines.length - MaxLines);
        }
        this.stderr(`${op.id} ${clean}`);
    }

    private progress(op: Operation, message: string): void {
        const clean = redact(message).slice(0, 300);
        op.progress = clean;
        this.line(op, clean);
        this.event(op, 'progress', clean);
        for (const listener of this.listeners.get(op.id) ?? []) {
            listener(clean);
        }
    }

    private event(op: Operation, what: string, text: string): void {
        if (!this.logFile) {
            return;
        }
        try {
            mkdirSync(path.dirname(this.logFile), { recursive: true });
            if ((statSync(this.logFile, { throwIfNoEntry: false })?.size ?? 0) > MaxLogBytes) {
                renameSync(this.logFile, `${this.logFile}.1`);
            }
            appendFileSync(this.logFile, `${new Date().toISOString()} ${op.id} ${op.kind} ${what} ${redact(text).replace(/\s+/g, ' ').slice(0, 300)}\n`);
        } catch {
            // the log is for monitors only
        }
    }

    /** Keeps the 50 newest finished operations. */
    private prune(): void {
        const finished = this.list().filter(o => o.state !== 'running');
        for (const op of finished.slice(50)) {
            this.operations.delete(op.id);
            this.done.delete(op.id);
            this.listeners.delete(op.id);
        }
    }
}

import { execFile } from 'child_process';

/** What the launcher knows besides the server: the configuration and a git runner (tests replace it). */
export interface StudioServices {
    configFile: string;
    /** The project the server started with (it may have switched since: xpp_select_project). */
    projectFile?: string;
    /** The web client of the configuration's environment (CloudInstanceURL), when it has one. */
    finOpsUrl?: string;
    git(args: string[], cwd: string): Promise<string>;
}

/** What a studio tool can use: the F&O Studio server process it runs next to, and the launcher's services. */
export interface StudioContext extends StudioServices {
    readOnly: boolean;
    /** A bridge action's JSON result (success, message, ...). */
    bridge(action: string, body?: object): Promise<any>;
    /** A code intelligence action's JSON result. */
    lang(action: string, body?: object): Promise<any>;
    /** One of the server's own MCP tools. */
    tool(name: string, args?: object): Promise<{ text: string; isError: boolean }>;
    log(line: string): void;
}

export type ToolResult = string | { text: string; isError?: boolean };

export interface StudioTool {
    name: string;
    description: string;
    inputSchema: object;
    /** Changes metadata or project files: not listed and refused when the server runs read-only. */
    changes?: boolean;
    handler(args: Record<string, any>, ctx: StudioContext): Promise<ToolResult>;
}

/** Output budget of one tool answer: the model's context is the budget. */
export const MaxOutputChars = 40_000;

export function bounded(text: string, max = MaxOutputChars): string {
    return text.length <= max ? text : `${text.slice(0, max)}\n... (${text.length - max} more characters left out; narrow the request)`;
}

/** Text of a tools/call result. */
export function toolResultText(result: any): string {
    return Array.isArray(result?.content) ? result.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n') : '';
}

/** A bridge result that must have succeeded. */
export async function ok(ctx: StudioContext, action: string, body: object = {}): Promise<any> {
    const result = await ctx.bridge(action, body);
    if (!result || result.success === false) {
        throw new Error(`${action}: ${result?.message || result?.error || 'failed'}`);
    }
    return result;
}

export const NamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ElementNamePattern = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;
export const TypePattern = /^Ax[A-Za-z]+$/;

export function requireString(args: Record<string, any>, key: string, pattern?: RegExp): string {
    const value = typeof args[key] === 'string' ? args[key].trim() : '';
    if (!value) {
        throw new Error(`${key} is required.`);
    }
    if (pattern && !pattern.test(value)) {
        throw new Error(`${key} '${value}' is not valid.`);
    }
    return value;
}

export function optionalString(args: Record<string, any>, key: string, pattern?: RegExp): string | undefined {
    const value = typeof args[key] === 'string' ? args[key].trim() : '';
    if (!value) {
        return undefined;
    }
    if (pattern && !pattern.test(value)) {
        throw new Error(`${key} '${value}' is not valid.`);
    }
    return value;
}

export function stringArray(args: Record<string, any>, key: string, pattern?: RegExp): string[] | undefined {
    const value = args[key];
    if (value === undefined || value === null) {
        return undefined;
    }
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
        throw new Error(`${key} must be an array of strings.`);
    }
    const list = value.map((v: string) => v.trim()).filter(Boolean);
    const bad = pattern ? list.find(v => !pattern.test(v)) : undefined;
    if (bad) {
        throw new Error(`${key}: '${bad}' is not valid.`);
    }
    return list;
}

/** Compact JSON of a result without the envelope members, bounded. */
export function json(value: unknown, max = MaxOutputChars): string {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { success: _s, ...rest } = value as Record<string, unknown>;
        value = rest;
    }
    return bounded(JSON.stringify(value, null, 1), max);
}

/** The active project's model, else undefined. */
export async function projectModel(ctx: StudioContext): Promise<string | undefined> {
    const env = await ctx.bridge('get_environment', {}).catch(() => undefined);
    const model = env?.activeModelName;
    return typeof model === 'string' && model ? model : undefined;
}

/** The model to write to: the argument, else the active project's model. */
export async function targetModel(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const model = optionalString(args, 'modelName', NamePattern) ?? await projectModel(ctx);
    if (!model) {
        throw new Error('modelName is required (no active project gives a model).');
    }
    return model;
}

export interface Match { objectType: string; objectName: string; modelName?: string; isCustom?: boolean }

/** The element of that type and name, exactly. */
export async function findExact(ctx: StudioContext, objectType: string, objectName: string): Promise<Match | undefined> {
    const result = await ctx.bridge('find_object', { objectName, objectType, exactMatch: true, maxResults: 20 });
    return ((result?.matches ?? []) as Match[]).find(m => m.objectType === objectType && m.objectName.toLowerCase() === objectName.toLowerCase());
}

/** Adds an element to the active project when there is one (a failure is reported, not thrown). */
export async function addToProject(ctx: StudioContext, objectType: string, objectName: string): Promise<string> {
    const result = await ctx.bridge('add_to_project', { objectType, objectName }).catch((err: Error) => ({ success: false, message: err.message }));
    return result?.success ? '' : ` (not added to the project: ${result?.message ?? 'no active project'})`;
}

export function runGit(args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
        (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)));
}

/** Line diff (LCS on bounded input) as unified-style hunks with 3 lines of context. */
export function unifiedDiff(leftName: string, rightName: string, left: string, right: string, maxLines = 3000): string {
    const allA = left.replace(/\r\n/g, '\n').split('\n');
    const allB = right.replace(/\r\n/g, '\n').split('\n');
    const a = allA.slice(0, maxLines);
    const b = allB.slice(0, maxLines);
    const n = a.length, m = b.length;
    const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    const ops: { kind: ' ' | '-' | '+'; text: string; ai: number; bi: number }[] = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && a[i] === b[j]) {
            ops.push({ kind: ' ', text: a[i], ai: i++, bi: j++ });
        } else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
            ops.push({ kind: '+', text: b[j], ai: i, bi: j++ });
        } else {
            ops.push({ kind: '-', text: a[i], ai: i++, bi: j });
        }
    }
    const changed = ops.map((o, k) => o.kind !== ' ' ? k : -1).filter(k => k >= 0);
    if (!changed.length) {
        return `${leftName} and ${rightName} are identical${allA.length > maxLines || allB.length > maxLines ? ` in their first ${maxLines} lines` : ''}.`;
    }
    const lines = [`--- ${leftName}`, `+++ ${rightName}`];
    let k = 0;
    while (k < changed.length) {
        const start = Math.max(0, changed[k] - 3);
        let end = changed[k];
        while (k < changed.length && changed[k] <= end + 6) {
            end = changed[k];
            k++;
        }
        end = Math.min(ops.length - 1, end + 3);
        const hunk = ops.slice(start, end + 1);
        lines.push(`@@ -${hunk[0].ai + 1} +${hunk[0].bi + 1} @@`);
        for (const o of hunk) {
            lines.push(`${o.kind}${o.text}`);
        }
    }
    if (allA.length > maxLines || allB.length > maxLines) {
        lines.push(`(only the first ${maxLines} lines were compared)`);
    }
    return lines.join('\n');
}

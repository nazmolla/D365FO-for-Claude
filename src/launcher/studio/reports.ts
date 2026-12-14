import { execFile } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bounded, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, targetModel } from './common';
// esbuild's text loader (scripts/build.js) puts the extension's own form preview into the bundle.
import previewCss from '../../../upstream/xpp-vscode/media/formPreview.css';
import previewScript from '../../../upstream/xpp-vscode/media/formPreview.js?text';

/**
 * F&O Studio's reports as tools: Pre-Deploy Checklist, Review My Changes, Copilot checkpoints (list / revert the elements an
 * agent changed), and the form preview as an HTML page (and a PNG when Microsoft Edge is installed).
 */

const CodeTypes = new Set(['AxClass', 'AxTable', 'AxForm', 'AxDataEntityView']);
const SecurityTypes = /^AxSecurity(Role|Duty|Privilege)(Extension)?$/;
const BaseTypes: Record<string, string> = { classstr: 'AxClass', tablestr: 'AxTable', formstr: 'AxForm' };

interface Changed { model: string; objectType: string; objectName: string; status: string; uncommitted: boolean }

/** Lines "- <model> AxType/Name: M (uncommitted)" of xpp_diff_changes. */
export function parseChanges(text: string): Changed[] {
    const out: Changed[] = [];
    for (const m of text.matchAll(/^- (\S+) (Ax\w+)\/([^:\s]+): (\w+) \((uncommitted|on the branch)\)$/gm)) {
        out.push({ model: m[1], objectType: m[2], objectName: m[3], status: m[4], uncommitted: m[5] === 'uncommitted' });
    }
    return out;
}

async function performanceWarnings(ctx: StudioContext, items: { objectType: string; objectName: string }[]): Promise<string[]> {
    const lines: string[] = [];
    for (const item of items.filter(i => CodeTypes.has(i.objectType))) {
        const r = await ctx.bridge('analyze_performance', item).catch(() => undefined);
        for (const f of (r?.findings ?? []) as any[]) {
            if (f.severity === 'Warning') lines.push(`- ${item.objectName}.${f.method} line ${f.line}: ${f.message}${f.fix ? ` (${f.fix})` : ''}`);
        }
    }
    return lines;
}

/** Methods of a Chain of Command class that wrap a base method but never call next. */
async function cocWithoutNext(ctx: StudioContext, className: string): Promise<string[]> {
    const cls = await ctx.bridge('read_object', { objectType: 'AxClass', objectName: className }).catch(() => undefined);
    const target = /ExtensionOf\s*\(\s*(classStr|tableStr|formStr)\s*\(\s*(\w+)\s*\)/i.exec(cls?.declaration ?? '');
    if (!cls?.success || !target) return [];
    const base = await ctx.bridge('read_object', { objectType: BaseTypes[target[1].toLowerCase()], objectName: target[2] }).catch(() => undefined);
    const baseMethods = new Set<string>((base?.methods ?? []).map((m: { name: string }) => m.name.toLowerCase()));
    return ((cls.methods ?? []) as { name: string; source?: string }[])
        .filter(m => baseMethods.has(m.name.toLowerCase()) && !new RegExp(`\\bnext\\s+${m.name}\\s*\\(`, 'i').test(m.source ?? ''))
        .map(m => `- ${className}.${m.name} wraps ${target[2]}.${m.name} but never calls next ${m.name}(...): the standard logic is skipped (only allowed for [Replaceable] methods).`);
}

/** Counts in a build / best practice / conformance text answer. */
function countOf(text: string, word: RegExp): number {
    const m = word.exec(text);
    return m ? Number(m[1]) : 0;
}

async function checklist(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const model = await targetModel(ctx, args);
    const steps: { name: string; ok: boolean; detail: string }[] = [];
    if (args.build !== false && !ctx.readOnly) {
        const build = await ctx.tool('xpp_build', { modelName: model, scope: 'project' });
        const passed = !build.isError && /BUILD SUCCEEDED/i.test(build.text);
        steps.push({ name: 'Build', ok: passed, detail: passed ? 'Succeeded.' : build.text.split('\n').slice(0, 15).join('\n') });
    } else {
        steps.push({ name: 'Build', ok: true, detail: ctx.readOnly ? 'Not run (read-only: building writes the package).' : 'Skipped.' });
    }
    const bp = await ctx.tool('xpp_check_best_practice', { modelName: model, scope: 'project' });
    const bpErrors = countOf(bp.text, /(\d+)\s+error/i);
    steps.push({ name: 'Best practice', ok: !bp.isError && bpErrors === 0, detail: bp.isError ? bp.text.slice(0, 500) : bp.text.split('\n').slice(0, 12).join('\n') });
    const items = await ctx.bridge('list_project_items', {}).catch(() => undefined);
    const projectItems = ((items?.items ?? []) as { objectType: string; objectName: string }[]);
    const perf = await performanceWarnings(ctx, projectItems);
    steps.push({ name: 'Performance', ok: true, detail: perf.length ? `${perf.length} warning(s):\n${perf.slice(0, 10).join('\n')}` : 'No warnings.' });
    const gaps = await ctx.tool('xpp_analyze_security', { op: 'gaps', models: [model] });
    steps.push({ name: 'Security', ok: !/^- Error /m.test(gaps.text), detail: gaps.text.split('\n').slice(0, 12).join('\n') });
    const conformance = await ctx.tool('xpp_check_conformance', { modelName: model, maxFindings: 10 });
    const confErrors = countOf(conformance.text, /(\d+)\s+error/i);
    steps.push({ name: 'Conformance', ok: !conformance.isError && confErrors === 0, detail: conformance.text.split('\n').slice(0, 14).join('\n') });
    const runner = `${model.replace(/\W/g, '')}ScratchRunner`;
    const scratch = await ctx.bridge('find_object', { objectName: runner, objectType: 'AxClass', exactMatch: true, maxResults: 1 }).catch(() => undefined);
    const hasScratch = ((scratch?.matches ?? []) as { modelName?: string }[]).some(m => (m.modelName ?? '').toLowerCase() === model.toLowerCase());
    steps.push({ name: 'Scratch code', ok: !hasScratch, detail: hasScratch ? `${runner} is in ${model} and would ship in the package: delete it first.` : 'No scratch runner in the model.' });
    steps.push({ name: 'Tests', ok: true, detail: 'Run the SysTest classes after deploying (fno-cloud xpp_run_tests on a unified environment).' });
    const passed = steps.every(s => s.ok);
    return bounded([`# Pre-deploy checklist: ${model}`, '', `**${passed ? 'Ready to package and deploy' : 'Not ready: fix the failed steps first'}.**`, '',
        ...steps.flatMap(s => [`## ${s.ok ? 'PASS' : 'FAIL'} ${s.name}`, s.detail, '']),
        passed ? 'Next: xpp_package (deployable package) or fno-cloud xpp_deploy (unified environment), with the user\'s permission.' : ''].join('\n'));
}

async function review(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const base = optionalString(args, 'baseBranch', /^[\w.][\w./-]*$/);
    const diff = await ctx.tool('xpp_diff_changes', base ? { baseBranch: base } : {});
    const changes = parseChanges(diff.text);
    if (!changes.length) {
        return diff.text;
    }
    const live = changes.filter(c => c.status !== 'D');
    const lines = [`# Review of my changes${base ? ` (since ${base}, plus uncommitted)` : ' (uncommitted)'}`, '', '## Pull request summary', ''];
    const byType = new Map<string, Changed[]>();
    for (const c of changes) byType.set(c.objectType, [...byType.get(c.objectType) ?? [], c]);
    lines.push(`${changes.length} element(s) in ${new Set(changes.map(c => c.model)).size} model(s):`);
    for (const [type, items] of byType) {
        lines.push(`- ${type} (${items.length}): ${items.map(i => `${i.objectName}${i.status === 'A' ? ' (new)' : i.status === 'D' ? ' (deleted)' : ''}`).join(', ')}`);
    }
    const security = changes.filter(c => SecurityTypes.test(c.objectType));
    lines.push('', `**Security impact:** ${security.length ? `${security.map(s => s.objectName).join(', ')} changed; check role licenses and segregation of duties (xpp_analyze_security).` : 'no roles, duties or privileges changed.'}`);
    const newItems = changes.filter(c => /^AxMenuItem/.test(c.objectType) && c.status === 'A');
    if (newItems.length) lines.push(`New menu items need a privilege: ${newItems.map(m => m.objectName).join(', ')} (xpp_add_to_privilege).`);
    if (base && changes[0]) {
        const log = await ctx.git(['log', '--format=%s', `${base}..HEAD`], ctx.projectFile ? path.dirname(ctx.projectFile) : process.cwd()).catch(() => '');
        const ids = [...new Set([...log.matchAll(/(?:AB)?#(\d{1,7})\b/g)].map(m => `#${m[1]}`))];
        lines.push('', `**Work items:** ${ids.length ? ids.join(', ') : 'none named in the commit messages.'}`);
    }
    const findings = [...await performanceWarnings(ctx, live)];
    for (const c of live.filter(x => x.objectType === 'AxClass')) findings.push(...await cocWithoutNext(ctx, c.objectName));
    lines.push('', '## Best practice', '');
    for (const model of new Set(live.map(c => c.model))) {
        if (args.bestPractice === false) break;
        const bp = await ctx.tool('xpp_check_best_practice', { modelName: model });
        const names = new Set(live.filter(c => c.model === model).map(c => c.objectName.toLowerCase()));
        const relevant = bp.text.split('\n').filter(l => [...names].some(n => l.toLowerCase().includes(n)));
        lines.push(`- ${model}: ${relevant.length} finding(s) in the changed elements.`, ...relevant.slice(0, 40).map(l => `  ${l.trim()}`));
    }
    lines.push('', '## Findings', '', ...(findings.length ? findings : ['No warnings.']), '', '_Performance findings are heuristics; confirm before changing code._');
    return bounded(lines.join('\n'));
}

const CheckpointId = /^[A-Za-z0-9-]{1,64}$/;

function sessionFolder(): string {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'XppVsCode');
}

async function checkpoints(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const folder = path.join(sessionFolder(), 'checkpoints');
    const action = args.action ?? 'list';
    if (action === 'list') {
        const ids = await fs.readdir(folder).catch(() => [] as string[]);
        const rows: string[] = [];
        for (const id of ids.filter(i => CheckpointId.test(i))) {
            const stat = await fs.stat(path.join(folder, id)).catch(() => undefined);
            const entries = await ctx.bridge('checkpoint_entries', { id });
            rows.push(`${id}  ${stat?.mtime.toISOString() ?? ''}  ${entries?.success ? `${(entries.entries ?? []).length} element(s)` : entries?.message ?? ''}`);
        }
        const state = await fs.readFile(path.join(sessionFolder(), 'agentSession.json'), 'utf8').then(JSON.parse).catch(() => undefined);
        return [rows.length ? `Checkpoints:\n${rows.join('\n')}` : 'No checkpoints.', state?.checkpoint ? `Open checkpoint: ${state.checkpoint}.` : 'No checkpoint is open: start one with action start before changes you may want to undo.'].join('\n');
    }
    const id = optionalString(args, 'id', CheckpointId);
    if (action === 'show') {
        const r = await ok(ctx, 'checkpoint_entries', { id: id ?? requireString(args, 'id') });
        return bounded(((r.entries ?? []) as any[]).map(e => `${e.objectType} ${e.objectName}${e.model ? ` [${e.model}]` : ''} ${e.existed ? 'changed' : 'created (a revert deletes it)'}`).join('\n') || 'The checkpoint is empty.');
    }
    if (ctx.readOnly) {
        throw new Error(`Checkpoint action ${action} is for changes, and F&O Studio runs read-only: nothing to undo.`);
    }
    const statePath = path.join(sessionFolder(), 'agentSession.json');
    const state = await fs.readFile(statePath, 'utf8').then(JSON.parse).catch(() => ({}));
    if (action === 'start') {
        const newId = `claude-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}`;
        await fs.mkdir(sessionFolder(), { recursive: true });
        await fs.writeFile(statePath, JSON.stringify({ ...state, checkpoint: newId }));
        return `Checkpoint ${newId} is open: every element the agent changes from now on keeps its state before the first change (F&O Studio's Copilot Checkpoint). `
            + 'End it with action end (keep the changes) or revert it with action revert.';
    }
    if (action === 'end') {
        if (!state.checkpoint) return 'No checkpoint is open.';
        await fs.writeFile(statePath, JSON.stringify({ ...state, checkpoint: undefined }));
        return `Checkpoint ${state.checkpoint} ended; the changes stay. It can still be reverted until it is removed.`;
    }
    if (action === 'revert') {
        if (args.confirmedByUser !== true) {
            throw new Error('A revert restores elements through the metadata API and deletes elements created since the checkpoint. Show the user the '
                + 'elements (action show) and call again with confirmedByUser: true only after they agree.');
        }
        const revertId = id ?? state.checkpoint;
        if (!revertId) throw new Error('id is required (no open checkpoint).');
        const r = await ctx.bridge('revert_checkpoint', { id: revertId });
        if (state.checkpoint === revertId) await fs.writeFile(statePath, JSON.stringify({ ...state, checkpoint: undefined }));
        return `${r?.message ?? 'Reverted.'} Build to check.`;
    }
    throw new Error('action must be list, show, start, end or revert.');
}

/** The standalone preview page: the extension's own renderer and styles with the form's tree inlined. */
export function formPreviewHtml(tree: unknown, title: string): string {
    const data = JSON.stringify(tree).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title.replace(/[<&]/g, '')}</title>\n<style>${previewCss}\nbody{margin:0;background:#f8f8f8}</style></head>\n`
        + `<body><div id="target"></div>\n<script>${previewScript}</script>\n<script>const FORM=${data};const preview=window.XppFormPreview({onSelect:()=>{},selectedName:()=>null});`
        + `preview.render(document.getElementById('target'),FORM);</script></body></html>\n`;
}

function edgePath(): string | undefined {
    return [path.join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')].find(p => existsSync(p));
}

async function screenshot(html: string, png: string): Promise<string | undefined> {
    const edge = edgePath();
    if (!edge) return undefined;
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'fno-preview-'));
    try {
        await new Promise<void>((resolve, reject) => execFile(edge, ['--headless', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${profile}`,
            '--window-size=1400,1000', `--screenshot=${png}`, `file:///${html.replace(/\\/g, '/')}`], { timeout: 60_000, windowsHide: true }, err => err ? reject(err) : resolve()));
        return existsSync(png) ? png : undefined;
    } catch {
        return undefined;
    } finally {
        await fs.rm(profile, { recursive: true, force: true }).catch(() => undefined);
    }
}

export const reportTools: StudioTool[] = [
    {
        name: 'xpp_pre_deploy_checklist',
        description: 'Pre-Deploy Checklist of the active project\'s model in one report: build (only when changes are allowed), best practice, '
            + 'performance warnings of the project\'s code, security gaps, conformance, scratch code left in the model, and the tests to run. '
            + 'Says whether it is ready to package and deploy. Takes minutes (it builds and runs xppbp).',
        inputSchema: { type: 'object', properties: { modelName: { type: 'string' }, build: { type: 'boolean', description: 'Default true.' } } },
        handler: (args, ctx) => checklist(ctx, args),
    },
    {
        name: 'xpp_review_changes',
        description: 'Review My Changes: the elements of your models changed in Git (uncommitted, and since baseBranch), with a pull-request summary '
            + '(by type, security impact, new menu items without a privilege, work items named in commits), best-practice findings of the changed '
            + 'elements, performance warnings and Chain of Command wrappers that never call next. Read-only; xppbp makes it take a minute.',
        inputSchema: { type: 'object', properties: { baseBranch: { type: 'string', description: 'e.g. main. Omit for uncommitted changes only.' }, bestPractice: { type: 'boolean', description: 'Default true.' } } },
        handler: (args, ctx) => review(ctx, args),
    },
    {
        name: 'xpp_checkpoint',
        description: 'Agent checkpoints (F&O Studio\'s Copilot Checkpoint), so the user can undo what an agent changed: start (from now on every '
            + 'element changed through F&O Studio keeps its state before its first change), list, show (elements in a checkpoint), end (keep '
            + 'the changes; start/end/revert only when changes are allowed), revert (restores every element of the checkpoint through the metadata API and deletes the ones created since: ONLY '
            + 'when the user asks for it, with confirmedByUser: true). Start one before a larger change when the user may want to undo it.',
        inputSchema: {
            type: 'object',
            properties: { action: { type: 'string', enum: ['list', 'show', 'start', 'end', 'revert'] }, id: { type: 'string' }, confirmedByUser: { type: 'boolean' } },
            required: ['action'],
        },
        handler: (args, ctx) => checkpoints(ctx, args),
    },
    {
        name: 'xpp_preview_form',
        description: 'Form preview (read-only): renders a form (base form with its extensions) the way the web client shows it, with the extension\'s '
            + 'own form renderer, to an HTML file (and a PNG screenshot when Microsoft Edge is installed) in outputFolder (default: a temp folder). '
            + 'Tell the user the file path to open; read the PNG to look at it yourself. For the layout as text use xpp_get_form_layout.',
        inputSchema: {
            type: 'object',
            properties: { formName: { type: 'string' }, outputFolder: { type: 'string' }, png: { type: 'boolean', description: 'Default true.' } },
            required: ['formName'],
        },
        async handler(args, ctx) {
            const form = requireString(args, 'formName', NamePattern);
            const tree = await ok(ctx, 'get_form_tree', { formName: form });
            const folder = optionalString(args, 'outputFolder') ?? path.join(os.tmpdir(), 'fno-studio-preview');
            await fs.mkdir(folder, { recursive: true });
            const html = path.join(folder, `${form}.html`);
            await fs.writeFile(html, formPreviewHtml(tree, `${form} (preview)`), 'utf8');
            const png = args.png === false ? undefined : await screenshot(html, path.join(folder, `${form}.png`));
            return [`Preview of ${form}: ${html}`, png ? `Screenshot: ${png}` : args.png === false ? '' : 'No screenshot (Microsoft Edge not found or it failed); open the HTML file.',
                'Sample data only: the preview shows the layout, not live records.'].filter(Boolean).join('\n');
        },
    },
];

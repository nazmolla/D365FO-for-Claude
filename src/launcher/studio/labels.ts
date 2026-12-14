import { promises as fs } from 'fs';
import * as path from 'path';
import { bounded, json, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, stringArray } from './common';

/**
 * Label tools of F&O Studio (Find Unused Labels, Translate Missing Labels, Export/Import Labels, label deletion) and model
 * and project management (Create/Update Model, Export/Import Project .axpp, C# references, table sync on a local database).
 */

interface LabelEntry { id: string; texts: Record<string, string>; comment?: string }

const LabelFilePattern = /^[A-Za-z_]\w*$/;

async function labelEntries(ctx: StudioContext, labelFile: string, allLanguages = true): Promise<{ language: string; languages: string[]; entries: LabelEntry[]; editable: boolean }> {
    const first = await ok(ctx, 'label_file_entries', { labelFile, limit: '1', languages: [] });
    const languages: string[] = first.allLanguages ?? [first.language];
    const result = await ok(ctx, 'label_file_entries', { labelFile, limit: '100000', languages: allLanguages ? languages : [] });
    return { language: result.language, languages: [result.language, ...languages.filter(l => l !== result.language)], entries: result.entries ?? [], editable: !!result.editable };
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. */
export function parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') { quoted = false; } else { field += c; }
        } else if (c === '"') {
            quoted = true;
        } else if (c === ',') {
            row.push(field); field = '';
        } else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++;
            row.push(field); rows.push(row); row = []; field = '';
        } else {
            field += c;
        }
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(f => f !== ''));
}

const csvField = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/** Element names of a model from xpp_list_model_objects (counts per type, then names per type). */
async function modelElements(ctx: StudioContext, model: string, max = 3000): Promise<{ objectType: string; objectName: string }[]> {
    const counts = await ctx.tool('xpp_list_model_objects', { modelName: model });
    if (counts.isError) throw new Error(counts.text);
    const types = [...new Set([...counts.text.matchAll(/\b(Ax[A-Za-z]+)\b/g)].map(m => m[1]))].filter(t => t !== 'AxLabelFile');
    const elements: { objectType: string; objectName: string }[] = [];
    for (const objectType of types) {
        for (let offset = 0; elements.length < max; offset += 1000) {
            const page = await ctx.tool('xpp_list_model_objects', { modelName: model, objectType, offset, limit: 1000 });
            if (page.isError) break;
            const names = page.text.split(/\r?\n/).map(l => l.trim().replace(/^[-*]\s*/, '')).filter(l => /^[A-Za-z_]\w*(\.\w+)?$/.test(l));
            elements.push(...names.map(objectName => ({ objectType, objectName })));
            if (names.length < 1000) break;
        }
    }
    return elements.slice(0, max);
}

async function unusedLabels(ctx: StudioContext, labelFile: string, models: string[]): Promise<string> {
    const [{ language, entries }, usage] = await Promise.all([labelEntries(ctx, labelFile, false), ok(ctx, 'label_usage', { labelFileId: labelFile })]);
    const used = new Set(((usage.used ?? []) as string[]).map(u => u.toLowerCase()));
    // The cross-reference database records uses in code only; labels in properties come from the metadata API (dump_element).
    const pattern = new RegExp(`@${labelFile}:(\\w+)`, 'gi');
    let scanned = 0;
    for (const model of models) {
        for (const element of await modelElements(ctx, model)) {
            const dump = await ctx.bridge('dump_element', element).catch(() => undefined);
            for (const m of String(dump?.text ?? '').matchAll(pattern)) used.add(m[1].toLowerCase());
            scanned++;
        }
    }
    const unused = entries.filter(e => !used.has(e.id.toLowerCase()));
    return bounded([`${unused.length} of ${entries.length} label(s) of ${labelFile} are used neither in code (cross references of the last build) nor in the `
        + `properties of ${scanned} element(s) of ${models.join(', ')}. Delete with xpp_edit_labels (action delete) only after the user confirms; `
        + 'texts built at run time or used by packages not built here would show the raw ID.',
    ...unused.map(e => `${e.id}: ${e.texts[language] ?? ''}${e.comment ? `  // ${e.comment}` : ''}`)].join('\n'));
}

export const labelTools: StudioTool[] = [
    {
        name: 'xpp_label_report',
        description: 'Label file reports (read-only): '
            + 'missing: labels that have a text in the main language but not in the file\'s other languages (Translate Missing Labels: translate '
            + 'them yourself, then save with xpp_create_label overwrite: true and translations); '
            + 'unused: labels used neither in code (cross references) nor in the properties of the given models\' elements (Find Unused Labels); '
            + 'export: every label in every language as CSV (Id, Comment, one column per language) written to outputFile (Export Labels); '
            + 'languages: the file\'s languages and label count.',
        inputSchema: {
            type: 'object',
            properties: {
                labelFile: { type: 'string', description: 'Label file ID, e.g. XvsDemoLabels.' },
                report: { type: 'string', enum: ['missing', 'unused', 'export', 'languages'] },
                models: { type: 'array', items: { type: 'string' }, description: 'unused: models whose element properties count as uses (default: the active project\'s model).' },
                outputFile: { type: 'string', description: 'export: full path of the .csv to write.' },
            },
            required: ['labelFile', 'report'],
        },
        async handler(args, ctx) {
            const labelFile = requireString(args, 'labelFile', LabelFilePattern);
            switch (args.report) {
                case 'languages': {
                    const r = await ok(ctx, 'label_file_entries', { labelFile, limit: '1', languages: [] });
                    return `${labelFile}: ${r.total} label(s); main language ${r.language}; languages ${(r.allLanguages ?? []).join(', ')}; ${r.editable ? 'in your model (editable)' : 'not in your models (read-only)'}.`;
                }
                case 'missing': {
                    const { language, languages, entries } = await labelEntries(ctx, labelFile);
                    const out: string[] = [];
                    for (const target of languages.filter(l => l !== language)) {
                        const missing = entries.filter(e => e.texts[language] && !e.texts[target]);
                        if (missing.length) out.push(`## ${target}: ${missing.length} missing`, ...missing.map(e => `${e.id}: ${e.texts[language]}`));
                    }
                    return bounded(out.length ? out.join('\n') : `Every label of ${labelFile} has a text in ${languages.slice(1).join(', ') || '(no other language)'}.`);
                }
                case 'unused': {
                    const models = stringArray(args, 'models', NamePattern) ?? [(await ctx.bridge('get_environment', {}))?.activeModelName].filter(Boolean);
                    if (!models.length) throw new Error('models is required (no active project).');
                    return unusedLabels(ctx, labelFile, models);
                }
                case 'export': {
                    const output = requireString(args, 'outputFile');
                    if (!/\.csv$/i.test(output) || !path.isAbsolute(output)) throw new Error('outputFile must be a full path ending in .csv.');
                    const { languages, entries } = await labelEntries(ctx, labelFile);
                    const lines = [['Id', 'Comment', ...languages], ...entries.map(e => [e.id, e.comment ?? '', ...languages.map(l => e.texts[l] ?? '')])];
                    await fs.writeFile(output, '\ufeff' + lines.map(l => l.map(csvField).join(',')).join('\r\n') + '\r\n', 'utf8');
                    return `Exported ${entries.length} label(s) of ${labelFile} in ${languages.length} language(s) to ${output}.`;
                }
                default:
                    throw new Error('report must be missing, unused, export or languages.');
            }
        },
    },
    {
        name: 'xpp_edit_labels',
        changes: true,
        description: 'Changes a label file of YOUR model: import (Import Labels: a CSV with the export\'s columns Id, Comment, then one column per '
            + 'language; new labels are created and changed texts updated; labels not in the CSV are kept) or delete (labelIds; references to them '
            + 'show the raw ID afterwards: check xpp_label_report unused first and confirm with the user). Single labels: xpp_create_label.',
        inputSchema: {
            type: 'object',
            properties: {
                labelFile: { type: 'string' },
                action: { type: 'string', enum: ['import', 'delete'] },
                csvFile: { type: 'string', description: 'import: full path of the CSV.' },
                labelIds: { type: 'array', items: { type: 'string' }, description: 'delete: label IDs.' },
                apply: { type: 'boolean', description: 'import: do it (default false: summary of new and changed labels only).' },
            },
            required: ['labelFile', 'action'],
        },
        async handler(args, ctx) {
            const labelFile = requireString(args, 'labelFile', LabelFilePattern);
            if (args.action === 'delete') {
                const ids = stringArray(args, 'labelIds', /^\w+$/) ?? [];
                if (!ids.length) throw new Error('labelIds is required.');
                const done: string[] = [];
                const failed: string[] = [];
                for (const id of ids) {
                    const r = await ctx.bridge('delete_label', { labelFile, labelId: id });
                    (r?.success ? done : failed).push(r?.success ? id : `${id}: ${r?.message}`);
                }
                return `Deleted ${done.length} label(s) from ${labelFile}.${failed.length ? ` Failed: ${failed.join('; ')}` : ''}`;
            }
            if (args.action !== 'import') throw new Error('action must be import or delete.');
            const csvFile = requireString(args, 'csvFile');
            const rows = parseCsv((await fs.readFile(csvFile, 'utf8')).replace(/^\ufeff/, ''));
            const header = rows.shift()?.map(h => h.trim()) ?? [];
            const idColumn = header.findIndex(h => h.toLowerCase() === 'id');
            const commentColumn = header.findIndex(h => h.toLowerCase() === 'comment');
            const languageColumns = header.map((language, i) => ({ language, i })).filter(c => c.i !== idColumn && c.i !== commentColumn && c.language);
            if (idColumn < 0 || !languageColumns.length) throw new Error('The CSV needs an "Id" column and one column per language, as xpp_label_report export writes it.');
            const { language, languages, entries, editable } = await labelEntries(ctx, labelFile);
            if (!editable) throw new Error(`${labelFile} is not in one of your models.`);
            const unknown = languageColumns.filter(c => !languages.includes(c.language)).map(c => c.language);
            if (unknown.length) throw new Error(`${labelFile} has no ${unknown.join(', ')} language. Its languages: ${languages.join(', ')}.`);
            const byId = new Map(entries.map(e => [e.id.toLowerCase(), e]));
            const changes: { id: string; texts: Record<string, string>; comment: string; isNew: boolean }[] = [];
            for (const row of rows) {
                const id = row[idColumn]?.trim();
                if (!id || !/^\w+$/.test(id)) continue;
                const current = byId.get(id.toLowerCase());
                const texts: Record<string, string> = {};
                for (const c of languageColumns) {
                    const text = row[c.i] ?? '';
                    if (text && text !== current?.texts[c.language]) texts[c.language] = text;
                }
                const comment = commentColumn >= 0 ? row[commentColumn] ?? '' : current?.comment ?? '';
                if (current && comment !== (current.comment ?? '') && !texts[language]) {
                    const primary = languageColumns.find(c => c.language === language);
                    texts[language] = (primary && row[primary.i]) || current.texts[language] || '';
                }
                if (Object.values(texts).some(t => t)) changes.push({ id: current?.id ?? id, texts, comment, isNew: !current });
            }
            const added = changes.filter(c => c.isNew).length;
            if (!changes.length) return `${labelFile} already has every text of ${path.basename(csvFile)}.`;
            if (args.apply !== true) {
                return bounded([`Import into ${labelFile}: ${added} new label(s), ${changes.length - added} changed (preview; apply: true after the user agrees).`,
                    ...changes.slice(0, 200).map(c => `${c.isNew ? '+' : '~'} ${c.id}: ${JSON.stringify(c.texts)}`)].join('\n'));
            }
            let saved = 0;
            const failed: string[] = [];
            for (const change of changes) {
                const r = await ctx.bridge('save_label', { labelFile: `${labelFile}_${language}`, labelId: change.id, texts: change.texts, comment: change.comment });
                if (r?.success) saved++; else failed.push(`${change.id}: ${r?.message}`);
            }
            return `Imported ${saved} of ${changes.length} label(s) into ${labelFile}.${failed.length ? ` Failed: ${failed.slice(0, 10).join('; ')}` : ''}`;
        },
    },
];

export const manageTools: StudioTool[] = [
    {
        name: 'xpp_manage_model',
        changes: true,
        description: 'Create Model / Update Model Parameters: create a model of yours in its own new package in the custom metadata folder (name, '
            + 'publisher, layer USR/CUS/VAR/ISV, description, referenced packages: default ApplicationPlatform, ApplicationFoundation, ApplicationSuite; '
            + 'friend packages InternalsVisibleTo), or update one of yours (displayName, description, publisher, references, internalsVisibleTo; '
            + 'omitted members stay). Package names, not model names (xpp_model_dependencies and xpp_list_models help).',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['create', 'update'] },
                name: { type: 'string' }, displayName: { type: 'string' }, publisher: { type: 'string' }, description: { type: 'string' },
                layer: { type: 'string', enum: ['USR', 'CUS', 'VAR', 'ISV'] },
                references: { type: 'array', items: { type: 'string' } }, internalsVisibleTo: { type: 'array', items: { type: 'string' } },
            },
            required: ['action', 'name'],
        },
        async handler(args, ctx) {
            const name = requireString(args, 'name', /^[A-Za-z][A-Za-z0-9_]*$/);
            const references = stringArray(args, 'references', NamePattern);
            const friends = stringArray(args, 'internalsVisibleTo', NamePattern)?.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
            if (args.action === 'create') {
                const r = await ok(ctx, 'create_model', { name, displayName: optionalString(args, 'displayName') ?? name, publisher: optionalString(args, 'publisher') ?? '',
                    description: optionalString(args, 'description') ?? '', layer: optionalString(args, 'layer') ?? 'USR',
                    references: references ?? ['ApplicationPlatform', 'ApplicationFoundation', 'ApplicationSuite'], internalsVisibleTo: friends ?? [] });
                return `${r.message} Create or select a project for it (xpp_select_project), then build it.`;
            }
            if (args.action !== 'update') throw new Error('action must be create or update.');
            const body: Record<string, unknown> = { name };
            for (const key of ['displayName', 'publisher', 'description']) {
                if (typeof args[key] === 'string') body[key] = args[key];
            }
            if (references) body.references = references;
            if (friends) body.internalsVisibleTo = friends;
            return (await ok(ctx, 'update_model', body)).message ?? 'Updated.';
        },
    },
    {
        name: 'xpp_export_project',
        description: 'Export Project / inspect an export (read-only): export writes the active project (or projectFile) as a Visual Studio .axpp '
            + 'file (outputFile) to share or move it; inspect lists what an .axpp holds (project, model, elements and which exist already).',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['export', 'inspect'] },
                projectFile: { type: 'string' }, outputFile: { type: 'string' }, file: { type: 'string' },
            },
            required: ['action'],
        },
        async handler(args, ctx) {
            if (args.action === 'inspect') {
                return json(await ok(ctx, 'inspect_project_package', { file: requireString(args, 'file') }));
            }
            const output = requireString(args, 'outputFile');
            if (!/\.axpp$/i.test(output) || !path.isAbsolute(output)) throw new Error('outputFile must be a full path ending in .axpp.');
            let projectFile = optionalString(args, 'projectFile') ?? ctx.projectFile;
            if (!projectFile) {
                throw new Error('No active project: give projectFile.');
            }
            return (await ok(ctx, 'export_project', { projectFile, outputFile: output })).message ?? `Exported to ${output}.`;
        },
    },
    {
        name: 'xpp_import_project',
        changes: true,
        description: 'Import Project (.axpp, Visual Studio\'s format): the elements into their model (created when missing) and a project file in '
            + 'targetFolder. Inspect first with xpp_export_project action inspect and tell the user which elements exist already; overwrite: true '
            + 'replaces them, otherwise only new elements are imported.',
        inputSchema: {
            type: 'object',
            properties: { file: { type: 'string' }, targetFolder: { type: 'string' }, overwrite: { type: 'boolean' } },
            required: ['file', 'targetFolder'],
        },
        async handler(args, ctx) {
            const r = await ok(ctx, 'import_project', { file: requireString(args, 'file'), targetFolder: requireString(args, 'targetFolder'), overwrite: String(args.overwrite === true) });
            return `${r.message ?? 'Imported.'}${r.projectFile ? ` Project: ${r.projectFile} (make it active with xpp_select_project).` : ''}`;
        },
    },
    {
        name: 'xpp_project_references',
        changes: true,
        description: 'C# and assembly references of the active project\'s models (the project view\'s References): list, add (assemblyPath of a '
            + '.dll, or projectPath of a C# project, to modelName) or remove (name / assemblyName). Build afterwards.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'add', 'remove'] },
                modelName: { type: 'string' }, assemblyPath: { type: 'string' }, projectPath: { type: 'string' }, name: { type: 'string' }, assemblyName: { type: 'string' },
            },
            required: ['action'],
        },
        async handler(args, ctx) {
            switch (args.action) {
                case 'list': return json(await ok(ctx, 'project_references', {}));
                case 'add': return (await ok(ctx, 'add_reference', { modelName: requireString(args, 'modelName', NamePattern), assemblyPath: optionalString(args, 'assemblyPath') ?? '', projectPath: optionalString(args, 'projectPath') ?? '' })).message ?? 'Added.';
                case 'remove': return (await ok(ctx, 'remove_reference', { modelName: requireString(args, 'modelName', NamePattern), name: optionalString(args, 'name') ?? '', assemblyName: optionalString(args, 'assemblyName') ?? '' })).message ?? 'Removed.';
                default: throw new Error('action must be list, add or remove.');
            }
        },
    },
    {
        name: 'xpp_sync_tables',
        changes: true,
        description: 'Synchronize Table(s) with the Database on a cloud-hosted or VHD environment (local AxDB, SyncEngine), like F&O Studio\'s '
            + 'command. On a unified developer environment use fno-cloud xpp_deploy with syncOnly instead.',
        inputSchema: { type: 'object', properties: { tables: { type: 'array', items: { type: 'string' } } }, required: ['tables'] },
        async handler(args, ctx) {
            const tables = stringArray(args, 'tables', NamePattern) ?? [];
            if (!tables.length) throw new Error('tables is required.');
            return json(await ok(ctx, 'sync_tables', { tables }));
        },
    },
];

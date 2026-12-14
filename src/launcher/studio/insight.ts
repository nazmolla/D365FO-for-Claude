import * as path from 'path';
import {
    bounded, ElementNamePattern, json, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, stringArray, TypePattern,
    unifiedDiff,
} from './common';

/**
 * Navigation and insight views of the extension as text: hierarchy, call hierarchy, dependencies, extensions and event
 * handlers, ERD (as Mermaid), incoming relations, tags, compare, history, model dependencies, web client URLs, standard
 * code drift of wrapped methods.
 */

const CodeTypes = new Set(['AxClass', 'AxTable', 'AxForm', 'AxQuery', 'AxDataEntityView', 'AxMap', 'AxView']);
const FolderOf: Record<string, string> = { AxClass: 'Classes', AxTable: 'Tables', AxForm: 'Forms', AxDataEntityView: 'DataEntityViews', AxView: 'Views', AxMap: 'Maps', AxQuery: 'Queries' };

function mermaidErd(tables: any[]): string {
    const lines = ['erDiagram'];
    const names = new Set(tables.map(t => t.name));
    for (const t of tables) {
        lines.push(`    ${t.name} {`);
        for (const f of (t.fields ?? []).slice(0, 40)) {
            const key = (t.primaryKey ?? []).includes(f.name) ? ' PK' : '';
            lines.push(`        ${String(f.type ?? 'field').replace(/\W/g, '_') || 'field'} ${f.name}${key}`);
        }
        if ((t.fields ?? []).length > 40) lines.push(`        more ${t.fields.length - 40}_fields`);
        lines.push('    }');
    }
    for (const t of tables) {
        for (const r of t.relations ?? []) {
            if (!r.relatedTable || !names.has(r.relatedTable)) continue;
            const on = (r.constraints ?? []).filter((c: any) => c.field).map((c: any) => `${c.field}=${c.relatedField ?? c.value ?? ''}`).join(', ');
            lines.push(`    ${r.relatedTable} ||--o{ ${t.name} : "${(r.name ?? '').replace(/"/g, '')}${on ? ` (${on})` : ''}"`);
        }
    }
    return lines.join('\n');
}

function relationsText(tables: any[], missing: string[]): string {
    const out: string[] = [];
    for (const t of tables) {
        out.push(`${t.name}${t.label ? ` (${t.label})` : ''} [${t.model}] group ${t.tableGroup}, key ${(t.primaryKey ?? []).join('+')}${t.saveDataPerCompany ? ', per company' : ''}`);
        for (const r of t.relations ?? []) {
            const on = (r.constraints ?? []).map((c: any) => c.field ? `${c.field}=${c.relatedField ?? JSON.stringify(c.value)}` : c.relatedField ? `${c.relatedField}=${JSON.stringify(c.value)}` : c.kind).join(' and ');
            out.push(`  -> ${r.relatedTable} via ${r.name}${on ? ` (${on})` : ''}${r.cardinality ? ` ${r.cardinality}/${r.relatedCardinality}` : ''}${r.relationshipType ? ` ${r.relationshipType}` : ''}`);
        }
    }
    if (missing.length) out.push(`Not found: ${missing.join(', ')}`);
    return out.join('\n');
}

function refsText(items: any[], more?: boolean): string {
    return [...items.map(r => `${r.objectType ?? ''} ${r.objectName ?? r.path ?? ''}${r.member ? ` ${r.member}` : ''}${r.line ? ` line ${r.line}` : ''}${r.kind ? ` (${r.kind})` : ''}`),
        ...more ? ['... more: narrow the request'] : []].join('\n') || 'None.';
}

/** The element's metadata file in its model folder (the custom folder first), for git; undefined when not found. */
async function elementFile(ctx: StudioContext, objectType: string, objectName: string): Promise<{ repo: string; relative: string } | undefined> {
    const env = await ok(ctx, 'get_environment', {});
    const roots = [env.customMetadataFolder, ...env.referenceMetadataFolders ?? []].filter((f: unknown): f is string => typeof f === 'string' && !!f);
    const match = (await ctx.bridge('find_object', { objectName, objectType, exactMatch: true, maxResults: 5 }))?.matches?.find((m: any) => m.objectType === objectType);
    const model = await ctx.bridge('get_model', { name: match?.modelName ?? '' }).catch(() => undefined);
    const fs = await import('fs');
    for (const root of roots) {
        for (const candidate of [path.join(root, model?.package ?? '', match?.modelName ?? '', objectType, `${objectName}.xml`)]) {
            if (!model?.package || !fs.existsSync(candidate)) continue;
            const real = fs.realpathSync(candidate);
            const repo = (await ctx.git(['rev-parse', '--show-toplevel'], path.dirname(real)).catch(() => '')).trim();
            if (!repo) {
                throw new Error(`${objectName} is not under Git source control (${path.dirname(real)}).`);
            }
            return { repo, relative: path.relative(repo, real).replace(/\\/g, '/') };
        }
    }
    return undefined;
}

export const insightTools: StudioTool[] = [
    {
        name: 'xpp_relations',
        description: 'Relationship views of F&O Studio as text (read-only): '
            + 'hierarchy: subclasses of a class (cross references); implementations: implementations of an interface/abstract method or overrides; '
            + 'calls: call hierarchy of a method (direction in = callers, out = callees); dependencies: the elements an element uses; '
            + 'extensions: CoC wrappers and event handlers of an element or member (extension index); extensionClass: what a CoC/extension class wraps and handles; '
            + 'erd: entity relationship diagram of tables as Mermaid plus their relations (tables, up to 30); relations: the same as text; '
            + 'incoming: tables that relate to a table; tags: tags (filter); tagged: elements with a tag. '
            + 'Cross-reference views need a build with cross references.',
        inputSchema: {
            type: 'object',
            properties: {
                view: { type: 'string', enum: ['hierarchy', 'implementations', 'calls', 'dependencies', 'extensions', 'extensionClass', 'erd', 'relations', 'incoming', 'tags', 'tagged'] },
                objectType: { type: 'string' }, objectName: { type: 'string' }, memberName: { type: 'string' },
                direction: { type: 'string', enum: ['in', 'out'] },
                tables: { type: 'array', items: { type: 'string' } },
                filter: { type: 'string' }, tag: { type: 'string' },
            },
            required: ['view'],
        },
        async handler(args, ctx) {
            const view = requireString(args, 'view');
            const element = () => ({ objectType: requireString(args, 'objectType', TypePattern), objectName: requireString(args, 'objectName', ElementNamePattern),
                ...optionalString(args, 'memberName', NamePattern) ? { memberName: optionalString(args, 'memberName') } : {} });
            switch (view) {
                case 'hierarchy': {
                    const e = element();
                    const r = await ctx.lang('subtypes', { objectType: e.objectType, objectName: e.objectName });
                    if (r?.success === false) throw new Error(r.message);
                    return bounded(`Subclasses of ${e.objectName}:\n${json(r.subtypes ?? [])}`);
                }
                case 'implementations': case 'calls': case 'extensions': {
                    const action = view === 'extensions' ? 'event_handlers' : view;
                    const e = element();
                    const body = view === 'extensions'
                        ? { path: `/${FolderOf[e.objectType] ?? e.objectType}/${e.objectName}${e.memberName ? `/Methods/${e.memberName}` : ''}`, includeChildren: 'true' }
                        : { objectType: e.objectType, objectName: e.objectName, ...e.memberName ? { member: e.memberName } : {}, direction: args.direction === 'out' ? 'out' : 'in', max: '300' };
                    const r = await ctx.lang(action, body);
                    if (r?.success === false) throw new Error(r.message);
                    if (r?.indexReady === false) {
                        return 'The extension index is still being built; try again in a minute.';
                    }
                    return json(r);
                }
                case 'extensionClass': {
                    const r = await ctx.lang('extension_info', { className: requireString(args, 'objectName', NamePattern) });
                    if (r?.success === false) throw new Error(r.message);
                    return json(r);
                }
                case 'dependencies':
                    return json(await ok(ctx, 'element_dependencies', { ...element(), maxResults: '200' }));
                case 'erd': case 'relations': {
                    const tables = stringArray(args, 'tables', NamePattern) ?? (args.objectName ? [requireString(args, 'objectName', NamePattern)] : []);
                    if (!tables.length) throw new Error('tables is required.');
                    const r = await ok(ctx, 'table_erd', { tables: tables.slice(0, 30) });
                    return bounded(view === 'erd' ? `\`\`\`mermaid\n${mermaidErd(r.tables)}\n\`\`\`\n\n${relationsText(r.tables, r.missing ?? [])}` : relationsText(r.tables, r.missing ?? []));
                }
                case 'incoming':
                    return json(await ok(ctx, 'incoming_relations', { table: requireString(args, 'objectName', NamePattern) }));
                case 'tags':
                    return json(await ok(ctx, 'list_tags', { filter: optionalString(args, 'filter') ?? '' }));
                case 'tagged': {
                    const r = await ok(ctx, 'tag_references', { tag: requireString(args, 'tag') });
                    return bounded(refsText(r.references ?? []));
                }
                default:
                    throw new Error(`Unknown view '${view}'.`);
            }
        },
    },
    {
        name: 'xpp_compare_elements',
        description: 'Compare Code / Compare Metadata (read-only): a unified diff of two elements of the same kind (any models, e.g. a standard '
            + 'element and your copy, or a table and its replacement). mode code: the X++ as the compiler sees it (classes, tables, forms, '
            + 'queries, entities); mode metadata: nodes and set properties as indented text (every type).',
        inputSchema: {
            type: 'object',
            properties: {
                objectType: { type: 'string' }, leftName: { type: 'string' }, rightName: { type: 'string' },
                rightType: { type: 'string', description: 'Type of the right element when it differs (e.g. AxTable vs AxView).' },
                mode: { type: 'string', enum: ['code', 'metadata'] },
            },
            required: ['objectType', 'leftName', 'rightName'],
        },
        async handler(args, ctx) {
            const leftType = requireString(args, 'objectType', TypePattern);
            const rightType = optionalString(args, 'rightType', TypePattern) ?? leftType;
            const left = requireString(args, 'leftName', ElementNamePattern);
            const right = requireString(args, 'rightName', ElementNamePattern);
            const code = args.mode !== 'metadata' && CodeTypes.has(leftType) && CodeTypes.has(rightType);
            const text = async (objectType: string, objectName: string) => String((await ok(ctx, code ? 'complete_source' : 'dump_element', { objectType, objectName })).text ?? '');
            const [a, b] = await Promise.all([text(leftType, left), text(rightType, right)]);
            return bounded(unifiedDiff(`${left}${code ? '' : ' (metadata)'}`, `${right}${code ? '' : ' (metadata)'}`, a, b));
        },
    },
    {
        name: 'xpp_element_history',
        description: 'View History (read-only): the Git commits of an element\'s metadata file (its model folder must be in a Git repository), '
            + 'newest first; with commit: that commit\'s change of the file as a diff (bounded); with commit "working": the uncommitted change.',
        inputSchema: {
            type: 'object',
            properties: {
                objectType: { type: 'string' }, objectName: { type: 'string' },
                commit: { type: 'string', description: 'A commit hash from the list, or "working".' },
                maxCommits: { type: 'integer', minimum: 1, maximum: 200 },
            },
            required: ['objectType', 'objectName'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            const objectName = requireString(args, 'objectName', ElementNamePattern);
            const file = await elementFile(ctx, objectType, objectName);
            if (!file) {
                return `No metadata file found for ${objectType} ${objectName} in the metadata folders.`;
            }
            const commit = optionalString(args, 'commit');
            if (commit) {
                if (commit === 'working') {
                    return bounded((await ctx.git(['diff', 'HEAD', '--', file.relative], file.repo)) || 'No uncommitted changes.');
                }
                if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
                    throw new Error('commit must be a commit hash or "working".');
                }
                return bounded(await ctx.git(['show', '--format=%H %an %aI%n%s%n', commit, '--', file.relative], file.repo));
            }
            const max = Math.min(Math.max(Number(args.maxCommits) || 50, 1), 200);
            const log = await ctx.git(['log', '-n', String(max), '--format=%h %aI %an: %s', '--', file.relative], file.repo);
            const pending = (await ctx.git(['status', '--porcelain', '--', file.relative], file.repo)).trim();
            return bounded([`${objectName}: ${file.relative} in ${file.repo}`, ...pending ? ['(uncommitted changes: commit "working")'] : [], log.trim() || 'No commits yet.'].join('\n'));
        },
    },
    {
        name: 'xpp_model_dependencies',
        description: 'View Model Dependencies (read-only): the packages a model references, the models whose packages reference its package, and its '
            + 'friend packages (InternalsVisibleTo), from the model descriptors through the metadata API.',
        inputSchema: { type: 'object', properties: { modelName: { type: 'string' } }, required: ['modelName'] },
        async handler(args, ctx) {
            const model = await ok(ctx, 'get_model', { name: requireString(args, 'modelName', NamePattern) });
            const list = await ok(ctx, 'list_models', {});
            const names: string[] = ((list.models ?? []) as any[]).map(m => typeof m === 'string' ? m : m.name).filter(Boolean).slice(0, 800);
            const incoming: string[] = [];
            for (const name of names) {
                if (name.toLowerCase() === model.name.toLowerCase()) continue;
                const other = await ctx.bridge('get_model', { name });
                if (((other?.references ?? []) as string[]).some(r => r.toLowerCase() === String(model.package).toLowerCase())) {
                    incoming.push(`${other.displayName ?? name} [${name}]${other.isCustom ? ' (yours)' : ''}`);
                }
            }
            return [`${model.displayName} [${model.name}], package ${model.package}, layer ${model.layer}, ${model.isCustom ? 'yours' : 'standard'}`,
                `References (${(model.references ?? []).length}): ${(model.references ?? []).join(', ') || 'none'}`,
                `Referenced by (${incoming.length}): ${incoming.join(', ') || 'none'}`,
                `Friend packages (InternalsVisibleTo): ${(model.internalsVisibleTo ?? []).join(', ') || 'none'}`].join('\n');
        },
    },
    {
        name: 'xpp_app_url',
        description: 'Open in Browser / Open Table Browser (read-only): the web client URL that opens a menu item, a form (through a display menu item '
            + 'that opens it), a class (SysClassRunner) or a table (table browser) in the environment of the active configuration, optionally in a '
            + 'company (cmp). Give the URL to the user to open; nothing is opened from here.',
        inputSchema: {
            type: 'object',
            properties: {
                objectType: { type: 'string', enum: ['AxMenuItemDisplay', 'AxMenuItemOutput', 'AxMenuItemAction', 'AxForm', 'AxClass', 'AxTable'] },
                objectName: { type: 'string' },
                company: { type: 'string' },
                tableBrowser: { type: 'boolean', description: 'AxTable: open the table browser (default for tables).' },
                baseUrl: { type: 'string', description: 'The web client (https://<host>) when the configuration has none.' },
            },
            required: ['objectType', 'objectName'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            let objectName = requireString(args, 'objectName', NamePattern);
            const company = optionalString(args, 'company', /^[A-Za-z0-9]{1,8}$/);
            const given = optionalString(args, 'baseUrl', /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/);
            const base = (given ?? ctx.finOpsUrl)?.replace(/\/+$/, '');
            if (!base) {
                throw new Error('The configuration has no web client URL (CloudInstanceURL): give baseUrl.');
            }
            let type = objectType;
            const notes: string[] = [];
            if (type === 'AxForm') {
                const refs = await ok(ctx, 'where_used', { objectType: 'AxForm', objectName, maxResults: '500' });
                const items = [...new Set(((refs.references ?? []) as any[]).filter(r => r.objectType === 'AxMenuItemDisplay').map(r => String(r.objectName)))];
                if (!items.length) {
                    throw new Error(`No display menu item opens ${objectName}.`);
                }
                type = 'AxMenuItemDisplay';
                objectName = items[0];
                if (items.length > 1) notes.push(`Other menu items that open it: ${items.slice(1, 10).join(', ')}.`);
            }
            const name = encodeURIComponent(objectName);
            const query = type === 'AxMenuItemDisplay' ? `mi=${name}` : type === 'AxMenuItemOutput' ? `mi=output:${name}` : type === 'AxMenuItemAction' ? `mi=action:${name}`
                : type === 'AxClass' ? `mi=SysClassRunner&cls=${name}` : `mi=SysTableBrowser&tableName=${name}`;
            return [`${base}/?${company ? `cmp=${encodeURIComponent(company)}&` : ''}${query}`, ...notes].join('\n');
        },
    },
    {
        name: 'xpp_telemetry_queries',
        description: 'Telemetry Queries (read-only): ready-to-run KQL for the telemetry Finance and Operations sends to Application Insights '
            + '(Monitoring and telemetry feature): most opened and slowest forms (optionally one form), most frequent X++ exceptions, exception '
            + 'spikes, custom events. The user runs them in Application Insights > Logs (or a Log Analytics workspace with App* tables).',
        inputSchema: { type: 'object', properties: { formName: { type: 'string' } } },
        async handler(args) {
            const form = optionalString(args, 'formName', NamePattern);
            const filter = form ? `\n| where name == "${form}"` : '\n| where name !in ("SysOperationSandboxForm", "SysBoxForm", "Dialog")';
            return ['```kusto', '// Finance and Operations telemetry in Application Insights (Logs).',
                '// In a Log Analytics workspace use AppPageViews, AppExceptions, AppEvents and AppTraces instead.', '',
                '// Most opened forms', `pageViews\n| where timestamp > ago(7d)${filter}\n| summarize ['Form opens'] = count() by name\n| top 20 by ['Form opens'] desc`, '',
                '// Slowest form loads', `pageViews\n| where timestamp > ago(7d) and duration > 0${filter}\n| summarize ['Opens'] = count(), ['Avg (s)'] = round(avg(duration) / 1000, 2), `
                + `['P95 (s)'] = round(percentile(duration, 95) / 1000, 2), ['Max (s)'] = round(max(duration) / 1000, 2) by name\n| order by ['P95 (s)'] desc`, '',
                '// Most frequent X++ exceptions', 'exceptions\n| where timestamp > ago(7d)\n| summarize [\'Count\'] = count(), [\'Users\'] = dcount(user_Id), [\'Last\'] = max(timestamp) by problemId, outerMessage\n| top 20 by [\'Count\'] desc', '',
                '// Exceptions per hour (spikes)', 'exceptions\n| where timestamp > ago(7d)\n| summarize count() by bin(timestamp, 1h)\n| render timechart', '',
                '// Custom events (SysApplicationInsightsTelemetryLogger.trackEvent, DMF jobs)', 'customEvents\n| where timestamp > ago(7d)\n| summarize count() by name\n| order by count_ desc',
                '```'].join('\n');
        },
    },
    {
        name: 'xpp_standard_code_drift',
        description: 'Standard Code Drift (read-only): for each Chain of Command wrapper in your model, whether the standard method it wraps changed '
            + 'between an earlier application version and the installed one, with the changed lines as a diff. previousPackagesFolder: the '
            + 'PackagesLocalDirectory of the earlier version (under %LOCALAPPDATA%\\Microsoft\\Dynamics365\\<version>). xpp_find_deprecations gives the summary.',
        inputSchema: {
            type: 'object',
            properties: { modelName: { type: 'string' }, previousPackagesFolder: { type: 'string' }, method: { type: 'string', description: 'Only Target.method (diffs of that one).' } },
            required: ['modelName', 'previousPackagesFolder'],
        },
        async handler(args, ctx) {
            const r = await ok(ctx, 'wrapper_drift', { modelName: requireString(args, 'modelName', NamePattern), previousFolder: requireString(args, 'previousPackagesFolder') });
            const only = optionalString(args, 'method');
            const changed = ((r.changed ?? []) as any[]).filter(c => !only || `${c.target}.${c.method}`.toLowerCase() === only.toLowerCase());
            const parts = [`${r.wrappers} wrapper(s); ${(r.changed ?? []).length} wrapped method(s) changed, ${r.unchanged} unchanged, ${r.notFound} not found in one of the versions.`];
            for (const c of changed) {
                parts.push(`\n## ${c.target}.${c.method} (wrapped by ${c.className}, ${c.changedLines} line(s))`);
                parts.push(unifiedDiff('previous', 'installed', String(c.previous ?? ''), String(c.current ?? '')));
            }
            return bounded(parts.join('\n'));
        },
    },
];

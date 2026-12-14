import {
    addToProject, ElementNamePattern, findExact, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, stringArray,
    targetModel, TypePattern,
} from './common';

/**
 * Refactorings of F&O Studio's Application Explorer and designer: rename an element or a table field everywhere, duplicate an
 * element, add a menu item to a privilege. References come from the cross-reference database (as of the last build with
 * cross references); X++ code is changed method by method through the metadata API, metadata references through the
 * server's replace_references.
 */

interface Reference { objectType?: string; objectName: string; memberPath?: string[]; line: number; kind?: string }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Notes about references the cross-reference database could not give (shown in the plan). */
interface Found { refs: Reference[]; note?: string }

async function references(ctx: StudioContext, objectType: string, objectName: string, memberName?: string): Promise<Found> {
    const result = await ctx.bridge('where_used', { objectType, objectName, ...memberName ? { memberName } : {}, maxResults: '1000' });
    if (!result?.success) {
        // Types the cross-reference database doesn't index, and elements no build indexed yet, rename without references.
        if (!memberName && /not available for|No cross-reference entries/i.test(String(result?.message))) {
            return { refs: [], note: `No references from the cross-reference database (${String(result.message).split('.')[0]}): build with cross references first if other elements use ${objectName}.` };
        }
        throw new Error(`${result?.message ?? 'where_used failed.'} Rename needs the cross-reference database: build the model with cross references first (xpp_build).`);
    }
    if (result.more) {
        throw new Error(`${memberName ?? objectName} has more than 1000 references; rename it in smaller steps.`);
    }
    return { refs: result.references as Reference[] };
}

interface Plan {
    code: Map<string, { objectType: string; objectName: string; methodPath: string[]; lines: number[] }>;
    declarations: string[];
    metadata: { objectType: string; objectName: string }[];
    others: string[];
}

async function plan(ctx: StudioContext, refs: Reference[], self?: { objectType: string; objectName: string }): Promise<Plan> {
    const custom = new Map<string, boolean>();
    const isCustom = async (objectType: string, objectName: string) => {
        const key = `${objectType}/${objectName}`.toLowerCase();
        if (!custom.has(key)) {
            custom.set(key, !!(await findExact(ctx, objectType, objectName))?.isCustom);
        }
        return custom.get(key)!;
    };
    const result: Plan = { code: new Map(), declarations: [], metadata: [], others: [] };
    const metadata = new Map<string, { objectType: string; objectName: string }>();
    for (const ref of refs) {
        if (!ref.objectType || (self && ref.objectType === self.objectType && ref.objectName === self.objectName)) {
            continue;
        }
        if (!await isCustom(ref.objectType, ref.objectName)) {
            const label = `${ref.objectType} ${ref.objectName}`;
            if (!result.others.includes(label)) result.others.push(label);
            continue;
        }
        const path = ref.memberPath ?? [];
        const methods = path.lastIndexOf('Methods');
        if (ref.line > 0 && methods >= 0 && methods === path.length - 2) {
            const key = `${ref.objectType}/${ref.objectName}/${path.join('/')}`;
            const entry = result.code.get(key) ?? { objectType: ref.objectType, objectName: ref.objectName, methodPath: path, lines: [] };
            entry.lines.push(ref.line);
            result.code.set(key, entry);
        } else if (ref.line > 0) {
            const label = `${ref.objectType} ${ref.objectName} (${path.join('/') || 'declaration'}, line ${ref.line})`;
            if (!result.declarations.includes(label)) result.declarations.push(label);
        } else {
            metadata.set(`${ref.objectType}/${ref.objectName}`.toLowerCase(), { objectType: ref.objectType, objectName: ref.objectName });
        }
    }
    result.metadata = [...metadata.values()];
    return result;
}

/** The lines (trimmed text) the cross-reference database names, from the element's source as the compiler numbers it. */
async function referencedLines(ctx: StudioContext, objectType: string, objectName: string, lines: number[]): Promise<Set<string> | undefined> {
    const source = await ctx.bridge('complete_source', { objectType, objectName }).catch(() => undefined);
    if (!source?.success) {
        return undefined;
    }
    const all = String(source.text).replace(/\r\n/g, '\n').split('\n');
    const set = new Set<string>();
    for (const line of lines) {
        for (let i = line - 1; i <= line + 1; i++) {
            if (all[i - 1]?.trim()) set.add(all[i - 1].trim());
        }
    }
    return set;
}

/** Replaces matches in one method, on the lines the references name (all lines when the source view is unavailable). */
async function editMethod(ctx: StudioContext, target: { objectType: string; objectName: string; methodPath: string[]; lines: number[] },
    patterns: RegExp[], replacement: string): Promise<number> {
    const method = await ok(ctx, 'get_element_method', { objectType: target.objectType, objectName: target.objectName, path: target.methodPath });
    const allowed = await referencedLines(ctx, target.objectType, target.objectName, target.lines);
    let count = 0;
    const source = String(method.source).split('\n').map(line => {
        if (allowed && !allowed.has(line.trim())) {
            return line;
        }
        for (const pattern of patterns) {
            line = line.replace(pattern, (match: string, prefix: string | undefined) => {
                count++;
                return (typeof prefix === 'string' ? prefix : '') + replacement;
            });
        }
        return line;
    }).join('\n');
    if (count) {
        await ok(ctx, 'set_element_method', {
            objectType: target.objectType, objectName: target.objectName, path: target.methodPath.slice(0, -2),
            originalName: target.methodPath[target.methodPath.length - 1], source,
        });
    }
    return count;
}

function planText(title: string, p: Plan, extra: string[]): string {
    return [
        title,
        `- X++ methods to change: ${p.code.size}${p.code.size ? ` (${[...p.code.values()].slice(0, 15).map(c => `${c.objectName}.${c.methodPath.slice(-1)[0]}`).join(', ')}${p.code.size > 15 ? ', ...' : ''})` : ''}`,
        `- Elements of your models whose metadata names it: ${p.metadata.length}${p.metadata.length ? ` (${p.metadata.slice(0, 15).map(m => m.objectName).join(', ')})` : ''}`,
        ...p.declarations.length ? [`- Not changed automatically (declarations, change them with xpp_update_object): ${p.declarations.join('; ')}`] : [],
        ...p.others.length ? [`- Outside your models, can't be changed: ${p.others.slice(0, 20).join(', ')}${p.others.length > 20 ? ', ...' : ''}`] : [],
        ...extra,
    ].join('\n');
}

async function applyCode(ctx: StudioContext, p: Plan, patterns: RegExp[], replacement: string, failed: string[]): Promise<number> {
    let count = 0;
    for (const target of p.code.values()) {
        try {
            count += await editMethod(ctx, target, patterns, replacement);
        } catch (err) {
            failed.push(`${target.objectName}.${target.methodPath.slice(-1)[0]}: ${(err as Error).message}`);
        }
    }
    return count;
}

async function applyMetadata(ctx: StudioContext, p: Plan, body: Record<string, string>, failed: string[]): Promise<number> {
    let changed = 0;
    for (const target of p.metadata) {
        const result = await ctx.bridge('replace_references', { ...target, ...body });
        if (result?.success) {
            changed += Number(result.changed ?? 0);
        } else {
            failed.push(`${target.objectName}: ${result?.message}`);
        }
    }
    return changed;
}

async function renameField(ctx: StudioContext, table: string, field: string, newName: string, apply: boolean): Promise<string> {
    if (!(await findExact(ctx, 'AxTable', table))?.isCustom) {
        throw new Error(`${table} is not in one of your models; add a field through a table extension instead.`);
    }
    const p = await plan(ctx, (await references(ctx, 'AxTable', table, field)).refs);
    const title = `Rename ${table}.${field} to ${newName}`;
    if (!apply) {
        return planText(`${title} (preview; call again with apply: true after the user agrees):`, p, ['References come from the cross-reference database as of the last build with cross references.']);
    }
    await ok(ctx, 'rename_element_node', { objectType: 'AxTable', objectName: table, path: ['Fields', field], newName });
    const failed: string[] = [];
    const intrinsic = new RegExp(`(\\b(?:fieldNum|fieldStr|fieldPName)\\s*\\(\\s*${escape(table)}\\s*,\\s*)${escape(field)}\\b`, 'gi');
    const member = new RegExp(`(\\.)${escape(field)}\\b(?!\\s*\\()`, 'g');
    const code = await applyCode(ctx, p, [intrinsic, member], newName, failed);
    const metadata = await applyMetadata(ctx, p, { table, oldName: field, newName }, failed);
    return [`Renamed ${table}.${field} to ${newName}: ${code} code change(s), ${metadata} metadata reference(s) in ${p.metadata.length} element(s).`,
        ...failed.length ? [`Failed: ${failed.join('; ')}`] : [],
        ...p.declarations.length ? [`Change by hand: ${p.declarations.join('; ')}`] : [],
        ...p.others.length ? [`Not changed (outside your models): ${p.others.join(', ')}`] : [],
        'Build to check (xpp_build).'].join('\n');
}

async function renameElement(ctx: StudioContext, objectType: string, objectName: string, newName: string, apply: boolean): Promise<string> {
    const owner = await findExact(ctx, objectType, objectName);
    if (!owner?.isCustom || !owner.modelName) {
        throw new Error(`${objectName} is not in one of your models; only your own elements can be renamed.`);
    }
    if (objectName.includes('.')) {
        throw new Error('Extensions are renamed with xpp_duplicate_element under the new suffix, then xpp_delete_object of the original.');
    }
    if (await findExact(ctx, objectType, newName)) {
        throw new Error(`${objectType} ${newName} already exists.`);
    }
    const self = { objectType, objectName };
    const found = await references(ctx, objectType, objectName);
    const p = await plan(ctx, found.refs, self);
    const title = `Rename ${objectType} ${objectName} to ${newName} in ${owner.modelName}`;
    const notes = [`${objectName} is copied to ${newName} and then deleted.`,
        ...objectType === 'AxTable' ? ['Data in the old table is not moved: the next database sync drops it.'] : [],
        found.note ?? 'References come from the cross-reference database as of the last build with cross references.'];
    if (!apply) {
        return planText(`${title} (preview; call again with apply: true after the user agrees):`, p, notes);
    }
    await ok(ctx, 'duplicate_object', { objectType, objectName, newName, modelName: owner.modelName });
    const project = await addToProject(ctx, objectType, newName);
    const usage = new RegExp(`(^|[^.\\w])${escape(objectName)}\\b`, 'g');
    const failed: string[] = [];
    // The copy's own code may still name the original (Old::find(), new Old()).
    let selfChanges = 0;
    const copy = await ctx.bridge('read_object', { objectType, objectName: newName }).catch(() => undefined);
    if (objectType === 'AxClass' && typeof copy?.declaration === 'string' && usage.test(copy.declaration)) {
        const declaration = copy.declaration.replace(usage, (_m: string, prefix: string) => prefix + newName);
        const updated = await ctx.bridge('update_object', { objectType, objectName: newName, declaration });
        if (updated?.success) selfChanges++; else failed.push(`${newName} declaration: ${updated?.message}`);
    }
    for (const method of (copy?.methods ?? []) as { name: string; source?: string }[]) {
        const source = method.source ?? '';
        usage.lastIndex = 0;
        if (usage.test(source)) {
            const result = await ctx.bridge('set_element_method', { objectType, objectName: newName, path: [], originalName: method.name,
                source: source.replace(usage, (_m: string, prefix: string) => prefix + newName) });
            if (result?.success) selfChanges++; else failed.push(`${newName}.${method.name}: ${result?.message}`);
        }
    }
    const code = await applyCode(ctx, p, [usage], newName, failed);
    const metadata = await applyMetadata(ctx, p, { targetType: objectType, oldName: objectName, newName }, failed);
    const deleted = await ctx.bridge('delete_object', { objectType, objectName });
    return [`Renamed ${objectType} ${objectName} to ${newName}${project}: ${code} code change(s) in other elements, ${selfChanges} in the copy itself, `
        + `${metadata} metadata reference(s) in ${p.metadata.length} element(s).`,
        ...deleted?.success ? [] : [`The original was NOT deleted: ${deleted?.message}`],
        ...failed.length ? [`Failed: ${failed.join('; ')}`] : [],
        ...p.declarations.length ? [`Change by hand: ${p.declarations.join('; ')}`] : [],
        ...p.others.length ? [`Not changed (outside your models): ${p.others.join(', ')}`] : [],
        'Build to check (xpp_build).'].join('\n');
}

const MenuItemTypes = ['AxMenuItemDisplay', 'AxMenuItemOutput', 'AxMenuItemAction'];
const Grants = ['Read', 'Update', 'Create', 'Correct', 'Delete', 'Invoke'];
const FullControl = ['Read', 'Update', 'Create', 'Correct', 'Delete'];

/** The grant most standard privileges give: action items Read in a View privilege, full control otherwise; display/output full control in Maintain, Read otherwise. */
export function defaultGrants(menuItemType: string, privilegeName: string): string[] {
    if (menuItemType === 'AxMenuItemAction') {
        return /View$/i.test(privilegeName) ? ['Read'] : FullControl;
    }
    return /Maintain$/i.test(privilegeName) ? FullControl : ['Read'];
}

export const refactorTools: StudioTool[] = [
    {
        name: 'xpp_rename_element',
        changes: true,
        description: 'Renames one of YOUR elements, or a field of one of your tables (fieldName), everywhere, like F&O Studio\'s Rename: '
            + 'the element (copied under the new name, then the original deleted) or the field, the X++ code of your other elements that uses it '
            + '(method by method, only on the lines the cross-reference database names), and the metadata of your elements that names it '
            + '(form data sources and controls, entity fields, relations, menu items...). Elements outside your models are listed, never changed. '
            + 'Needs the cross-reference database (a build with cross references). Without apply: true it only shows the plan: show it to the user '
            + 'and apply only after they agree. Build afterwards.',
        inputSchema: {
            type: 'object',
            properties: {
                objectType: { type: 'string' },
                objectName: { type: 'string' },
                fieldName: { type: 'string', description: 'Rename this field of the table objectName instead of the element.' },
                newName: { type: 'string' },
                apply: { type: 'boolean', description: 'Do it (default false: preview only).' },
            },
            required: ['objectType', 'objectName', 'newName'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            const objectName = requireString(args, 'objectName', ElementNamePattern);
            const newName = requireString(args, 'newName', NamePattern);
            const field = optionalString(args, 'fieldName', NamePattern);
            if (field) {
                if (objectType !== 'AxTable') {
                    throw new Error('fieldName needs objectType AxTable.');
                }
                return renameField(ctx, objectName, field, newName, args.apply === true);
            }
            if (newName === objectName) {
                throw new Error('newName is the current name.');
            }
            return renameElement(ctx, objectType, objectName, newName, args.apply === true);
        },
    },
    {
        name: 'xpp_duplicate_element',
        changes: true,
        description: 'Visual Studio\'s Duplicate: a copy of any element (standard or yours) under a new name in one of your models, added to the '
            + 'active project. Extensions keep their base: newName is <Base>.<NewSuffix>. Use it to start from a standard element (e.g. a report, '
            + 'a form) instead of rebuilding it.',
        inputSchema: {
            type: 'object',
            properties: {
                objectType: { type: 'string' },
                objectName: { type: 'string' },
                newName: { type: 'string' },
                modelName: { type: 'string', description: 'Your model (default: the active project\'s model).' },
            },
            required: ['objectType', 'objectName', 'newName'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            const objectName = requireString(args, 'objectName', ElementNamePattern);
            const newName = requireString(args, 'newName', ElementNamePattern);
            const base = objectName.includes('.') ? objectName.split('.')[0] : undefined;
            if (base ? !newName.startsWith(`${base}.`) || newName === objectName : newName.includes('.')) {
                throw new Error(base ? `newName must be ${base}.<NewSuffix>.` : 'newName must be a plain name.');
            }
            const model = await targetModel(ctx, args);
            const result = await ok(ctx, 'duplicate_object', { objectType, objectName, newName, modelName: model });
            return `${result.message ?? `Duplicated ${objectName} as ${newName} in ${model}.`}${await addToProject(ctx, objectType, newName)}`;
        },
    },
    {
        name: 'xpp_add_to_privilege',
        changes: true,
        description: 'Adds a menu item to a security privilege of your models, like F&O Studio\'s Add to Privilege: an existing privilege of yours, '
            + 'or a new one (created in your model, e.g. <MenuItem>View / <MenuItem>Maintain). Default grants follow the standard: display/output '
            + 'items Read (full control in a ...Maintain privilege), action items full control (Read in a ...View privilege). Then add the '
            + 'privilege to a duty or role (xpp_update_object on the duty) and check licenses with xpp_analyze_security.',
        inputSchema: {
            type: 'object',
            properties: {
                menuItemType: { type: 'string', enum: MenuItemTypes },
                menuItemName: { type: 'string' },
                privilege: { type: 'string', description: 'Privilege name (yours, or new).' },
                grants: { type: 'array', items: { type: 'string', enum: Grants }, description: 'Default: the standard grant (see description).' },
                modelName: { type: 'string', description: 'Model for a new privilege (default: the active project\'s model).' },
            },
            required: ['menuItemType', 'menuItemName', 'privilege'],
        },
        async handler(args, ctx) {
            const menuItemType = requireString(args, 'menuItemType');
            if (!MenuItemTypes.includes(menuItemType)) {
                throw new Error('Only menu items can be added to a privilege.');
            }
            const menuItemName = requireString(args, 'menuItemName', NamePattern);
            const privilege = requireString(args, 'privilege', NamePattern);
            if (!await findExact(ctx, menuItemType, menuItemName)) {
                throw new Error(`${menuItemType} ${menuItemName} not found.`);
            }
            const grants = stringArray(args, 'grants') ?? defaultGrants(menuItemType, privilege);
            const unknown = grants.filter(g => !Grants.includes(g));
            if (!grants.length || unknown.length) {
                throw new Error(`grants must be some of ${Grants.join(', ')}.`);
            }
            const entryPoint = { name: menuItemName, objectType: menuItemType.replace(/^Ax/, ''), objectName: menuItemName, grant: grants.join(',') };
            const existing = await findExact(ctx, 'AxSecurityPrivilege', privilege);
            if (existing && !existing.isCustom) {
                throw new Error(`Privilege ${privilege} is in ${existing.modelName}, which is not one of your models: use a privilege of yours (or a new one).`);
            }
            if (existing) {
                await ok(ctx, 'update_object', { objectType: 'AxSecurityPrivilege', objectName: existing.objectName, entryPoints: [entryPoint] });
            } else {
                const model = await targetModel(ctx, args);
                await ok(ctx, 'create_object', { objectType: 'AxSecurityPrivilege', objectName: privilege, modelName: model, entryPoints: [entryPoint] });
            }
            return `${menuItemName} is in ${existing ? 'privilege' : 'the new privilege'} ${existing?.objectName ?? privilege} (${entryPoint.grant})`
                + `${existing ? '' : await addToProject(ctx, 'AxSecurityPrivilege', privilege)}. Add the privilege to a duty or role next.`;
        },
    },
];

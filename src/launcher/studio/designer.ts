import { bounded, ElementNamePattern, json, ok, requireString, StudioTool, stringArray, TypePattern } from './common';

/**
 * The element designer as tools: the node tree, a node's properties (Visual Studio's Properties window), method sources
 * and overridable methods; and the designer's edits (set a property, add/delete/rename/duplicate/move a node, save a
 * method). Everything through the metadata API (the server's designer actions), your models only for changes.
 */

interface TreeNode { name: string; type: string; kind: string; path: string[]; children?: TreeNode[]; inherited?: boolean; own?: boolean; refs?: unknown }

const element = {
    objectType: { type: 'string', description: 'Element type, e.g. AxTable, AxForm, AxClass, AxTableExtension.' },
    objectName: { type: 'string', description: 'Element name (extensions: Base.Suffix).' },
};
const pathSchema = { type: 'array', items: { type: 'string' }, description: 'Node path as xpp_element_tree shows it, e.g. ["Fields","AccountNum"] or ["Design","Tab","TabGeneral"]. Empty or omitted: the element itself.' };

function outline(node: TreeNode, depth: number, maxDepth: number, lines: string[], budget: { left: number }): void {
    if (budget.left-- <= 0) {
        return;
    }
    const kids = node.children ?? [];
    const flags = [node.inherited ? 'inherited' : '', node.own ? 'extension' : ''].filter(Boolean).join(', ');
    const label = node.kind === 'folder' ? `${node.name}/ (${kids.length})` : `${node.name}  [${node.type}]${flags ? ` (${flags})` : ''}`;
    lines.push(`${'  '.repeat(depth)}${label}  path=${JSON.stringify(node.path)}`);
    if (depth >= maxDepth) {
        if (kids.length && node.kind !== 'folder') {
            lines.push(`${'  '.repeat(depth + 1)}... (${kids.length} child folder(s); ask with this path)`);
        }
        return;
    }
    for (const child of kids) {
        outline(child, depth + 1, maxDepth, lines, budget);
    }
}

function findNode(root: TreeNode, path: string[]): TreeNode | undefined {
    const key = JSON.stringify(path);
    const stack = [root];
    while (stack.length) {
        const node = stack.pop()!;
        if (JSON.stringify(node.path ?? []) === key) {
            return node;
        }
        stack.push(...node.children ?? []);
    }
    return undefined;
}

export const designerTools: StudioTool[] = [
    {
        name: 'xpp_element_tree',
        description: 'The element designer as text (read-only): the node tree of any element (fields, field groups, indexes, relations, '
            + 'data sources, design controls, methods...), a node\'s properties as Visual Studio\'s Properties window shows them, a method\'s '
            + 'source, the methods a node can override, or the node types that can be added under a node. Extensions show the base element\'s '
            + 'nodes marked inherited. Use paths from the tree in the other views and in xpp_edit_element_node. '
            + 'view: tree (default; depth 3 below path), properties, method (path ends with Methods, <name>), overrides, nodeTypes.',
        inputSchema: {
            type: 'object',
            properties: {
                ...element,
                view: { type: 'string', enum: ['tree', 'properties', 'method', 'overrides', 'nodeTypes'] },
                path: pathSchema,
                depth: { type: 'integer', minimum: 1, maximum: 8, description: 'tree: levels below path (default 3).' },
                all: { type: 'boolean', description: 'properties: every property with its allowed values (default: only the ones set).' },
            },
            required: ['objectType', 'objectName'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            const objectName = requireString(args, 'objectName', ElementNamePattern);
            const path = stringArray(args, 'path') ?? [];
            const view = args.view ?? 'tree';
            const target = { objectType, objectName, path };
            switch (view) {
                case 'tree': {
                    const result = await ok(ctx, 'get_element_tree', { objectType, objectName });
                    const root = result.root as TreeNode;
                    const start = path.length ? findNode(root, path) : root;
                    if (!start) {
                        throw new Error(`No node at ${JSON.stringify(path)} in ${objectName}.`);
                    }
                    const lines: string[] = [];
                    const budget = { left: 1500 };
                    outline(start, 0, Math.min(Math.max(Number(args.depth) || 3, 1), 8), lines, budget);
                    if (budget.left < 0) {
                        lines.push('... (more nodes left out: ask for a deeper path)');
                    }
                    return bounded(lines.join('\n'));
                }
                case 'properties': {
                    const result = await ok(ctx, 'get_element_properties', target);
                    const props = (result.properties ?? []) as { name: string; value?: unknown; readOnly?: boolean; modified?: boolean; options?: string[]; resolved?: string }[];
                    const shown = args.all ? props : props.filter(p => p.name === 'Name' || p.modified);
                    return bounded([
                        `${objectName}${path.length ? ` ${path.join('/')}` : ''}: ${args.all ? `all ${props.length} properties` : `${shown.length} of ${props.length} properties set (all: true lists every property with its options)`}.`,
                        ...shown.map(p => `${p.name} = ${p.value === undefined || p.value === null ? '' : JSON.stringify(p.value)}${p.resolved ? ` ("${p.resolved}")` : ''}${p.readOnly ? ' (read-only)' : ''}`
                            + `${args.all && Array.isArray(p.options) && p.options.length <= 15 ? `  {${p.options.join('|')}}` : ''}`),
                    ].join('\n'));
                }
                case 'method': {
                    const result = await ok(ctx, 'get_element_method', target);
                    return bounded(`// ${objectName} ${path.join('/')}${result.isCustom ? '' : ' (not in your models: read-only)'}\n${result.source}`);
                }
                case 'overrides': {
                    const result = await ok(ctx, 'get_overrides', target);
                    return json((result.overrides ?? []).map((o: { name: string; signature: string }) => `${o.name}: ${o.signature}`));
                }
                case 'nodeTypes':
                    return json(await ok(ctx, 'get_node_types', target));
                default:
                    throw new Error(`Unknown view '${view}'.`);
            }
        },
    },
    {
        name: 'xpp_edit_element_node',
        changes: true,
        description: 'Edits one node of an element of YOUR model the way the element designer does, through the metadata API: '
            + 'setProperty (property, value), addNode (path of the folder, typeName from xpp_element_tree view nodeTypes, name, optional properties), '
            + 'deleteNode, renameNode (newName; references elsewhere are not changed: use xpp_rename_element for table fields), '
            + 'duplicateNode (newName), moveNode (offset -1 up / 1 down), setMethod (path of the node that has Methods, source = the whole method; '
            + 'originalName to rename an existing method). Prefer xpp_update_object for bulk changes; this tool is for precise designer edits. '
            + 'Build afterwards.',
        inputSchema: {
            type: 'object',
            properties: {
                ...element,
                action: { type: 'string', enum: ['setProperty', 'addNode', 'deleteNode', 'renameNode', 'duplicateNode', 'moveNode', 'setMethod'] },
                path: pathSchema,
                property: { type: 'string' },
                value: { type: 'string' },
                typeName: { type: 'string' },
                name: { type: 'string' },
                newName: { type: 'string' },
                properties: { type: 'object', additionalProperties: { type: 'string' } },
                offset: { type: 'integer', enum: [-1, 1] },
                source: { type: 'string' },
                originalName: { type: 'string' },
            },
            required: ['objectType', 'objectName', 'action'],
        },
        async handler(args, ctx) {
            const objectType = requireString(args, 'objectType', TypePattern);
            const objectName = requireString(args, 'objectName', ElementNamePattern);
            const path = stringArray(args, 'path') ?? [];
            const base = { objectType, objectName, path };
            let result: any;
            switch (args.action) {
                case 'setProperty':
                    result = await ok(ctx, 'set_element_property', { ...base, property: requireString(args, 'property'), value: String(args.value ?? '') });
                    break;
                case 'addNode':
                    result = await ok(ctx, 'add_element_node', { ...base, typeName: requireString(args, 'typeName'), name: requireString(args, 'name'), properties: args.properties ?? {} });
                    break;
                case 'deleteNode':
                    if (!path.length) {
                        throw new Error('path is required: deleteNode removes a node, not the element (xpp_delete_object does that).');
                    }
                    result = await ok(ctx, 'delete_element_node', base);
                    break;
                case 'renameNode':
                    result = await ok(ctx, 'rename_element_node', { ...base, newName: requireString(args, 'newName') });
                    break;
                case 'duplicateNode':
                    result = await ok(ctx, 'duplicate_element_node', { ...base, newName: requireString(args, 'newName') });
                    break;
                case 'moveNode':
                    result = await ok(ctx, 'move_element_node', { ...base, offset: Number(args.offset) < 0 ? -1 : 1 });
                    break;
                case 'setMethod':
                    result = await ok(ctx, 'set_element_method', { ...base, source: requireString(args, 'source'), ...(args.originalName ? { originalName: String(args.originalName) } : {}) });
                    break;
                default:
                    throw new Error(`Unknown action '${args.action}'.`);
            }
            return result.message ?? 'Saved.';
        },
    },
];

import { addToProject, findExact, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, targetModel } from './common';

/**
 * Developer productivity commands of F&O Studio: Generate SysTest Class (with ATL test data) and Run Snippet in Environment.
 * The test generator follows the extension's src/productivity/generateTests.ts.
 */

interface Member { kind: string; name: string; owner: string; static: boolean; signature?: string; access?: string }
interface Parameter { type: string; name: string; defaultValue?: string }

const SampleValues: Record<string, string> = { boolean: 'true', int: '1', int64: '1', real: '1.0', str: '"Test"' };
const AtlData: Record<string, { variable: string; expression: string }> = {
    CustTable: { variable: 'customer', expression: 'data.cust().customers().default().record()' },
    VendTable: { variable: 'vendor', expression: 'data.vend().vendors().default().record()' },
    InventTable: { variable: 'item', expression: 'data.products().items().default()' },
    InventLocation: { variable: 'warehouse', expression: 'data.invent().warehouses().default()' },
    InventSite: { variable: 'site', expression: 'data.invent().sites().default()' },
};
const AtlPackages = ['AtlFoundation', 'AtlApplicationSuite'];
const Primitive = new Set(['int', 'int64', 'real', 'str', 'boolean', 'date', 'utcdatetime', 'guid', 'container', 'timeofday', 'recid', 'tableid', 'anytype']);
const Modifiers = new Set(['public', 'private', 'protected', 'internal', 'static', 'final', 'abstract', 'server', 'client', 'display', 'edit', 'extern', 'delegate']);

const upperFirst = (text: string) => text ? text[0].toUpperCase() + text.slice(1) : text;
const indent = (source: string, pad: string) => source.split('\n').map(l => l.trim() ? pad + l : '').join('\n');

function splitParameters(params: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const c of params) {
        if (c === '(' || c === '[') depth++;
        if (c === ')' || c === ']') depth--;
        if (c === ',' && depth === 0) {
            parts.push(current.trim());
            current = '';
        } else {
            current += c;
        }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

/** "public static CustTable find(CustAccount _accountNum, boolean _forUpdate = false)" → return type, name, parameters. */
export function parseSignature(header: string): { returnType: string; name: string; parameters: Parameter[] } | undefined {
    let text = header.replace(/\/\/[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
    while (text.startsWith('[')) {
        let depth = 0, end = -1;
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '[') depth++;
            if (text[i] === ']' && --depth === 0) { end = i; break; }
        }
        if (end < 0) return undefined;
        text = text.slice(end + 1).trim();
    }
    const open = text.indexOf('(');
    const close = text.lastIndexOf(')');
    if (open < 0 || close < open) return undefined;
    const words = text.slice(0, open).trim().split(' ').filter(w => w);
    const name = words.pop();
    if (!name || !NamePattern.test(name)) return undefined;
    while (words.length && Modifiers.has(words[0].toLowerCase())) words.shift();
    const parameters = splitParameters(text.slice(open + 1, close)).map(p => {
        const eq = p.indexOf('=');
        const parts = (eq >= 0 ? p.slice(0, eq) : p).trim().split(' ');
        return { name: parts.pop() ?? '', type: parts.join(' '), defaultValue: eq >= 0 ? p.slice(eq + 1).trim() : undefined };
    }).filter(p => p.name);
    return { returnType: words.join(' ') || 'void', name, parameters };
}

/** One [SysTestMethod] in arrange/act/assert form for a method of the target class. */
export function testMethod(target: string, instance: string, member: Member, used: Set<string>, atlTables: string[] = []): string | undefined {
    const signature = parseSignature(member.signature ?? `public void ${member.name}()`);
    if (!signature) return undefined;
    let name = `test${upperFirst(member.name)}`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `test${upperFirst(member.name)}${i}`;
    used.add(name.toLowerCase());
    const arrange: string[] = [];
    const atlVariables = new Map<string, string>();
    for (const table of atlTables) {
        arrange.push(`${table} ${AtlData[table].variable} = ${AtlData[table].expression};`);
        atlVariables.set(table.toLowerCase(), AtlData[table].variable);
    }
    if (!member.static) arrange.push(`${target} target = ${instance};`);
    const args: string[] = [];
    for (const p of signature.parameters) {
        const atl = atlVariables.get(p.type.toLowerCase());
        if (atl) { args.push(atl); continue; }
        const local = p.name.replace(/^_+/, '') || 'value';
        const safe = /^(target|result|expected)$/i.test(local) ? local + 'Value' : local;
        const value = p.defaultValue ?? SampleValues[p.type.toLowerCase()];
        arrange.push(`${p.type} ${safe}${value !== undefined ? ' = ' + value : ''};`);
        args.push(safe);
    }
    const invocation = `${member.static ? `${target}::` : 'target.'}${member.name}(${args.join(', ')})`;
    const returnType = signature.returnType;
    const act: string[] = [];
    const assert: string[] = [];
    if (returnType.toLowerCase() === 'void') {
        act.push(`${invocation};`);
        assert.push('// Check the expected side effects of the call here.');
    } else if (Primitive.has(returnType.toLowerCase())) {
        arrange.push(`${returnType} expected;`);
        act.push(`${returnType} result = ${invocation};`);
        assert.push(`this.assertEquals(expected, result, '${member.name} returns the expected value');`);
    } else {
        act.push(`${returnType} result = ${invocation};`);
        assert.push(`this.assertNotNull(result, '${member.name} returns a value');`);
    }
    const block = (title: string, lines: string[]) => lines.length ? [`    // ${title}`, ...lines.map(l => '    ' + l)] : [];
    return ['[SysTestMethod]', `public void ${name}()`, '{', ...block('Arrange', arrange), ...(arrange.length ? [''] : []), ...block('Act', act), '',
        ...block('Assert', assert), '}'].join('\n');
}

async function generateTests(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const target = requireString(args, 'className', NamePattern);
    const atl = args.atl === true;
    const members = (await ok(ctx, 'type_members', { objectType: 'AxClass', objectName: target })).members as Member[] ?? [];
    const methods = members.filter(m => m.kind === 'method' && m.owner.toLowerCase() === target.toLowerCase()
        && (m.access ?? 'public') === 'public' && !/^(new|classDeclaration|main)$/i.test(m.name));
    if (!methods.length) throw new Error(`${target} has no public methods to test.`);
    const model = await targetModel(ctx, args);
    const testClass = optionalString(args, 'testClassName', NamePattern) ?? `${target}Test`;
    if (await findExact(ctx, 'AxClass', testClass)) throw new Error(`Class ${testClass} already exists. Choose another testClassName.`);
    const construct = methods.find(m => m.static && m.name.toLowerCase() === 'construct' && /construct\s*\(\s*\)/i.test(m.signature ?? ''));
    const instance = construct ? `${target}::construct()` : `new ${target}()`;
    let tables: string[] = [];
    const notes: string[] = [];
    if (atl) {
        const source = await ok(ctx, 'read_object', { objectType: 'AxClass', objectName: target });
        const code = [source.declaration ?? '', ...(source.methods ?? []).map((m: { source?: string }) => m.source ?? '')].join('\n');
        tables = Object.keys(AtlData).filter(t => new RegExp(`\\b${t}\\b`).test(code));
        const info = await ok(ctx, 'get_model', { name: model });
        const references: string[] = info.references ?? [];
        const missing = AtlPackages.filter(p => !references.some(r => r.toLowerCase() === p.toLowerCase()));
        if (missing.length) {
            if (args.addAtlReferences !== true) {
                throw new Error(`${model} needs references to ${missing.join(' and ')} to use the Acceptance Test Library. Ask the user, then call again with addAtlReferences: true.`);
            }
            await ok(ctx, 'update_model', { name: model, displayName: info.displayName ?? model, description: info.description ?? '', references: [...references, ...missing] });
            notes.push(`Added references to ${missing.join(', ')} to ${model}.`);
        }
    }
    const used = new Set<string>();
    const sources = methods.map(m => testMethod(target, instance, m, used, tables)).filter((s): s is string => !!s).map(s => indent(s, '    '));
    if (atl) {
        sources.unshift(indent(['/// <summary>', '/// Test data from the Acceptance Test Library, created in the test\'s transaction and rolled back after it.', '/// </summary>',
            'public void setUp()', '{', '    super();', '    data = AtlDataRootNode::construct();', '}'].join('\n'), '    '));
    }
    const declaration = [`[SysTestTarget(classStr(${target}), UtilElementType::Class)]`, `public final class ${testClass} extends SysTestCase`, '{',
        ...atl ? ['    AtlDataRootNode data;'] : [], '}'].join('\n');
    await ok(ctx, 'create_object', { objectType: 'AxClass', objectName: testClass, modelName: model, declaration, methods: sources });
    return [`Created ${testClass} in ${model} with ${sources.length} method(s)${await addToProject(ctx, 'AxClass', testClass)}.`, ...notes,
        'Fill in the expected values (xpp_read_object / xpp_update_object), build (xpp_build), deploy and run it (fno-cloud xpp_run_tests).'].join('\n');
}

const MainPattern = /\bstatic\s+void\s+main\s*\(\s*Args\s+\w+\s*\)/i;

async function runSnippet(ctx: StudioContext, args: Record<string, any>): Promise<string> {
    const methods = Array.isArray(args.methods) ? (args.methods as unknown[]).map(m => String(m)) : [];
    if (!methods.some(m => MainPattern.test(m))) {
        throw new Error('methods must include public static void main(Args _args) { ... }.');
    }
    const model = await targetModel(ctx, args);
    const runner = `${model.replace(/\W/g, '')}ScratchRunner`;
    const members = typeof args.members === 'string' ? args.members.trim() : '';
    const declaration = `internal final class ${runner}\n{\n${members ? indent(members, '    ') + '\n' : ''}}`;
    const body = methods.map(m => indent(m.replace(/\s+$/, ''), '    '));
    const existing = await findExact(ctx, 'AxClass', runner);
    if (existing && !existing.isCustom) throw new Error(`${runner} exists in ${existing.modelName}, which is not one of your models.`);
    if (existing) {
        const read = await ok(ctx, 'read_object', { objectType: 'AxClass', objectName: runner });
        const names = new Set(methods.map(m => /(\w+)\s*\(/.exec(m.replace(/\[[^\]]*\]/g, ''))?.[1]?.toLowerCase()));
        const removeMethodNames = ((read.methods ?? []) as { name: string }[]).map(m => m.name).filter(n => n !== 'classDeclaration' && !names.has(n.toLowerCase()));
        await ok(ctx, 'update_object', { objectType: 'AxClass', objectName: runner, declaration, methods: body, removeMethodNames });
    } else {
        await ok(ctx, 'create_object', { objectType: 'AxClass', objectName: runner, modelName: model, declaration, methods: body });
    }
    const url = ctx.finOpsUrl ? `${ctx.finOpsUrl}/?${args.company ? `cmp=${encodeURIComponent(String(args.company))}&` : ''}mi=SysClassRunner&cls=${runner}` : undefined;
    return [`Saved the snippet as ${runner} in ${model}${await addToProject(ctx, 'AxClass', runner)}.`,
        `Next: build (xpp_build); on a unified environment deploy the package (fno-cloud xpp_deploy, with the user's permission); then the user opens `
        + `${url ?? 'the web client with ?mi=SysClassRunner&cls=' + runner} to run it (its info() messages show in the web client).`,
        `Delete ${runner} (xpp_delete_object) before packaging: xpp_pre_deploy_checklist reports it.`].join('\n');
}

export const productivityTools: StudioTool[] = [
    {
        name: 'xpp_generate_tests',
        changes: true,
        description: 'Generate SysTest Class: <Class>Test extends SysTestCase with an arrange/act/assert [SysTestMethod] per public method of a class '
            + '(SysTestTarget set). atl: true arranges the tables the class works with (customers, vendors, items, warehouses, sites) with the '
            + 'Acceptance Test Library (needs references to AtlFoundation and AtlApplicationSuite: addAtlReferences: true after the user agrees). '
            + 'Then fill in expected values, build, deploy and run with xpp_run_tests.',
        inputSchema: {
            type: 'object',
            properties: { className: { type: 'string' }, testClassName: { type: 'string' }, modelName: { type: 'string' }, atl: { type: 'boolean' }, addAtlReferences: { type: 'boolean' } },
            required: ['className'],
        },
        handler: (args, ctx) => generateTests(ctx, args),
    },
    {
        name: 'xpp_run_snippet',
        changes: true,
        description: 'Run Snippet in Environment: saves X++ to run once (methods, one of them public static void main(Args _args); optional class '
            + 'members) as <Model>ScratchRunner in your model, and returns the steps to run it: build, deploy on a unified environment, then the '
            + 'SysClassRunner URL the user opens. For quick data checks or trying an API; never for production. Delete the runner before packaging.',
        inputSchema: {
            type: 'object',
            properties: {
                methods: { type: 'array', items: { type: 'string' }, description: 'Whole method sources, including main.' },
                members: { type: 'string', description: 'Optional member variable declarations.' },
                modelName: { type: 'string' }, company: { type: 'string' },
            },
            required: ['methods'],
        },
        handler: (args, ctx) => runSnippet(ctx, args),
    },
];

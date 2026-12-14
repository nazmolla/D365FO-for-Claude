import { dataEntityElements, entityFieldSupported, stagingTableName } from '../../../upstream/xpp-vscode/src/scaffolding/dataEntity';
import {
    businessEventElements, businessEventTableTrigger, EventField, featureElements, numberSequenceElements, numberSequenceInitValue,
    numberSequenceNumRefMethod,
} from '../../../upstream/xpp-vscode/src/scaffolding/lifecycle';
import { reportElements, reportFieldsSupported, SourceField } from '../../../upstream/xpp-vscode/src/scaffolding/report';
import { serviceElements } from '../../../upstream/xpp-vscode/src/scaffolding/service';
import { tableFormElements } from '../../../upstream/xpp-vscode/src/scaffolding/tableForm';
import { WorkflowInput, workflowElements, workflowTableChanges } from '../../../upstream/xpp-vscode/src/scaffolding/workflow';
import { doc, ElementSpec, xppString } from '../../../upstream/xpp-vscode/src/scaffolding/xpp';
import { addToProject, NamePattern, ok, optionalString, requireString, StudioContext, StudioTool, stringArray, targetModel } from './common';

/**
 * F&O Studio's wizards (New Batch Job, Report, Approval Workflow, Custom Service, Table with Form, Data Entity, Business
 * Event, Number Sequence, Feature) as one tool. The element builders are the extension's own (src/scaffolding, no VS Code);
 * the questions the wizards ask are the tool's arguments. Without apply the tool lists what it would create.
 */

/** New Batch Job (SysOperation): the same elements as the extension's batch.ts. */
export function batchJobElements(base: string, label: string): ElementSpec[] {
    const contract = `${base}Contract`, service = `${base}Service`, controller = `${base}Controller`, privilege = `${base}Generate`;
    return [
        {
            objectType: 'AxClass', objectName: contract, body: {
                declaration: `${doc(`Parameters of ${base}.`)}[DataContractAttribute]\nclass ${contract}\n{\n    TransDate transDate;\n}`,
                methods: [`${doc('The date the job works for.')}[DataMemberAttribute]\npublic TransDate parmTransDate(TransDate _transDate = transDate)\n{\n    transDate = _transDate;\n    return transDate;\n}`],
            },
        },
        {
            objectType: 'AxClass', objectName: service, body: {
                declaration: `${doc(`${base}: the work, run by ${controller} in batch or interactively.`)}class ${service} extends SysOperationServiceBase\n{\n}`,
                methods: [`${doc('Runs the job for the contract\'s parameters.', '/// <param name="_contract">The parameters.</param>\n')}public void process(${contract} _contract)\n{\n    // Write the job's work here for _contract.parmTransDate(), in one transaction per unit of work so a restart can continue.\n}`],
            },
        },
        {
            objectType: 'AxClass', objectName: controller, body: {
                declaration: `${doc(`Starts ${base} (dialog, batch scheduling) for ${service}.`)}class ${controller} extends SysOperationServiceController\n{\n}`,
                methods: [
                    `${doc('Entry point of the menu item.', '/// <param name="_args">Menu item arguments.</param>\n')}public static void main(Args _args)\n{\n    ${controller} controller = new ${controller}(classStr(${service}), methodStr(${service}, process), SysOperationExecutionMode::Synchronous);\n    controller.parmArgs(_args);\n    controller.startOperation();\n}`,
                    `${doc('The caption of the dialog and the batch job.', '/// <returns>The caption.</returns>\n')}public ClassDescription defaultCaption()\n{\n    return ${xppString(label)};\n}`,
                ],
            },
        },
        { objectType: 'AxMenuItemAction', objectName: base, body: { properties: { Label: label, ObjectType: 'Class', Object: controller } } },
        {
            objectType: 'AxSecurityPrivilege', objectName: privilege, body: {
                properties: { Label: label },
                entryPoints: [{ name: base, objectType: 'MenuItemAction', objectName: base, grant: 'Read,Update,Create,Correct,Delete' }],
            },
        },
    ];
}

interface Step { describe: string; run(ctx: StudioContext): Promise<string> }

interface Scaffold { elements: ElementSpec[]; before?: Step[]; after: Step[]; next: string }

const Kinds = ['batchJob', 'report', 'workflow', 'service', 'tableWithForm', 'dataEntity', 'businessEvent', 'numberSequence', 'feature'] as const;

/** A label of the label file when one is given (the text otherwise, which best practice reports). */
async function label(ctx: StudioContext, labelFile: string | undefined, id: string, text: string, apply: boolean): Promise<string> {
    if (!labelFile || !apply) {
        return labelFile ? `@${labelFile}:${id}` : text;
    }
    const result = await ctx.bridge('create_label', { labelFileId: labelFile, language: 'en-US', labelId: id, text });
    return result?.success ? `@${labelFile}:${id}` : text;
}

async function tableFields(ctx: StudioContext, table: string): Promise<{ table: string; fields: SourceField[]; fieldGroups: string[] }> {
    const result = await ok(ctx, 'get_table_fields', { tableName: table });
    return { table: result.table ?? table, fields: result.fields ?? [], fieldGroups: result.fieldGroups ?? [] };
}

function pick(available: SourceField[], names: string[] | undefined, what: string): SourceField[] {
    if (!names?.length) {
        return available;
    }
    const byName = new Map(available.map(f => [f.name.toLowerCase(), f]));
    const missing = names.filter(n => !byName.has(n.toLowerCase()));
    if (missing.length) {
        throw new Error(`${what}: ${missing.join(', ')} not found or not supported. Available: ${available.map(f => f.name).join(', ')}.`);
    }
    return names.map(n => byName.get(n.toLowerCase())!);
}

/** Ownership of a standard or other-model element a wizard extends: flags the server needs, or a refusal to show the user. */
async function ownership(ctx: StudioContext, objectType: string, objectName: string, model: string, args: Record<string, any>)
    : Promise<{ sameModel: boolean; flags: Record<string, unknown>; addReference?: string }> {
    const result = await ctx.bridge('classify_ownership', { objectType, objectName, modelName: model, intent: 'extend', extensionKind: 'coc' }).catch(() => undefined);
    const kind = String(result?.case ?? result?.ownershipCase ?? '').toLowerCase();
    if (kind === 'samemodel') {
        return { sameModel: true, flags: {} };
    }
    if (['samepackageothercustommodel', 'referencedcustompackage', 'unreferencedcustompackage'].includes(kind)) {
        if (result.canExtend === false || result.wouldCreateReferenceCycle || result.samePackageSealed) {
            throw new Error(result.cannotExtendReason || result.message || `${objectName} (in ${result.ownerModel}) cannot be extended from ${model}.`);
        }
        if (args.ownershipChoice !== 'extend') {
            throw new Error(`${result.message || `${objectName} belongs to custom model ${result.ownerModel}.`} Ask the user whether to extend it from ${model}`
                + `${result.needsPackageReference ? ` (adds a reference to package ${result.ownerPackage})` : ''}; if yes, call again with ownershipChoice: "extend".`);
        }
        return { sameModel: false, flags: { ownershipChoice: 'extend', ownershipReason: 'Confirmed by the user in Claude' },
            addReference: result.needsPackageReference ? result.ownerPackage : undefined };
    }
    return { sameModel: false, flags: {} };
}

async function addPackageReference(ctx: StudioContext, model: string, pkg: string): Promise<void> {
    const current = await ok(ctx, 'get_model', { name: model });
    const references: string[] = current.references ?? [];
    if (!references.some(r => r.toLowerCase() === pkg.toLowerCase())) {
        await ok(ctx, 'update_model', { name: model, displayName: current.displayName, description: current.description, references: [...references, pkg],
            internalsVisibleTo: current.internalsVisibleTo });
    }
}

async function build(kind: string, args: Record<string, any>, ctx: StudioContext, model: string, apply: boolean): Promise<Scaffold> {
    const lf = optionalString(args, 'labelFile', NamePattern);
    const name = (key: string) => requireString(args, key, NamePattern);
    const text = (key: string) => requireString(args, key);
    switch (kind) {
        case 'batchJob': {
            const base = name('base');
            return { elements: batchJobElements(base, await label(ctx, lf, base, text('caption'), apply)), after: [],
                next: `Write the job in ${base}Service.process; add the privilege ${base}Generate to a duty.` };
        }
        case 'service': {
            const base = name('base');
            return { elements: serviceElements(base, await label(ctx, lf, base, text('caption'), apply)), after: [],
                next: `After deployment the operation is at /api/services/${base}ServiceGroup/${base}Service/process; add the privilege ${base}Invoke to a role for the calling app.` };
        }
        case 'tableWithForm': {
            const base = name('base');
            return {
                elements: tableFormElements({ base, label: await label(ctx, lf, base, text('caption'), apply), keyLabel: await label(ctx, lf, `${base}Id`, text('keyCaption'), apply) }),
                after: [], next: `Add fields to ${base} and its Overview field group, the menu item to a menu, and the privileges ${base}View and ${base}Maintain to duties.`,
            };
        }
        case 'report': {
            const base = name('base');
            const source = await tableFields(ctx, name('sourceTable'));
            const available = source.fields.filter(reportFieldsSupported);
            const fields = pick(available, stringArray(args, 'fields'), 'fields');
            const dateName = optionalString(args, 'dateField', NamePattern);
            const dateField = dateName ? pick(available.filter(f => ['Date', 'UtcDateTime', 'DateTime'].includes(f.type)), [dateName], 'dateField')[0] : undefined;
            return {
                elements: reportElements({ base, label: await label(ctx, lf, base, text('caption'), apply), sourceTable: source.table, fields, dateField }),
                after: [], next: `Add the privilege ${base}View to a duty and the menu item to a menu, build, then deploy the report.`,
            };
        }
        case 'workflow': {
            const table = name('table');
            const read = await ok(ctx, 'read_object', { objectType: 'AxTable', objectName: table });
            if ((read.modelName ?? '').toLowerCase() !== model.toLowerCase()) {
                throw new Error(`${table} belongs to ${read.modelName}; the workflow wizard changes the table, so use a table of ${model}.`);
            }
            if ((read.methods ?? []).some((m: { name?: string }) => (m.name ?? '').toLowerCase() === 'cansubmittoworkflow')) {
                throw new Error(`${table} already has canSubmitToWorkflow: it is already used by a workflow.`);
            }
            const base = optionalString(args, 'base', NamePattern) ?? `${table}Approval`;
            const documentMenuItem = name('documentMenuItem');
            const menuItem = await ok(ctx, 'read_object', { objectType: 'AxMenuItemDisplay', objectName: documentMenuItem });
            const groups = (await tableFields(ctx, table)).fieldGroups;
            const preview = optionalString(args, 'previewFieldGroup', NamePattern);
            if (preview && !groups.includes(preview)) {
                throw new Error(`${table} has no field group ${preview}. Field groups: ${groups.join(', ')}.`);
            }
            const input: WorkflowInput = { base, label: await label(ctx, lf, base, text('caption'), apply), table, documentMenuItem, module: optionalString(args, 'module', NamePattern) ?? 'Basic', previewFieldGroup: preview };
            const changes = workflowTableChanges(input);
            const form = String(menuItem.properties?.Object ?? '');
            return {
                elements: workflowElements(input),
                after: [
                    {
                        describe: `${table}: the ${base}Status field, canSubmitToWorkflow and setWorkflowStatus`,
                        run: async c => {
                            const r = await c.bridge('update_object', { objectType: 'AxTable', objectName: table, fields: [changes.field], methods: changes.methods });
                            return r?.success ? `${table} got the ${base}Status field, canSubmitToWorkflow and setWorkflowStatus.` : `${table} could not be changed (${r?.message}); add the field and the two methods by hand.`;
                        },
                    },
                    { describe: `form ${form || '(of the menu item)'}: WorkflowEnabled, WorkflowDatasource, WorkflowType on Design`, run: c => enableFormWorkflow(c, model, form, table, `${base}Type`) },
                ],
                next: `Add the privileges ${base}Submitter and ${base}Approver to duties, build, then configure the workflow in the web client.`,
            };
        }
        case 'dataEntity': {
            const table = name('table');
            const read = await ok(ctx, 'read_object', { objectType: 'AxTable', objectName: table });
            const available = (await tableFields(ctx, table)).fields.filter(entityFieldSupported);
            const fields = pick(available, stringArray(args, 'fields'), 'fields');
            const entity = optionalString(args, 'entity', NamePattern) ?? `${table}Entity`;
            const publicName = optionalString(args, 'publicName', NamePattern) ?? table.replace(/^[A-Z]{2,4}(?=[A-Z][a-z])/, '');
            const collectionName = optionalString(args, 'collectionName', NamePattern) ?? `${publicName}s`;
            const keyIndex = String(read.properties?.ReplacementKey || read.properties?.PrimaryIndex || '');
            const indexFields: string[] = ((read.indexes ?? []) as { name?: string; fields?: string[] }[])
                .find(i => (i.name ?? '').toLowerCase() === keyIndex.toLowerCase())?.fields ?? [];
            const keyFields = stringArray(args, 'keyFields', NamePattern) ?? indexFields;
            const missing = keyFields.filter(k => !fields.some(f => f.name.toLowerCase() === k.toLowerCase()));
            if (!keyFields.length || missing.length) {
                throw new Error(keyFields.length ? `The entity must include the key field(s) ${missing.join(', ')}.` : `${table} has no natural key index: give keyFields.`);
            }
            const perCompany = String(read.properties?.SaveDataPerCompany ?? 'Yes') !== 'No';
            return {
                elements: dataEntityElements({ entity, table, label: await label(ctx, lf, entity, optionalString(args, 'caption') ?? table, apply), publicName, collectionName, fields, keyFields, perCompany }),
                after: [], next: `The staging table ${stagingTableName(entity)} comes with it. Add the privileges to duties, build and synchronize; the entity is then at /data/${collectionName} and in data management.`,
            };
        }
        case 'businessEvent': {
            const shape = await tableFields(ctx, name('table'));
            const table = shape.table;
            const own = await ownership(ctx, 'AxTable', table, model, args);
            const fields = pick(shape.fields as EventField[], stringArray(args, 'fields'), 'fields');
            const trigger = args.trigger === 'update' ? 'update' as const : 'insert' as const;
            const base = name('base');
            const module = optionalString(args, 'module', NamePattern) ?? 'Customer';
            const elements = businessEventElements({
                base, label: await label(ctx, lf, `${base}Name`, text('caption'), apply), description: await label(ctx, lf, `${base}Description`, text('description'), apply),
                table, fields, module, trigger, sameModelTable: own.sameModel, tableExtensionFlags: own.flags,
            });
            const after: Step[] = [];
            const before: Step[] = [];
            if (own.addReference) before.push({ describe: `reference to package ${own.addReference} in ${model}`, run: async c => { await addPackageReference(c, model, own.addReference!); return ''; } });
            if (own.sameModel) {
                after.push({
                    describe: `${trigger}() on ${table} that sends the event`,
                    run: async c => {
                        const read = await c.bridge('read_object', { objectType: 'AxTable', objectName: table });
                        if (((read?.methods ?? []) as { name: string }[]).some(m => m.name.toLowerCase() === trigger)) {
                            return `${table} already defines ${trigger}(): add ${base}BusinessEvent::newFrom${table}(this).send() (guarded by BusinessEventsConfigurationReader::isBusinessEventEnabled) to it.`;
                        }
                        const r = await c.bridge('update_object', { objectType: 'AxTable', objectName: table, methods: [businessEventTableTrigger({ base, table, trigger })] });
                        return r?.success ? `Added ${trigger}() on ${table}.` : `Could not add ${trigger}() on ${table} (${r?.message}).`;
                    },
                });
            }
            return { elements, before, after, next: 'After deploying, rebuild the business event catalog (System administration > Business events > Manage > Rebuild business event catalog) and activate the event.' };
        }
        case 'numberSequence': {
            const edt = name('edt');
            const moduleClass = optionalString(args, 'moduleClass', NamePattern) ?? 'NumberSeqModuleCustomer';
            const parametersTable = optionalString(args, 'parametersTable', NamePattern) ?? 'CustParameters';
            const moduleOwn = await ownership(ctx, 'AxClass', moduleClass, model, args);
            const paramsOwn = await ownership(ctx, 'AxTable', parametersTable, model, args);
            const table = optionalString(args, 'table', NamePattern);
            const field = table ? optionalString(args, 'field', NamePattern) ?? edt.replace(/^[A-Z]{2,4}/, '') : undefined;
            const prefix = edt.replace(/[a-z].*$/, '').slice(0, -1) || model;
            const input = { edt, label: await label(ctx, lf, edt, text('caption'), apply), moduleClass, parametersTable, table, field, prefix,
                sameModelParametersTable: paramsOwn.sameModel, moduleClassFlags: moduleOwn.flags, parametersTableFlags: paramsOwn.flags };
            const after: Step[] = [];
            const before: Step[] = [];
            for (const pkg of new Set([moduleOwn.addReference, paramsOwn.addReference].filter((p): p is string => !!p))) {
                before.push({ describe: `reference to package ${pkg} in ${model}`, run: async c => { await addPackageReference(c, model, pkg); return ''; } });
            }
            if (paramsOwn.sameModel) {
                after.push({ describe: `${parametersTable}.numRef${edt}()`, run: async c => {
                    const r = await c.bridge('update_object', { objectType: 'AxTable', objectName: parametersTable, methods: [numberSequenceNumRefMethod(edt)] });
                    return r?.success ? '' : `${parametersTable}.numRef${edt}() could not be added (${r?.message}).`;
                } });
            }
            if (table && field) {
                after.push({ describe: `${table}.${field} gets the next number in initValue`, run: async c => {
                    const read = await c.bridge('read_object', { objectType: 'AxTable', objectName: table });
                    if (!read?.success || (read.modelName ?? '').toLowerCase() !== model.toLowerCase()) {
                        return `${table} is not a table of ${model}: set ${field} with NumberSeq::newGetNum(${parametersTable}::numRef${edt}()).num() yourself.`;
                    }
                    if ((read.methods ?? []).some((m: { name: string }) => m.name.toLowerCase() === 'initvalue')) {
                        return `${table} already has initValue: add this.${field} = NumberSeq::newGetNum(${parametersTable}::numRef${edt}()).num(); to it.`;
                    }
                    const hasField = ((await c.bridge('get_table_fields', { tableName: table }))?.fields ?? []).some((f: { name: string }) => f.name.toLowerCase() === field.toLowerCase());
                    const r = await c.bridge('update_object', { objectType: 'AxTable', objectName: table, methods: [numberSequenceInitValue(input)],
                        ...hasField ? {} : { fields: [{ name: field, fieldType: 'String', extendedDataType: edt }] } });
                    return r?.success ? `${table}.${field} gets the next number in initValue.` : `${table} could not be changed (${r?.message}).`;
                } });
            }
            return { elements: numberSequenceElements(input), before, after, next: `After deploying, run Number sequences > Generate (or set up the reference on the ${parametersTable} form).` };
        }
        case 'feature': {
            const featureName = name('name');
            return {
                elements: featureElements({ name: featureName, label: await label(ctx, lf, featureName, text('caption'), apply), summary: await label(ctx, lf, `${featureName}Summary`, text('summary'), apply),
                    module: optionalString(args, 'module', NamePattern) ?? 'AccountsReceivable', enabledByDefault: args.enabledByDefault === true }),
                after: [], next: `Guard new behaviour with if (${featureName}::isEnabled()) { ... }; after deploying, Feature management > Check for updates lists it.`,
            };
        }
        default:
            throw new Error(`Unknown kind '${kind}'. Kinds: ${Kinds.join(', ')}.`);
    }
}

/** Sets WorkflowEnabled, WorkflowDatasource and WorkflowType on the form's design when the form is in the model. */
async function enableFormWorkflow(ctx: StudioContext, model: string, form: string, table: string, type: string): Promise<string> {
    const manual = `On the form, set Design > WorkflowEnabled = Yes, WorkflowDatasource = the ${table} data source, WorkflowType = ${type}.`;
    if (!form) {
        return manual;
    }
    const read = await ctx.bridge('read_object', { objectType: 'AxForm', objectName: form, sections: ['dataSources'] });
    if (!read?.success || (read.modelName ?? '').toLowerCase() !== model.toLowerCase()) {
        return `Form ${form} is not in ${model}. ${manual}`;
    }
    const ds = ((read.dataSources ?? []) as { name?: string; Name?: string; table?: string; Table?: string }[]).find(d => (d.table ?? d.Table ?? '').toLowerCase() === table.toLowerCase());
    const dsName = ds?.name ?? ds?.Name;
    if (!dsName) {
        return `Form ${form} has no ${table} data source. ${manual}`;
    }
    for (const [property, value] of [['WorkflowEnabled', 'Yes'], ['WorkflowDatasource', dsName], ['WorkflowType', type]]) {
        const result = await ctx.bridge('set_element_property', { objectType: 'AxForm', objectName: form, path: ['Design'], property, value });
        if (!result?.success) {
            return `Form ${form}: ${property} could not be set (${result?.message}). ${manual}`;
        }
    }
    return `Form ${form} shows the workflow bar.`;
}

/** Creates the elements in order; when one fails the ones created before are deleted again (all or nothing). */
async function createElements(ctx: StudioContext, model: string, elements: ElementSpec[]): Promise<string[]> {
    const created: ElementSpec[] = [];
    const notes: string[] = [];
    for (const element of elements) {
        const result = await ctx.bridge('create_object', { objectType: element.objectType, objectName: element.objectName, modelName: model, ...element.body });
        if (!result?.success) {
            const removed: string[] = [];
            for (const done of [...created].reverse()) {
                const r = await ctx.bridge('delete_object', { objectType: done.objectType, objectName: done.objectName }).catch(() => undefined);
                if (r?.success) removed.push(done.objectName);
            }
            throw new Error(`${element.objectType.replace(/^Ax/, '')} ${element.objectName}: ${result?.message}`
                + (created.length ? removed.length === created.length ? ' The elements created before it were removed again.' : ` Not removed: ${created.filter(c => !removed.includes(c.objectName)).map(c => c.objectName).join(', ')}.` : ''));
        }
        const project = await addToProject(ctx, element.objectType, element.objectName);
        if (project) notes.push(`${element.objectName}${project}`);
        created.push(element);
    }
    return notes;
}

export const scaffoldTools: StudioTool[] = [
    {
        name: 'xpp_scaffold',
        changes: true,
        description: 'F&O Studio\'s wizards: creates a complete, compiling set of elements that follows Microsoft\'s patterns, in your model, added '
            + 'to the project. kind and its arguments: '
            + 'batchJob (base, caption): SysOperation contract/service/controller, action menu item, privilege. '
            + 'report (base, caption, sourceTable, fields?, dateField?): SSRS report with temp table, data provider, contract, controller, menu item, privilege. '
            + 'workflow (table of your model, documentMenuItem, caption, base?, module?, previewFieldGroup?): approval workflow type/approval, submit/'
            + 'event handlers, status field and methods on the table, workflow on the form. '
            + 'service (base, caption): custom service, request/response contracts, service group, privilege. '
            + 'tableWithForm (base, caption, keyCaption): setup table, SimpleList form, menu item, View/Maintain privileges. '
            + 'dataEntity (table, entity?, caption?, publicName?, collectionName?, fields?, keyFields?): OData/DMF entity with staging table and privileges. '
            + 'businessEvent (table, fields?, trigger insert|update, base, caption, description, module?): contract, event class, table trigger. '
            + 'numberSequence (edt, caption, moduleClass?, parametersTable?, table?, field?): EDT, loadModule extension, numRef, optional initValue. '
            + 'feature (name, caption, summary, module?, enabledByDefault?): Feature management class with isEnabled(). '
            + 'labelFile: a label file of your model for the captions (otherwise plain text, which best practice flags). '
            + 'Without apply: true it only lists what it would create: show the user, then apply. Build afterwards.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: [...Kinds] },
                apply: { type: 'boolean' },
                modelName: { type: 'string' },
                labelFile: { type: 'string' },
                base: { type: 'string' }, caption: { type: 'string' }, keyCaption: { type: 'string' }, description: { type: 'string' },
                sourceTable: { type: 'string' }, table: { type: 'string' }, fields: { type: 'array', items: { type: 'string' } }, dateField: { type: 'string' },
                documentMenuItem: { type: 'string' }, module: { type: 'string' }, previewFieldGroup: { type: 'string' },
                entity: { type: 'string' }, publicName: { type: 'string' }, collectionName: { type: 'string' }, keyFields: { type: 'array', items: { type: 'string' } },
                trigger: { type: 'string', enum: ['insert', 'update'] },
                edt: { type: 'string' }, moduleClass: { type: 'string' }, parametersTable: { type: 'string' }, field: { type: 'string' },
                name: { type: 'string' }, summary: { type: 'string' }, enabledByDefault: { type: 'boolean' },
                ownershipChoice: { type: 'string', enum: ['extend'], description: 'Only after the user agreed to extend another custom model\'s element.' },
            },
            required: ['kind'],
        },
        async handler(args, ctx) {
            const kind = requireString(args, 'kind');
            const apply = args.apply === true;
            const model = await targetModel(ctx, args);
            const plan = await build(kind, args, ctx, model, apply);
            const exists: string[] = [];
            for (const e of plan.elements) {
                const found = await ctx.bridge('find_object', { objectName: e.objectName, objectType: e.objectType, exactMatch: true, maxResults: 1 });
                if ((found?.matches ?? []).length) exists.push(`${e.objectType} ${e.objectName}`);
            }
            const list = plan.elements.map(e => `- ${e.objectType} ${e.objectName}`).join('\n');
            if (!apply) {
                return [`${kind} in ${model} would create:`, ...(plan.before ?? []).map(s => `- first: ${s.describe}`), list, ...plan.after.map(s => `- then: ${s.describe}`),
                    ...exists.length ? [`Already exist (choose other names): ${exists.join(', ')}`] : [], `Next: ${plan.next}`,
                    'Call again with apply: true after the user agrees.'].join('\n');
            }
            if (exists.length) {
                throw new Error(`Already exist: ${exists.join(', ')}. Choose other names.`);
            }
            for (const step of plan.before ?? []) {
                await step.run(ctx);
            }
            const notes = await createElements(ctx, model, plan.elements);
            for (const step of plan.after) {
                notes.push(await step.run(ctx).catch((err: Error) => `${step.describe}: ${err.message}`));
            }
            return [`Created in ${model}:`, list, ...notes.filter(Boolean), `Next: ${plan.next} Build with xpp_build.`].join('\n');
        },
    },
];

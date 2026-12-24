import { FunctionalInputError } from '../functional/errors';

export interface DesignParameter { name: string; default?: string; description?: string }
export interface DesignOutput { name: string; description?: string }
export interface DesignExpectation { field: string; operator: string; value?: string }
export interface DesignStep {
    kind: string;
    title?: string;
    control?: string;
    label?: string;
    form?: string;
    menuItem?: string;
    menuItemType?: string;
    field?: string;
    value?: string;
    operator?: string;
    output?: string;
    entity?: string;
    id?: string;
    filter?: string;
    select?: string[];
    outputs?: Record<string, string>;
    expect?: DesignExpectation[];
    seconds?: number;
}
export interface DesignScenario {
    id: string;
    title: string;
    description?: string;
    source?: string;
    system?: 'fo' | 'ce' | 'both';
    parameters: DesignParameter[];
    outputs: DesignOutput[];
    steps: DesignStep[];
}
export interface DesignRun {
    id: string;
    scenario: string;
    chain?: string;
    order?: number;
    enabled?: boolean;
    dependsOn?: string[];
    description?: string;
    values?: Record<string, string>;
}
export interface DesignCheck {
    run: string;
    type: 'fo.odata' | 'ce.query' | 'fo.message';
    target?: string;
    filter?: string;
    field?: string;
    operator: string;
    expected?: string;
    description?: string;
}
export interface TestDesign {
    name: string;
    description?: string;
    systems?: { fo?: { url?: string; company?: string }; ce?: { url?: string; appId?: string } };
    scenarios: DesignScenario[];
    runs?: DesignRun[];
    checks?: DesignCheck[];
}

export const Operators = ['=', '!=', 'contains', 'notContains', '>', '>=', '<', '<=', 'empty', 'notEmpty'];
export const Builtins = ['today', 'now', 'unique', 'company'];
const Name = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const Control = /^[A-Za-z0-9_.:-]{1,128}$/;
const Field = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const Template = /\{\{\s*([^{}]*?)\s*\}\}/g;

type Arg = 'target' | 'value' | 'operator' | 'output' | 'menuItem' | 'field' | 'entity' | 'id' | 'filter' | 'query' | 'seconds' | 'label';
/** Which arguments each step kind needs (required) or accepts (optional). */
export const StepKinds: Record<string, { system: 'fo' | 'ce' | 'any'; required: Arg[]; optional?: Arg[]; description: string }> = {
    'fo.open': { system: 'fo', required: ['menuItem'], description: 'Open a menu item (menuItem; menuItemType display, action or output).' },
    'fo.findRecord': { system: 'fo', required: ['field', 'value'], optional: ['target'], description: 'Find and select a record: field = column label shown in the quick filter (for example "Purchase order"), value = key.' },
    'fo.openRecord': { system: 'fo', required: [], optional: ['target'], description: 'Open the selected record (the link in the selected grid row).' },
    'fo.click': { system: 'fo', required: ['target'], description: 'Click a button, menu item button, action pane tab or option (control and/or label).' },
    'fo.fill': { system: 'fo', required: ['target', 'value'], description: 'Enter a value in a field (lookups too).' },
    'fo.select': { system: 'fo', required: ['target', 'value'], description: 'Choose a value of a drop-down (enum) field by its text.' },
    'fo.setCheckbox': { system: 'fo', required: ['target', 'value'], description: 'Set a check box or toggle (value Yes/No).' },
    'fo.expand': { system: 'fo', required: ['target'], description: 'Expand a FastTab or section.' },
    'fo.tab': { system: 'fo', required: ['target'], description: 'Open a tab page.' },
    'fo.editMode': { system: 'fo', required: [], optional: ['target'], description: 'Switch the page to edit mode.' },
    'fo.closePage': { system: 'fo', required: [], optional: ['target'], description: 'Close the current page or dialog.' },
    'fo.waitProcessing': { system: 'fo', required: [], description: 'Wait until F&O finishes processing (posting, batch dialogs).' },
    'fo.capture': { system: 'fo', required: ['target', 'output'], description: 'Read a field and keep its value as an output (like Task Recorder Copy).' },
    'fo.expectField': { system: 'fo', required: ['target', 'operator'], optional: ['value'], description: 'Check a field value.' },
    'fo.expectMessage': { system: 'fo', required: ['value'], optional: ['operator'], description: 'Check that a message (info, warning or error) contains a text (operator contains or notContains).' },
    'fo.expectNoError': { system: 'fo', required: [], description: 'Fail when F&O shows an error message.' },
    'fo.odata': { system: 'fo', required: ['entity', 'filter'], optional: ['query'], description: 'Read an F&O data entity (OData, same signed-in session): entity set, filter, select, outputs {output: field}, expect [{field, operator, value}].' },
    'ce.open': { system: 'ce', required: ['entity'], optional: ['id'], description: 'Open a Dataverse / CE record form (entity logical name; id empty = new record).' },
    'ce.fill': { system: 'ce', required: ['field', 'value'], description: 'Type a text value in a field (logical name).' },
    'ce.lookup': { system: 'ce', required: ['field', 'value'], description: 'Pick a lookup record by its name.' },
    'ce.set': { system: 'ce', required: ['field', 'value'], description: 'Set a value through the form API (option sets: the number; yes/no: true/false), running onChange.' },
    'ce.save': { system: 'ce', required: [], description: 'Save the record.' },
    'ce.command': { system: 'ce', required: ['label'], description: 'Click a command bar button by its label.' },
    'ce.capture': { system: 'ce', required: ['field', 'output'], description: 'Keep a field value as an output (field "id" = record id).' },
    'ce.expectField': { system: 'ce', required: ['field', 'operator'], optional: ['value'], description: 'Check a field value on the open form.' },
    'ce.query': { system: 'ce', required: ['entity', 'filter'], optional: ['query'], description: 'Read Dataverse (Web API, same session): entity set, filter, select, outputs, expect.' },
    'set': { system: 'any', required: ['output', 'value'], description: 'Set an output from a value or template (for example "INV-{{unique}}").' },
    'manual': { system: 'any', required: [], description: 'A step the tester does by hand in the open browser (title = instruction); the run waits for Enter.' },
    'wait': { system: 'any', required: ['seconds'], description: 'Wait a number of seconds (prefer waitProcessing).' },
    'note': { system: 'any', required: [], description: 'A comment or section heading.' },
};

function fail(message: string): never { throw new FunctionalInputError(message); }
function text(value: unknown, where: string, max = 500, required = false): string | undefined {
    if (value === undefined || value === null || value === '') {
        if (required) fail(`${where} is required.`);
        return undefined;
    }
    if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
        fail(`${where} must be text of at most ${max} characters.`);
    }
    return value;
}
function name(value: unknown, where: string): string {
    if (typeof value !== 'string' || !Name.test(value)) fail(`${where} must be a name of letters, digits and _ starting with a letter (at most 40).`);
    return value;
}

/** The names a template refers to: {{Name}}, {{Run.Output}} or a built-in. */
export function templateNames(value: string): string[] {
    return [...value.matchAll(Template)].map(m => m[1]);
}

/** Validates and normalizes a test design; every identifier and template reference is checked before code is written. */
export function validateDesign(input: unknown): TestDesign {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('The design must be an object.');
    const d = input as TestDesign;
    const design: TestDesign = {
        name: text(d.name, 'design.name', 120, true)!,
        description: text(d.description, 'design.description', 2000),
        systems: {},
        scenarios: [],
    };
    const fo = d.systems?.fo, ce = d.systems?.ce;
    if (fo) {
        const url = text(fo.url, 'systems.fo.url', 200);
        if (url && !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.dynamics\.com\/?$/i.test(url)) fail('systems.fo.url must be https://<environment>.operations.dynamics.com (or empty for the tester to fill in).');
        const company = text(fo.company, 'systems.fo.company', 4);
        if (company && !/^[A-Za-z0-9]{1,4}$/.test(company)) fail('systems.fo.company must be a legal entity ID.');
        design.systems!.fo = { url: url?.replace(/\/$/, ''), company };
    }
    if (ce) {
        const url = text(ce.url, 'systems.ce.url', 200);
        if (url && !/^https:\/\/[a-z0-9-]+\.crm[0-9]*\.dynamics\.com\/?$/i.test(url)) fail('systems.ce.url must be https://<org>.crmN.dynamics.com (or empty).');
        const appId = text(ce.appId, 'systems.ce.appId', 36);
        if (appId && !/^[0-9a-f-]{36}$/i.test(appId)) fail('systems.ce.appId must be a GUID.');
        design.systems!.ce = { url: url?.replace(/\/$/, ''), appId };
    }
    if (!Array.isArray(d.scenarios) || d.scenarios.length < 1 || d.scenarios.length > 40) fail('Supply 1-40 scenarios.');
    const scenarioIds = new Set<string>();
    let totalSteps = 0;
    for (const [i, s] of d.scenarios.entries()) {
        const where = `scenarios[${i}]`;
        const id = name(s?.id, `${where}.id`);
        if (scenarioIds.has(id.toLowerCase())) fail(`Duplicate scenario id ${id}.`);
        scenarioIds.add(id.toLowerCase());
        const parameters = Array.isArray(s.parameters) ? s.parameters : [];
        const outputs = Array.isArray(s.outputs) ? s.outputs : [];
        if (parameters.length > 80 || outputs.length > 40) fail(`${where}: at most 80 parameters and 40 outputs.`);
        const names = new Set<string>();
        const scenario: DesignScenario = {
            id,
            title: text(s.title, `${where}.title`, 200, true)!,
            description: text(s.description, `${where}.description`, 2000),
            source: text(s.source, `${where}.source`, 500),
            system: s.system && ['fo', 'ce', 'both'].includes(s.system) ? s.system : undefined,
            parameters: parameters.map((p, j) => {
                const n = name(p?.name, `${where}.parameters[${j}].name`);
                if (names.has(n) || Builtins.includes(n)) fail(`${where}: duplicate or reserved name ${n}.`);
                names.add(n);
                return { name: n, default: text(p.default, `${n} default`, 500) ?? '', description: text(p.description, `${n} description`, 300) };
            }),
            outputs: outputs.map((o, j) => {
                const n = name(o?.name, `${where}.outputs[${j}].name`);
                if (names.has(n) || Builtins.includes(n)) fail(`${where}: duplicate or reserved name ${n}.`);
                names.add(n);
                return { name: n, description: text(o.description, `${n} description`, 300) };
            }),
            steps: [],
        };
        const outputNames = new Set(scenario.outputs.map(o => o.name));
        const checkTemplates = (value: string | undefined, at: string) => {
            for (const ref of templateNames(value ?? '')) {
                if (!names.has(ref) && !Builtins.includes(ref)) {
                    fail(`${at}: {{${ref}}} is not a parameter or output of scenario ${id} (other runs' outputs are chained through run values, not steps).`);
                }
            }
        };
        if (!Array.isArray(s.steps) || s.steps.length < 1 || s.steps.length > 400) fail(`${where}: supply 1-400 steps.`);
        totalSteps += s.steps.length;
        for (const [j, raw] of s.steps.entries()) {
            const at = `${id} step ${j + 1}`;
            const kind = raw?.kind;
            const spec = typeof kind === 'string' ? StepKinds[kind] : undefined;
            if (!spec) fail(`${at}: unknown step kind ${String(kind).slice(0, 40)}. Use one of: ${Object.keys(StepKinds).join(', ')}.`);
            const step: DesignStep = { kind, title: text(raw.title, `${at} title`, 300) };
            const args = new Set<Arg>([...spec.required, ...(spec.optional ?? [])]);
            if (args.has('target')) {
                step.control = raw.control === undefined ? undefined : (Control.test(raw.control) ? raw.control : fail(`${at}: control must be a control name.`));
                step.label = text(raw.label, `${at} label`, 200);
                step.form = raw.form === undefined ? undefined : (Control.test(raw.form) ? raw.form : fail(`${at}: form must be a form name.`));
                if (spec.required.includes('target') && !step.control && !step.label) fail(`${at}: give the control name and/or its label.`);
            }
            if (args.has('label') && kind === 'ce.command') step.label = text(raw.label, `${at} label`, 200, true);
            if (args.has('menuItem')) {
                step.menuItem = Control.test(raw.menuItem ?? '') ? raw.menuItem : fail(`${at}: menuItem must be a menu item name.`);
                step.menuItemType = raw.menuItemType && ['display', 'action', 'output'].includes(raw.menuItemType) ? raw.menuItemType : undefined;
            }
            if (args.has('field')) {
                if (kind === 'fo.findRecord') step.field = text(raw.field, `${at} field (the column label to filter on)`, 100, true);
                else step.field = Field.test(raw.field ?? '') ? raw.field : fail(`${at}: field must be a logical (field) name.`);
            }
            if (args.has('value')) {
                step.value = text(raw.value, `${at} value`, 500, spec.required.includes('value') && kind !== 'fo.fill' && kind !== 'ce.fill');
                if (step.value === undefined && spec.required.includes('value')) step.value = '';
                checkTemplates(step.value, at);
            }
            if (args.has('operator')) {
                step.operator = raw.operator ?? (kind === 'fo.expectMessage' ? 'contains' : undefined);
                if (!step.operator || !Operators.includes(step.operator)) fail(`${at}: operator must be one of ${Operators.join(', ')}.`);
            }
            if (args.has('output')) {
                step.output = name(raw.output, `${at} output`);
                if (!outputNames.has(step.output)) fail(`${at}: output ${step.output} must be declared in the scenario outputs.`);
            }
            if (args.has('entity')) step.entity = Field.test(raw.entity ?? '') ? raw.entity : fail(`${at}: entity must be an entity (set) name.`);
            if (args.has('id')) { step.id = text(raw.id, `${at} id`, 200); checkTemplates(step.id, at); }
            if (args.has('filter')) { step.filter = text(raw.filter, `${at} filter`, 1000, true); checkTemplates(step.filter, at); }
            if (args.has('query')) {
                if (raw.select !== undefined) {
                    if (!Array.isArray(raw.select) || raw.select.length > 30 || raw.select.some(f => !Field.test(f))) fail(`${at}: select must list field names.`);
                    step.select = raw.select;
                }
                if (raw.outputs !== undefined) {
                    if (typeof raw.outputs !== 'object' || Object.entries(raw.outputs).some(([o, f]) => !outputNames.has(o) || !Field.test(String(f)))) {
                        fail(`${at}: outputs maps declared outputs to field names.`);
                    }
                    step.outputs = raw.outputs;
                }
                if (raw.expect !== undefined) {
                    if (!Array.isArray(raw.expect) || raw.expect.length > 20) fail(`${at}: expect is a list of {field, operator, value}.`);
                    step.expect = raw.expect.map((e, k) => {
                        if (!Field.test(e?.field ?? '') || !Operators.includes(e.operator)) fail(`${at} expect[${k}]: needs a field and an operator.`);
                        const value = text(e.value, `${at} expect value`, 500);
                        checkTemplates(value, at);
                        return { field: e.field, operator: e.operator, value };
                    });
                }
            }
            if (args.has('seconds')) {
                if (!Number.isFinite(raw.seconds) || raw.seconds! < 0 || raw.seconds! > 600) fail(`${at}: seconds must be 0-600.`);
                step.seconds = raw.seconds;
            }
            if (kind === 'manual' && !step.title) fail(`${at}: a manual step needs a title with the instruction.`);
            scenario.steps.push(step);
        }
        design.scenarios.push(scenario);
    }
    if (totalSteps > 4000) fail('The design has more than 4000 steps in total.');

    const runs: DesignRun[] = Array.isArray(d.runs) && d.runs.length ? d.runs : design.scenarios.map((s, i) => ({ id: `${s.id}_1`.slice(0, 40), scenario: s.id, order: i + 1 }));
    if (runs.length > 300) fail('At most 300 runs.');
    const runIds = new Map<string, DesignRun>();
    design.runs = runs.map((r, i) => {
        const where = `runs[${i}]`;
        const id = name(r?.id, `${where}.id`);
        if (runIds.has(id.toLowerCase())) fail(`Duplicate run id ${id}.`);
        const scenario = design.scenarios.find(s => s.id === r.scenario) ?? fail(`${where}: unknown scenario ${String(r.scenario).slice(0, 40)}.`);
        const run: DesignRun = {
            id, scenario: scenario.id,
            chain: r.chain === undefined || r.chain === '' ? undefined : name(r.chain, `${where}.chain`),
            order: Number.isInteger(r.order) ? r.order : i + 1,
            enabled: r.enabled !== false,
            description: text(r.description, `${where}.description`, 300),
            dependsOn: [],
            values: {},
        };
        for (const [key, value] of Object.entries(r.values ?? {})) {
            if (!scenario.parameters.some(p => p.name === key)) fail(`${where}: ${key} is not a parameter of ${scenario.id}.`);
            run.values![key] = text(value, `${where}.values.${key}`, 500) ?? '';
        }
        runIds.set(id.toLowerCase(), run);
        return run;
    });
    for (const [i, r] of runs.entries()) {
        const run = design.runs[i];
        const scenario = design.scenarios.find(s => s.id === run.scenario)!;
        const deps = new Set<string>((Array.isArray(r.dependsOn) ? r.dependsOn : []).map(dep => name(dep, `runs[${i}].dependsOn`)));
        for (const value of Object.values(run.values!)) {
            for (const ref of templateNames(value)) {
                const [runRef, output] = ref.split('.');
                if (output === undefined) {
                    if (!Builtins.includes(ref) && !scenario.parameters.some(p => p.name === ref)) fail(`runs[${i}]: {{${ref}}} is not a built-in or parameter; chain other runs as {{RunId.Output}}.`);
                    continue;
                }
                const source = runIds.get(runRef.toLowerCase()) ?? fail(`runs[${i}]: {{${ref}}} refers to unknown run ${runRef}.`);
                const sourceScenario = design.scenarios.find(s => s.id === source.scenario)!;
                if (!sourceScenario.outputs.some(o => o.name === output)) fail(`runs[${i}]: run ${source.id} (${sourceScenario.id}) has no output ${output}.`);
                deps.add(source.id);
            }
        }
        for (const dep of deps) {
            if (!runIds.has(dep.toLowerCase()) || dep.toLowerCase() === run.id.toLowerCase()) fail(`runs[${i}]: invalid dependency ${dep}.`);
        }
        run.dependsOn = [...deps];
    }
    const visiting = new Set<string>(), done = new Set<string>();
    const visit = (id: string) => {
        if (done.has(id)) return;
        if (visiting.has(id)) fail(`Runs depend on each other in a cycle (${id}).`);
        visiting.add(id);
        for (const dep of runIds.get(id.toLowerCase())!.dependsOn!) visit(runIds.get(dep.toLowerCase())!.id);
        visiting.delete(id); done.add(id);
    };
    design.runs.forEach(r => visit(r.id));

    design.checks = (Array.isArray(d.checks) ? d.checks : []).map((c, i) => {
        const where = `checks[${i}]`;
        if (!runIds.has(String(c?.run).toLowerCase())) fail(`${where}: unknown run.`);
        if (!['fo.odata', 'ce.query', 'fo.message'].includes(c.type)) fail(`${where}: type must be fo.odata, ce.query or fo.message.`);
        if (!Operators.includes(c.operator)) fail(`${where}: invalid operator.`);
        if (c.type !== 'fo.message' && (!Field.test(c.target ?? '') || !Field.test(c.field ?? ''))) fail(`${where}: target (entity set) and field are required.`);
        return {
            run: runIds.get(String(c.run).toLowerCase())!.id, type: c.type, operator: c.operator,
            target: c.target, field: c.field,
            filter: text(c.filter, `${where}.filter`, 1000), expected: text(c.expected, `${where}.expected`, 500),
            description: text(c.description, `${where}.description`, 300),
        };
    });
    if (design.checks.length > 500) fail('At most 500 checks.');
    return design;
}

import { promises as fs } from 'fs';
import * as path from 'path';
import { SaxesParser } from 'saxes';
import { readZip } from '../launcher/zip';
import { FunctionalInputError } from '../functional/errors';
import { DesignParameter, DesignOutput, DesignScenario, DesignStep } from './design';

const RecordingNamespace = 'http://schemas.datacontract.org/2004/07/Microsoft.Dynamics.Client.ServerForm.TaskRecording';
const SchemaInstance = 'http://www.w3.org/2001/XMLSchema-instance';
const MaxBytes = 8 * 1024 * 1024;
const MaxElements = 200_000;
const Identifier = /^[A-Za-z0-9_.:-]{1,128}$/;

/** A generic element of the DataContract XML: local name, xsi:type, text and children. */
interface XmlNode {
    name: string;
    type?: string;
    text: string;
    children: XmlNode[];
}

function parseXml(xml: string): XmlNode {
    const parser = new SaxesParser({ xmlns: true });
    const stack: XmlNode[] = [];
    let root: XmlNode | undefined;
    let count = 0;
    parser.on('doctype', () => { throw new FunctionalInputError('DTD declarations are not supported.'); });
    parser.on('opentag', tag => {
        if (++count > MaxElements) throw new FunctionalInputError('The recording has too many elements.');
        if (stack.length >= 80) throw new FunctionalInputError('Recording nesting exceeds 80 levels.');
        const typeAttribute = Object.values(tag.attributes).find(a => a.uri === SchemaInstance && a.local === 'type')?.value;
        const node: XmlNode = { name: tag.local, type: typeAttribute?.split(':').pop(), text: '', children: [] };
        if (stack.length === 0) {
            if (tag.local !== 'Recording' || tag.uri !== RecordingNamespace) {
                throw new FunctionalInputError('Expected a Task Recorder recording (Recording element in the Task Recorder namespace).');
            }
            root = node;
        } else {
            stack[stack.length - 1].children.push(node);
        }
        stack.push(node);
    });
    const text = (value: string) => { const node = stack[stack.length - 1]; if (node && node.text.length < 20_000) node.text += value; };
    parser.on('text', text);
    parser.on('cdata', text);
    parser.on('closetag', () => { stack.pop(); });
    try {
        parser.write(xml).close();
    } catch (error) {
        if (error instanceof FunctionalInputError) throw error;
        throw new FunctionalInputError('Malformed Task Recorder XML.');
    }
    if (!root) throw new FunctionalInputError('Malformed Task Recorder XML.');
    return root;
}

const child = (node: XmlNode | undefined, name: string) => node?.children.find(c => c.name === name);
const field = (node: XmlNode, name: string) => (child(node, name)?.text ?? '').trim();

/** Reads a developer recording (.xml) or an RSAT/LCS recording (.axtr, a ZIP whose Recording.xml is the same file). */
export async function readRecordingFile(file: string): Promise<{ xml: string; format: 'xml' | 'axtr' }> {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.startsWith('\\\\') || file.includes('\0')
        || !['.xml', '.axtr'].includes(path.extname(file).toLowerCase())) {
        throw new FunctionalInputError('Supply the absolute local path of a Task Recorder .xml (developer recording) or .axtr file; network paths are not supported.');
    }
    let bytes: Buffer;
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MaxBytes) {
            throw new FunctionalInputError('The recording must be a regular local file of at most 8 MiB.');
        }
        bytes = await fs.readFile(file);
    } catch (error) {
        if (error instanceof FunctionalInputError) throw error;
        throw new FunctionalInputError('The recording file could not be read.');
    }
    if (path.extname(file).toLowerCase() === '.xml') return { xml: bytes.toString('utf8'), format: 'xml' };
    let entries;
    try { entries = readZip(bytes, { maxEntries: 64, maxTotalBytes: 32 * 1024 * 1024 }); } catch {
        throw new FunctionalInputError('The .axtr file is not a valid recording package.');
    }
    const recording = entries.find(entry => entry.name.toLowerCase() === 'recording.xml');
    if (!recording || recording.data.length > MaxBytes) throw new FunctionalInputError('The .axtr package has no Recording.xml.');
    return { xml: recording.data.toString('utf8'), format: 'axtr' };
}

/** PascalCase identifier from a label, e.g. "CostCenter value" -> CostCenterValue. */
export function identifierFrom(text: string, fallback: string): string {
    const words = text.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    let id = words.map(w => w[0].toUpperCase() + w.slice(1)).join('');
    if (!id) id = fallback;
    if (!/^[A-Za-z]/.test(id)) id = fallback + id;
    return id.slice(0, 40);
}

export interface ConvertedRecording {
    scenario: DesignScenario;
    format: 'xml' | 'axtr';
    review: string[];
    counts: Record<string, number>;
}

/**
 * Turns a recording into a draft scenario for the test pack generator. Recorded input values become parameters with
 * the recorded value as default, Copy (Output) steps become outputs, Validate steps become checks, and grid row
 * selections (recorded only as a row number) become "find record" steps whose column and key the author must name.
 */
export function convertRecording(xml: string, format: 'xml' | 'axtr' = 'xml', scenarioId?: string): ConvertedRecording {
    if (typeof xml !== 'string' || !xml.trim() || xml.length > MaxBytes) throw new FunctionalInputError('Provide Task Recorder XML of at most 8 MiB.');
    const root = parseXml(xml.replace(/^\uFEFF/, ''));
    const forms = new Map<string, string>();
    for (const entry of child(root, 'FormContexts')?.children ?? []) {
        const key = field(entry, 'Key');
        const name = field(child(entry, 'Value') ?? entry, 'FormName');
        if (Identifier.test(key) && Identifier.test(name)) forms.set(key, name);
    }
    const name = field(root, 'Name') || 'Recording';
    const id = scenarioId ?? identifierFrom(name, 'Scenario');
    const parameters: DesignParameter[] = [];
    const outputs: DesignOutput[] = [];
    const steps: DesignStep[] = [];
    const review: string[] = [];
    const counts: Record<string, number> = {};
    const used = new Set<string>();
    const unique = (base: string) => { let n = base, i = 2; while (used.has(n)) n = `${base}${i++}`; used.add(n); return n; };
    const outputByGlobalId = new Map<string, string>();
    let currentForm: string | undefined;
    let lookupParent: string | undefined;

    const order = (nodes: XmlNode[]) => {
        const sequenced = nodes.map((node, index) => ({ node, index, seq: Number(field(node, 'Sequence')) }));
        if (sequenced.every(s => Number.isInteger(s.seq)) && new Set(sequenced.map(s => s.seq)).size === nodes.length) {
            sequenced.sort((a, b) => a.seq - b.seq);
        }
        return sequenced.map(s => s.node);
    };
    const count = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
    const target = (node: XmlNode) => {
        const formId = field(node, 'FormId');
        if (formId) currentForm = forms.get(formId) ?? currentForm;
        const control = field(node, 'ControlName');
        const label = field(node, 'ControlLabel');
        return {
            ...(Identifier.test(control) ? { control } : {}),
            ...(label ? { label: label.slice(0, 200) } : {}),
            ...(currentForm ? { form: currentForm } : {}),
        };
    };
    const title = (node: XmlNode, fallback: string) => (field(node, 'Description') || field(node, 'CustomDescription') || fallback).slice(0, 300);

    const visit = (node: XmlNode) => {
        // Clicks inside a lookup that a canonical "enter value" already replaced (until the flow is back on the parent form).
        if (lookupParent && node.type && node.type !== 'Scope') {
            const form = forms.get(field(node, 'FormId'));
            if (form && form !== lookupParent) {
                count('lookupSkipped');
                return;
            }
            if (form === lookupParent || node.type === 'MenuItemUserAction') lookupParent = undefined;
        }
        // A lookup or drop dialog interaction carries the equivalent "enter value" action (CanonicalActionAnnotation):
        // use it instead of the clicks inside the lookup.
        const canonical = child(node, 'Annotations')?.children.find(a => a.type === 'CanonicalActionAnnotation');
        const replacement = canonical && child(canonical, 'CanonicalUserAction');
        if (replacement && replacement.type && replacement !== node) {
            count('canonical');
            if (!field(replacement, 'Description') && field(node, 'Description')) {
                const description = child(replacement, 'Description');
                if (description) description.text = field(node, 'Description');
                else replacement.children.push({ name: 'Description', text: field(node, 'Description'), children: [] });
            }
            visit(replacement);
            lookupParent = forms.get(field(replacement, 'FormId')) ?? currentForm;
            return;
        }
        const type = node.type ?? '';
        switch (type) {
            case 'Scope':
            case 'ValidationUserAction':
                break;
            case 'MenuItemUserAction': {
                count('menuItem');
                const menuItem = field(node, 'MenuItemName');
                const kind = field(node, 'MenuItemType').toLowerCase();
                if (Identifier.test(menuItem)) {
                    steps.push({ kind: 'fo.open', title: title(node, `Open ${menuItem}`), menuItem,
                        ...(kind === 'action' || kind === 'output' ? { menuItemType: kind } : {}) });
                    currentForm = undefined;
                }
                break;
            }
            case 'TaskUserAction': {
                count('task');
                const actionType = field(node, 'UserActionType');
                const taskName = field(node, 'Name').slice(0, 200);
                steps.push({ kind: 'note', title: actionType === 'End' ? `End of task: ${taskName}` : `Task: ${taskName}` });
                break;
            }
            case 'InfoUserAction': {
                count('info');
                steps.push({ kind: 'note', title: (field(node, 'Text') || title(node, 'Information')).slice(0, 300) });
                break;
            }
            case 'PropertyUserAction': {
                const actionType = field(node, 'UserActionType');
                const where = target(node);
                const controlType = field(node, 'ControlType');
                const value = field(node, 'Value');
                const valueLabel = field(node, 'ValueLabel');
                const isReference = field(node, 'IsReference') === 'true';
                const base = identifierFrom(where.label ?? where.control ?? 'Value', 'Value');
                if (actionType === 'Output') {
                    count('copy');
                    const output = unique(base);
                    outputs.push({ name: output, description: `Copied from ${where.label ?? where.control} (Task Recorder Copy).` });
                    const globalId = field(node, 'GlobalId');
                    if (globalId) outputByGlobalId.set(globalId, output);
                    steps.push({ kind: 'fo.capture', title: title(node, `Copy ${where.label ?? where.control}`), ...where, output });
                    break;
                }
                let valueText: string;
                if (isReference) {
                    const referenced = outputByGlobalId.get(value);
                    valueText = referenced ? `{{${referenced}}}` : '';
                    if (!referenced) review.push(`Step ${steps.length + 1}: pastes a copied value that the recording does not identify; set its source.`);
                } else {
                    const parameter = unique(base + (actionType === 'Validation' ? 'Expected' : ''));
                    const shown = valueLabel && !valueLabel.startsWith('@') ? valueLabel : value;
                    parameters.push({ name: parameter, default: shown.slice(0, 500),
                        description: `${actionType === 'Validation' ? 'Expected value of' : 'Value for'} ${where.label ?? where.control}` });
                    valueText = `{{${parameter}}}`;
                }
                if (actionType === 'Validation') {
                    count('validate');
                    steps.push({ kind: 'fo.expectField', title: title(node, `Validate ${where.label ?? where.control}`), ...where, operator: '=', value: valueText });
                } else {
                    count('input');
                    const kind = /check|toggle|boolean|NoYes/i.test(controlType) || /^(true|false)$/i.test(value) ? 'fo.setCheckbox'
                        : /combo|enum/i.test(controlType) ? 'fo.select' : 'fo.fill';
                    steps.push({ kind, title: title(node, `Enter ${where.label ?? where.control}`), ...where, value: valueText });
                }
                break;
            }
            case 'CommandUserAction': {
                const command = field(node, 'CommandName');
                const where = target(node);
                const args = (child(node, 'Arguments')?.children ?? []).map(arg => field(arg, 'Value'));
                count(`command:${command}`);
                if (command === 'Click') {
                    steps.push({ kind: 'fo.click', title: title(node, `Click ${where.label ?? where.control}`), ...where });
                } else if (command === 'ChangeSelectedIndexInCache' || command === 'SelectRow' || command === 'MarkRow') {
                    const parameter = unique(identifierFrom(`${currentForm ?? 'Record'} key`, 'RecordKey'));
                    parameters.push({ name: parameter, default: '', description: `Key value of the record to select in ${where.control ?? 'the grid'} (recorded only as row ${args[0] ?? '?'}).` });
                    steps.push({ kind: 'fo.findRecord', title: title(node, 'Find and select the record'), ...where, field: '', value: `{{${parameter}}}` });
                    review.push(`Step ${steps.length}: the recording selected grid row ${args[0] ?? '?'}, not a specific record. Name the column (field) and the key value, or chain it from an earlier output.`);
                } else if (command === 'NavigationAction') {
                    steps.push({ kind: 'fo.openRecord', title: title(node, 'Open the selected record'), ...where });
                } else if (command === 'ExpandedChanged') {
                    steps.push({ kind: 'fo.expand', title: title(node, `Expand ${where.label ?? where.control}`), ...where });
                } else if (command === 'ActivateTab') {
                    steps.push({ kind: 'fo.tab', title: title(node, `Open tab ${where.label ?? where.control}`), ...where });
                } else if (command === 'ExecuteShortcuts' && args.includes('ViewEdit')) {
                    steps.push({ kind: 'fo.editMode', title: title(node, 'Switch to edit mode'), ...(where.form ? { form: where.form } : {}) });
                } else if (command === 'RequestClose') {
                    steps.push({ kind: 'fo.closePage', title: title(node, 'Close the page'), ...(where.form ? { form: where.form } : {}) });
                } else if (['TabShown', 'RequestPopup', 'OpenFormPart', 'OpenGridView', 'SetFocus', 'ApplyFilters'].includes(command)) {
                    // Side effects of other steps (a tab rendering, a lookup opening): the next step repeats them.
                } else {
                    review.push(`Step ${steps.length + 1}: recorded command "${command.slice(0, 60)}" on ${where.control ?? 'a control'} is not converted; add it by hand if it matters.`);
                    steps.push({ kind: 'note', title: `Not converted: ${command.slice(0, 60)} on ${where.label ?? where.control ?? 'a control'}` });
                }
                break;
            }
            default:
                if (/Annotation$/.test(type)) break;
                count(`unknown:${type}`);
                review.push(`A recorded "${type.slice(0, 60)}" action is not converted.`);
        }
        for (const next of order(child(node, 'Children')?.children ?? [])) visit(next);
    };

    const rootScope = child(root, 'RootScope');
    if (!rootScope) throw new FunctionalInputError('The recording has no RootScope.');
    for (const node of order(child(rootScope, 'Children')?.children ?? [])) visit(node);
    if (steps.length > 400) throw new FunctionalInputError('The recording has more than 400 steps; split it into several recordings.');
    if (!counts.validate) review.push('The recording has no Validate steps: add checks (field values, messages, OData or Dataverse reads) so the test proves the outcome.');

    return {
        scenario: {
            id,
            title: name.slice(0, 200),
            source: `Task Recorder ${format === 'axtr' ? 'package (.axtr)' : 'developer recording (.xml)'}: ${name.slice(0, 200)}`,
            system: 'fo',
            parameters,
            outputs,
            steps,
        },
        format,
        review,
        counts,
    };
}

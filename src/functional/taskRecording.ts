import { SaxesParser } from 'saxes';
import { FunctionalInputError } from './errors';

const RecordingNamespace = 'http://schemas.datacontract.org/2004/07/Microsoft.Dynamics.Client.ServerForm.TaskRecording';
const ArraysNamespace = 'http://schemas.microsoft.com/2003/10/Serialization/Arrays';
const SchemaInstance = 'http://www.w3.org/2001/XMLSchema-instance';
const Fields = new Set([
    'FormId', 'ControlName', 'ControlType', 'CommandName', 'PropertyName',
    'UserActionType', 'MenuItemName', 'MenuItemType', 'Sequence',
]);
const Identifier = /^[A-Za-z0-9_.:-]{1,128}$/;
const MaximumActions = 100;

interface RecordingNode {
    type: string;
    fields: Record<string, string>;
    children: RecordingNode[];
    sequence?: number;
}

interface Frame {
    name: string;
    ns: Record<string, string>;
    node?: RecordingNode;
    children?: RecordingNode[];
    capture?: string;
    text?: string;
    formEntry?: { key?: string; name?: string };
    contextCapture?: 'key' | 'name';
}

/** Interpret recording structure only; captured values, descriptions and annotations are never returned. */
export function inspectTaskRecording(xml: string): string {
    if (typeof xml !== 'string' || !xml.trim() || xml.length > 1_000_000) {
        throw new FunctionalInputError('Provide Task Recorder XML of at most 1,000,000 characters.');
    }

    const parser = new SaxesParser({ xmlns: true });
    const stack: Frame[] = [];
    const rootChildren: RecordingNode[] = [];
    const formNames = new Map<string, string>();
    let rootScopes = 0;
    let nodes = 0;
    let actions = 0;
    let scopeCount = 0;
    let rootScopeDepth = 0;
    let inActionTree = false;
    parser.on('doctype', () => { throw new FunctionalInputError('DTD declarations are not supported.'); });
    parser.on('opentag', tag => {
        if (stack.length >= 64) throw new FunctionalInputError('Recording nesting exceeds 64 levels.');
        if (stack.length === 0 && (tag.local !== 'Recording' || tag.uri !== RecordingNamespace)) {
            throw new FunctionalInputError('Expected a supported Task Recorder Recording namespace.');
        }
        if (tag.uri !== RecordingNamespace && tag.uri !== ArraysNamespace) {
            throw new FunctionalInputError('Unsupported recording element namespace.');
        }

        const parent = stack[stack.length - 1];
        const grandparent = stack[stack.length - 2];
        const frame: Frame = { name: tag.local, ns: tag.ns };
        if (parent?.name === 'FormContexts' && tag.uri === ArraysNamespace
            && /^KeyValueOfstringFormContext[A-Za-z0-9]+$/.test(tag.local)) frame.formEntry = {};
        if (parent?.formEntry && tag.local === 'Key' && tag.uri === ArraysNamespace) frame.contextCapture = 'key';
        if (parent?.name === 'Value' && grandparent?.formEntry && tag.local === 'FormName' && tag.uri === RecordingNamespace) {
            frame.contextCapture = 'name';
        }
        if (stack.length === 1 && tag.local === 'RootScope' && tag.uri === RecordingNamespace) {
            rootScopes++;
            rootScopeDepth = stack.length + 1;
            inActionTree = true;
        }

        if (rootScopeDepth && tag.local === 'Children'
            && (parent?.name === 'RootScope' || parent?.name === 'Node')) {
            frame.children = parent.name === 'RootScope' ? rootChildren : parent.node?.children;
            if (!frame.children) throw new FunctionalInputError('Unsupported recording action structure.');
        }
        if (rootScopeDepth && parent?.name === 'Children'
            && (grandparent?.name === 'RootScope' || grandparent?.name === 'Node') && tag.local !== 'Node') {
            throw new FunctionalInputError('Unsupported element in the recording action list.');
        }
        if (rootScopeDepth && tag.local === 'Node' && parent?.name === 'Children'
            && (grandparent?.name === 'RootScope' || grandparent?.name === 'Node')) {
            if (tag.uri !== RecordingNamespace) throw new FunctionalInputError('Unsupported action namespace.');
            if (++nodes > 500) throw new FunctionalInputError('Recording contains more than 500 nodes.');
            const type = Object.values(tag.attributes).find(a => a.uri === SchemaInstance && a.local === 'type')?.value;
            if (!type) throw new FunctionalInputError('A recording node has no action type.');
            const parts = type.split(':');
            if (parts.length > 2 || !Identifier.test(parts[parts.length - 1])) {
                throw new FunctionalInputError('A recording node has an invalid action type.');
            }
            const prefix = parts.length === 2 ? parts[0] : '';
            const binding = [frame, ...stack.slice().reverse()].find(item => Object.hasOwn(item.ns, prefix))?.ns[prefix];
            if (binding !== RecordingNamespace) throw new FunctionalInputError('Unsupported action type namespace.');
            const localType = parts[parts.length - 1];
            const node: RecordingNode = { type: localType, fields: {}, children: [] };
            parent.children?.push(node);
            frame.node = node;
            if (localType === 'Scope') {
                scopeCount++;
            } else if (++actions > MaximumActions) {
                throw new FunctionalInputError('Recording contains more than 100 actions.');
            }
        }

        if (parent?.node && Fields.has(tag.local)) {
            if (tag.uri !== RecordingNamespace) throw new FunctionalInputError('Unsupported action field namespace.');
            if (Object.hasOwn(parent.node.fields, tag.local)) {
                throw new FunctionalInputError('A recording action has a duplicate field.');
            }
            parent.node.fields[tag.local] = '';
            frame.capture = tag.local;
            frame.text = '';
        } else if (parent?.capture || parent?.contextCapture) {
            throw new FunctionalInputError('A recording action field has nested content.');
        }
        stack.push(frame);
    });

    const append = (text: string) => {
        const frame = stack[stack.length - 1];
        if (frame?.capture || frame?.contextCapture) {
            frame.text = (frame.text ?? '') + text;
            if (frame.text.length > 128) {
                throw new FunctionalInputError('A recording action identifier exceeds 128 characters.');
            }
        }
    };
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('closetag', () => {
        const frame = stack.pop();
        if (!frame) throw new FunctionalInputError('Malformed Task Recorder XML.');
        if (frame.capture) {
            const node = stack[stack.length - 1]?.node;
            if (node) node.fields[frame.capture] = (frame.text ?? '').trim();
        }
        if (frame.contextCapture) {
            const entry = stack.slice().reverse().find(item => item.formEntry)?.formEntry;
            if (entry) {
                if (entry[frame.contextCapture] !== undefined) throw new FunctionalInputError('Duplicate recording form context field.');
                entry[frame.contextCapture] = (frame.text ?? '').trim();
            }
        }
        if (frame.formEntry?.key && frame.formEntry.name
            && Identifier.test(frame.formEntry.key) && Identifier.test(frame.formEntry.name)) {
            if (formNames.has(frame.formEntry.key)) throw new FunctionalInputError('Duplicate recording form context key.');
            formNames.set(frame.formEntry.key, frame.formEntry.name);
        }
        const parent = stack[stack.length - 1];
        if (frame.name === 'Children' && rootScopeDepth && parent?.name !== 'RootScope' && parent?.name !== 'Node') {
            throw new FunctionalInputError('Unsupported recording action structure.');
        }
        if (rootScopeDepth && stack.length < rootScopeDepth) {
            rootScopeDepth = 0;
            inActionTree = false;
        }
    });

    try {
        parser.write(xml).close();
    } catch (error) {
        if (error instanceof FunctionalInputError) throw error;
        throw new FunctionalInputError('Malformed Task Recorder XML.');
    }
    if (rootScopes !== 1) throw new FunctionalInputError('Recording must contain exactly one RootScope.');
    if (inActionTree) throw new FunctionalInputError('Malformed Task Recorder XML.');

    let sequenceSeen = false;
    let sequenceMissing = false;
    const orderedNodes = (siblings: RecordingNode[]): RecordingNode[] => {
        const present = siblings.filter(item => item.fields.Sequence !== undefined);
        if (siblings.length > 1 && present.length === 0) sequenceMissing = true;
        if (present.length > 0) {
            sequenceSeen = true;
            const parsed = present.map(item => {
                const raw = item.fields.Sequence;
                if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) {
                    throw new FunctionalInputError('A recording action has an invalid Sequence value.');
                }
                return { node: item, value: Number(raw) };
            });
            if (new Set(parsed.map(item => item.value)).size !== parsed.length) {
                throw new FunctionalInputError('Recording sibling actions have duplicate Sequence values.');
            }
            if (present.length !== siblings.length) {
                sequenceMissing = true;
            } else if (siblings.length > 1) {
                parsed.sort((left, right) => left.value - right.value);
                return parsed.map(item => item.node);
            }
        }
        return siblings;
    };

    const steps: Array<Record<string, unknown>> = [];
    const walk = (siblings: RecordingNode[]) => {
        for (const node of orderedNodes(siblings)) {
            const fields = node.fields;
            const formFieldPresent = Object.hasOwn(fields, 'FormId');
            const rawForm = fields.FormId ?? '';
            const explicitForm = Identifier.test(rawForm) ? rawForm : undefined;
            const context = currentForm;
            let form: string | undefined;
            let formContext: 'explicit' | 'inherited' | 'unresolved';
            if (formFieldPresent) {
                currentForm = explicitForm;
                form = explicitForm;
                formContext = explicitForm ? 'explicit' : 'unresolved';
            } else {
                form = context;
                formContext = context ? 'inherited' : 'unresolved';
            }

            if (node.type !== 'Scope') {
                const control = Identifier.test(fields.ControlName ?? '') ? fields.ControlName : undefined;
                const controlType = Identifier.test(fields.ControlType ?? '') ? fields.ControlType : undefined;
                const base = { step: steps.length + 1, form, formName: form ? formNames.get(form) : undefined,
                    formContext, control, controlType };
                const menuItem = Identifier.test(fields.MenuItemName ?? '') ? fields.MenuItemName : undefined;
                if (node.type === 'MenuItemUserAction' && menuItem) {
                    steps.push({
                        step: steps.length + 1,
                        action: 'openMenuItem',
                        support: 'supported',
                        menuItem,
                        menuItemType: Identifier.test(fields.MenuItemType ?? '') ? fields.MenuItemType : undefined,
                        formContext: 'unresolved',
                    });
                    currentForm = undefined;
                } else if (node.type === 'CommandUserAction' && fields.CommandName === 'Click' && control) {
                    steps.push({ ...base, action: 'click', support: 'supported' });
                } else if (node.type === 'PropertyUserAction'
                    && fields.UserActionType === 'Input' && fields.PropertyName === 'Value' && control) {
                    steps.push({ ...base, action: 'input', support: 'supported', requiresTestValue: true });
                } else {
                    steps.push({ ...base, action: 'unsupported', support: 'unsupported' });
                    currentForm = undefined;
                }
            }
            walk(node.children);
        }
    };
    let currentForm: string | undefined;
    walk(rootChildren);

    const sequenceOrder = sequenceSeen
        ? (sequenceMissing ? 'partial' : 'present')
        : 'absent';
    const result = {
        steps,
        scopeCount,
        unsupported: steps.filter(step => step.support === 'unsupported').length,
        sequenceOrder,
        totalSteps: steps.length,
        omittedSteps: 0,
        notice: 'Sibling actions use numeric Sequence order when every sibling has a unique valid Sequence; otherwise they follow XML document order. '
            + 'Recorded values, descriptions, screenshots, annotations and unknown action type names are omitted. '
            + 'Form names resolve only through supplied FormContexts. Context is an explicit identifier or a limited inherited hint; it is not a verified UI locator. '
            + 'Review every step, add independently verified assertions and use separately supplied test values. '
            + 'No browser was opened and no test was generated or run.',
    };
    while (JSON.stringify(result).length > 10_000 && result.steps.length) {
        result.steps.pop();
        result.omittedSteps++;
    }
    return JSON.stringify(result);
}

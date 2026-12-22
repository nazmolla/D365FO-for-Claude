import { SaxesParser } from 'saxes';
import { promises as fs } from 'fs';
import * as path from 'path';
import { readZip } from '../launcher/zip';
import { FunctionalInputError } from './errors';

const MainNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const KnownSheets = ['General', 'MessageValidation', 'TestCaseSteps', 'CustomParameters'];
const MaxFileBytes = 16 * 1024 * 1024;

export async function inspectRSATParameterFile(file: string): Promise<string> {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.xlsx'
        || file.startsWith('\\\\') || file.includes('\0')) {
        throw new FunctionalInputError('Supply an explicit absolute local .xlsx path approved for inspection; network paths are not supported.');
    }
    let bytes: Buffer;
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MaxFileBytes) throw new FunctionalInputError('Workbook must be a regular local file of at most 16 MiB.');
        bytes = await fs.readFile(file);
    } catch (error) {
        if (error instanceof FunctionalInputError) throw error;
        throw new FunctionalInputError('The supplied workbook could not be read.');
    }
    return inspectRSATParameterWorkbook(bytes);
}

/** Inspect documented workbook sections, never cells, formulas, macros, credentials or test-user values. */
export function inspectRSATParameterWorkbook(input: Uint8Array): string {
    if (!(input instanceof Uint8Array) || input.length < 22 || input.length > MaxFileBytes) {
        throw new FunctionalInputError('Provide an Excel .xlsx workbook of at most 16 MiB.');
    }
    let entries;
    try { entries = readZip(Buffer.from(input), { maxEntries: 128, maxTotalBytes: MaxFileBytes }); } catch {
        throw new FunctionalInputError('Workbook ZIP is invalid, unsupported or exceeds its size limits.');
    }
    const names = entries.map(entry => entry.name.toLowerCase());
    if (new Set(names).size !== names.length || names.some(name =>
        /^xl\/(?:vbaproject|externallinks\/|embeddings\/|activex\/|macrosheets\/|connections\.)/.test(name))) {
        throw new FunctionalInputError('Duplicate parts, macros, embedded objects and external data links are not supported.');
    }
    const workbook = entries.find(entry => entry.name === 'xl/workbook.xml');
    const types = entries.find(entry => entry.name === '[Content_Types].xml');
    if (!workbook || !types || workbook.data.length > 2 * 1024 * 1024 || types.data.length > 128 * 1024) {
        throw new FunctionalInputError('Expected a bounded Office Open XML workbook manifest and content types.');
    }
    const sheets = new Set<string>();
    let sheetCount = 0;
    const parse = (bytes: Uint8Array, rootName: string, namespace: string, inspectSheet: boolean) => {
        const parser = new SaxesParser({ xmlns: true });
        const stack: string[] = [];
        let sheetLists = 0;
        const allSheets = new Set<string>();
        parser.on('doctype', () => { throw new FunctionalInputError('DTD declarations are not supported in workbooks.'); });
        parser.on('opentag', tag => {
            if (stack.length > 32 || tag.uri !== namespace
                || (stack.length === 0 && tag.local !== rootName)) {
                throw new FunctionalInputError('Unsupported workbook manifest structure or namespace.');
            }
            if (!inspectSheet && Object.values(tag.attributes).some(attribute => /macroEnabled|vbaProject/i.test(attribute.value))) {
                throw new FunctionalInputError('Macro-enabled workbooks are not supported.');
            }
            if (inspectSheet && tag.local === 'sheets') {
                if (stack.length !== 1 || ++sheetLists !== 1) throw new FunctionalInputError('Workbook contains an invalid worksheet list.');
            }
            if (inspectSheet && tag.local === 'sheet') {
                if (stack[stack.length - 1] !== 'sheets' || ++sheetCount > 32) throw new FunctionalInputError('Workbook worksheet list is invalid or too large.');
                const name = Object.values(tag.attributes).find(attribute => !attribute.uri && attribute.local === 'name')?.value;
                if (!name || name.length > 128 || allSheets.has(name.toLowerCase())) throw new FunctionalInputError('Workbook has invalid or duplicate worksheet names.');
                allSheets.add(name.toLowerCase());
                if (KnownSheets.includes(name)) sheets.add(name);
            }
            stack.push(tag.local);
        });
        parser.on('closetag', () => { stack.pop(); });
        try { parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close(); } catch (error) {
            if (error instanceof FunctionalInputError) throw error;
            throw new FunctionalInputError('Workbook manifest is malformed or is not UTF-8.');
        }
    };
    parse(types.data, 'Types', 'http://schemas.openxmlformats.org/package/2006/content-types', false);
    parse(workbook.data, 'workbook', MainNamespace, true);
    if (!sheets.has('General') || !sheets.has('TestCaseSteps')) {
        throw new FunctionalInputError('The workbook does not contain the documented RSAT General and TestCaseSteps worksheets.');
    }
    return JSON.stringify({
        format: 'RSAT parameter workbook (.xlsx)', worksheets: KnownSheets.filter(sheet => sheets.has(sheet)),
        worksheetCount: sheetCount, unrecognizedWorksheetCount: sheetCount - sheets.size,
        inspected: 'Documented worksheet sections only; not execution compatibility or parameter values.',
        cellValuesOmitted: true,
        next: 'Review company, test user and waits on General, input and validation steps on TestCaseSteps, '
            + 'and expected messages on MessageValidation in RSAT. Pair with the source recording and regenerate execution files in your installed RSAT version.',
        notice: 'No cells, formulas, macros or execution assemblies were executed. No RSAT test was run and no environment was contacted.',
    });
}

import { FunctionalInputError } from './errors';
import { MigrationField, validateMigration } from './migrationValidation';

export interface CsvMigrationInput {
    entity: string;
    ruleSource: string;
    fields: MigrationField[];
    keyFields: string[];
    csv: string;
    delimiter: ',' | ';' | '\t';
    columnMap: { source: string; field: string }[];
}

/**
 * Validate supplied CSV content without reading files or connecting to an environment.
 * Mapping and rules are supplied explicitly; type conversion is limited to unambiguous CSV literals.
 */
export function validateMigrationCsv(input: CsvMigrationInput): string {
    if (!input || typeof input !== 'object' || typeof input.csv !== 'string' || input.csv.length > 500_000
        || ![',', ';', '\t'].includes(input.delimiter) || !Array.isArray(input.columnMap)
        || input.columnMap.length < 1 || input.columnMap.length > 40 || !Array.isArray(input.fields)) {
        throw new FunctionalInputError('Provide CSV text of at most 500,000 characters, a delimiter and 1-40 explicit column mappings.');
    }
    const records = parseCsv(input.csv.replace(/^\uFEFF/, ''), input.delimiter);
    if (records.length < 1 || records[0].length < 1 || records[0].length > 100) {
        throw new FunctionalInputError('CSV requires a header with 1-100 columns.');
    }
    const header = records[0];
    if (header.some(name => !name.trim() || name.length > 100) || new Set(header).size !== header.length) {
        throw new FunctionalInputError('CSV column names must be nonempty, unique and at most 100 characters.');
    }
    const fields = new Map(input.fields.map(field => [field?.name, field]));
    const sources = new Set<string>();
    const targets = new Set<string>();
    for (const mapping of input.columnMap) {
        if (!mapping || typeof mapping !== 'object' || typeof mapping.source !== 'string' || typeof mapping.field !== 'string'
            || !header.includes(mapping.source) || !fields.has(mapping.field)
            || sources.has(mapping.source) || targets.has(mapping.field)) {
            throw new FunctionalInputError('Each mapping must use a distinct existing CSV column and a distinct supplied field rule.');
        }
        sources.add(mapping.source);
        targets.add(mapping.field);
    }
    const rows: Record<string, unknown>[] = [];
    for (let index = 1; index < records.length; index++) {
        const record = records[index];
        if (record.length !== header.length) {
            throw new FunctionalInputError(`CSV data record ${index} has ${record.length} columns; expected ${header.length}.`);
        }
        const row: Record<string, unknown> = Object.create(null);
        for (const mapping of input.columnMap) {
            const value = record[header.indexOf(mapping.source)];
            const field = fields.get(mapping.field)!;
            row[mapping.field] = convert(value, field.type);
        }
        rows.push(row);
    }
    const result = JSON.parse(validateMigration({
        entity: input.entity, ruleSource: input.ruleSource, fields: input.fields, keyFields: input.keyFields, rows,
    }));
    const unmapped = header.filter(name => !sources.has(name));
    const unmappedRules = input.fields.map(field => field.name).filter(name => !targets.has(name));
    result.inputFormat = 'CSV';
    result.unmappedColumns = unmapped.slice(0, 30);
    result.unmappedColumnCount = unmapped.length;
    result.unmappedRuleFields = unmappedRules.slice(0, 30);
    result.unmappedRuleFieldCount = unmappedRules.length;
    result.evidence += ' CSV column mappings and type conversions were supplied by the caller and are not target-verified.';
    while (JSON.stringify(result).length > 10_000 && result.issues.length) {
        result.issues.pop();
        result.omittedIssues++;
    }
    if (JSON.stringify(result).length > 10_000) {
        throw new FunctionalInputError('CSV validation summary exceeds the output limit; simplify column names.');
    }
    return JSON.stringify(result);
}

function convert(value: string, type: MigrationField['type']): unknown {
    if (!value || type === 'string') return value;
    if (type === 'boolean' && /^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
    if ((type === 'number' || type === 'integer') && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
        && (value.match(/\d/g)?.length ?? 0) <= 15) {
        const number = Number(value);
        if (Number.isFinite(number) && (type !== 'integer' || Number.isSafeInteger(number))) return number;
    }
    return value;
}

/** Strict RFC 4180-style fields with CR, LF or CRLF record endings. */
function parseCsv(text: string, delimiter: string): string[][] {
    if (!text) throw new FunctionalInputError('CSV text is empty.');
    const records: string[][] = [];
    let record: string[] = [];
    let field = '';
    let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
    let endedRecord = false;
    const pushField = () => {
        if (field.length > 2000) throw new FunctionalInputError('CSV fields cannot exceed 2000 characters.');
        record.push(field);
        if (record.length > 100) throw new FunctionalInputError('CSV records cannot exceed 100 columns.');
        field = '';
        state = 'start';
    };
    const pushRecord = () => {
        pushField();
        records.push(record);
        if (records.length > 501) throw new FunctionalInputError('CSV cannot contain more than 500 data records.');
        record = [];
        endedRecord = true;
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (state === 'quoted') {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else state = 'closed';
            } else field += ch;
            endedRecord = false;
            continue;
        }
        if (ch === delimiter) {
            pushField();
            endedRecord = false;
        } else if (ch === '\r' || ch === '\n') {
            pushRecord();
            if (ch === '\r' && text[i + 1] === '\n') i++;
        } else if (ch === '"' && state === 'start') {
            state = 'quoted';
            endedRecord = false;
        } else if (state === 'closed' || ch === '"') {
            throw new FunctionalInputError('CSV contains malformed quoted fields.');
        } else {
            field += ch;
            state = 'plain';
            endedRecord = false;
        }
    }
    if (state === 'quoted') throw new FunctionalInputError('CSV contains an unterminated quoted field.');
    if (!endedRecord) pushRecord();
    return records;
}

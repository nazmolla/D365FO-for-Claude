import { FunctionalInputError } from './errors';

type Scalar = string | number | boolean;
type FieldType = 'string' | 'number' | 'integer' | 'boolean';

export interface MigrationField {
    name: string;
    type: FieldType;
    required: boolean;
    maxLength?: number;
    allowedValues?: Scalar[];
}

export interface MigrationInput {
    entity: string;
    ruleSource: string;
    fields: MigrationField[];
    keyFields: string[];
    rows: Record<string, unknown>[];
}

interface Issue {
    row: number;
    field: string;
    code: 'required' | 'type' | 'maxLength' | 'allowedValues' | 'duplicateKey';
    message: string;
}

const Name = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const Reserved = new Set(['__proto__', 'prototype', 'constructor']);
const Types = new Set<FieldType>(['string', 'number', 'integer', 'boolean']);

/** Validate supplied rows against supplied rules only. No target access, mutation or implicit type conversion. */
export function validateMigration(input: MigrationInput): string {
    if (!input || typeof input !== 'object' || typeof input.entity !== 'string' || !input.entity.trim()
        || input.entity.length > 100 || typeof input.ruleSource !== 'string' || !input.ruleSource.trim()
        || input.ruleSource.length > 100 || !Array.isArray(input.fields) || input.fields.length < 1
        || input.fields.length > 40 || !Array.isArray(input.keyFields) || input.keyFields.length > 5
        || !Array.isArray(input.rows) || input.rows.length > 500) {
        throw new FunctionalInputError('Provide an entity, rule source, 1-40 field rules, up to 5 key fields and at most 500 rows.');
    }
    const rules = new Map<string, MigrationField>();
    for (const field of input.fields) {
        if (!field || typeof field !== 'object' || typeof field.name !== 'string'
            || !Name.test(field.name) || Reserved.has(field.name) || rules.has(field.name)
            || !Types.has(field.type) || typeof field.required !== 'boolean'
            || (field.maxLength !== undefined && (field.type !== 'string' || !Number.isInteger(field.maxLength)
                || field.maxLength < 1 || field.maxLength > 2000))
            || (field.allowedValues !== undefined && (!Array.isArray(field.allowedValues) || field.allowedValues.length > 100
                || field.allowedValues.some(value => !matchesType(value, field.type)
                    || (typeof value === 'string' && value.length > 2000))))) {
            throw new FunctionalInputError('Field rules must have unique simple names, valid types and valid limits or allowed values.');
        }
        rules.set(field.name, field);
    }
    if (new Set(input.keyFields).size !== input.keyFields.length
        || input.keyFields.some(key => typeof key !== 'string' || !rules.has(key))) {
        throw new FunctionalInputError('Key fields must be distinct names from the supplied field rules.');
    }
    const issues: Issue[] = [];
    const invalidRows = new Set<number>();
    const unknown = new Set<string>();
    const keys = new Map<string, number>();
    const duplicated = new Set<number>();
    let issueCount = 0;
    const add = (issue: Issue) => {
        issueCount++;
        invalidRows.add(issue.row);
        if (issues.length < 100) issues.push(issue);
    };
    for (let index = 0; index < input.rows.length; index++) {
        const row = input.rows[index];
        const rowNumber = index + 1;
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new FunctionalInputError(`Row ${rowNumber} must be an object.`);
        const rowFields = Object.keys(row);
        if (rowFields.length > 100) throw new FunctionalInputError(`Row ${rowNumber} has more than 100 fields.`);
        for (const field of rowFields) {
            if (!Name.test(field) || Reserved.has(field)) throw new FunctionalInputError(`Row ${rowNumber} contains an invalid field name.`);
            if (!rules.has(field)) unknown.add(field);
        }
        let validKey = true;
        for (const field of input.fields) {
            const value = Object.prototype.hasOwnProperty.call(row, field.name) ? row[field.name] : undefined;
            const isKey = input.keyFields.includes(field.name);
            const empty = value === undefined || value === null || value === '';
            if (empty) {
                if (field.required || isKey) {
                    add({ row: rowNumber, field: field.name, code: 'required', message: 'A value is required.' });
                    if (isKey) validKey = false;
                }
                continue;
            }
            if (typeof value === 'string' && value.length > 2000) {
                throw new FunctionalInputError(`Row ${rowNumber}, field ${field.name} exceeds the 2000-character input limit.`);
            }
            if (!matchesType(value, field.type)) {
                add({ row: rowNumber, field: field.name, code: 'type', message: `Expected ${field.type}; no conversion was attempted.` });
                if (isKey) validKey = false;
                continue;
            }
            if (typeof value === 'string' && field.maxLength !== undefined && value.length > field.maxLength) {
                add({ row: rowNumber, field: field.name, code: 'maxLength', message: `Exceeds ${field.maxLength} characters.` });
                if (isKey) validKey = false;
            }
            if (field.allowedValues && !field.allowedValues.includes(value as Scalar)) {
                add({ row: rowNumber, field: field.name, code: 'allowedValues', message: 'Not in the supplied allowed values.' });
                if (isKey) validKey = false;
            }
        }
        if (validKey && input.keyFields.length) {
            const key = JSON.stringify(input.keyFields.map(field => row[field]));
            const first = keys.get(key);
            if (first !== undefined) {
                if (!duplicated.has(first)) {
                    add({ row: first, field: input.keyFields.join(', '), code: 'duplicateKey', message: `Duplicate of row ${rowNumber}.` });
                    duplicated.add(first);
                }
                add({ row: rowNumber, field: input.keyFields.join(', '), code: 'duplicateKey', message: `Duplicate of row ${first}.` });
            } else {
                keys.set(key, rowNumber);
            }
        }
    }
    const header = {
        entity: input.entity.trim(), ruleSource: input.ruleSource.trim(),
        evidence: 'Only supplied rules were checked; target requirements, relationships and business logic were not verified.',
        rows: input.rows.length, rowsPassingRules: input.rows.length - invalidRows.size,
        issueCount, unvalidatedFields: [...unknown].sort().slice(0, 30),
        unvalidatedFieldCount: unknown.size,
    };
    const shown: Issue[] = [];
    for (const issue of issues) {
        const proposed = [...shown, issue];
        if (JSON.stringify({ ...header, issues: proposed, omittedIssues: issueCount - proposed.length }).length > 10_000) break;
        shown.push(issue);
    }
    return JSON.stringify({ ...header, issues: shown, omittedIssues: issueCount - shown.length });
}

function matchesType(value: unknown, type: FieldType): value is Scalar {
    if (type === 'string') return typeof value === 'string' && value.length <= 2000;
    if (type === 'boolean') return typeof value === 'boolean';
    return typeof value === 'number' && Number.isFinite(value) && (type !== 'integer' || Number.isInteger(value));
}

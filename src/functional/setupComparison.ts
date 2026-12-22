import { FunctionalInputError } from './errors';

type Value = string | number | boolean | null;
type Row = Record<string, Value>;

export interface SetupSnapshot {
    source: string;
    rows: Row[];
}

export interface SetupComparison {
    entity: string;
    keyFields: string[];
    compareFields: string[];
    baseline: SetupSnapshot;
    candidate: SetupSnapshot;
}

type Difference =
    | { kind: 'added' | 'removed'; key: Row; values: Row }
    | { kind: 'changed'; key: Row; fields: { field: string; before: Value; after: Value }[] };

const Field = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const Reserved = new Set(['__proto__', 'prototype', 'constructor']);
const MaxOutput = 10_000;

/** Compare supplied snapshots only; this does not connect to, validate or modify an environment. */
export function compareSetup(input: SetupComparison): string {
    if (!input || typeof input !== 'object' || typeof input.entity !== 'string'
        || !input.entity.trim() || input.entity.length > 100) {
        throw new FunctionalInputError('Provide an entity name of at most 100 characters.');
    }
    const keys = fields(input.keyFields, 'keyFields', 0, 5);
    const compared = fields(input.compareFields, 'compareFields', 1, 20);
    if (keys.some(key => compared.includes(key))) {
        throw new FunctionalInputError('Key fields and compared fields must be distinct.');
    }
    const allFields = [...keys, ...compared];
    const baseline = snapshot(input.baseline, 'baseline', keys, allFields);
    const candidate = snapshot(input.candidate, 'candidate', keys, allFields);
    const differences: Difference[] = [];
    let unchanged = 0;
    for (const [id, before] of baseline) {
        const after = candidate.get(id);
        const key = select(before, keys);
        if (!after) {
            differences.push({ kind: 'removed', key, values: select(before, compared) });
            continue;
        }
        const changed = compared.filter(field => before[field] !== after[field])
            .map(field => ({ field, before: before[field], after: after[field] }));
        if (changed.length) differences.push({ kind: 'changed', key, fields: changed });
        else unchanged++;
    }
    for (const [id, after] of candidate) {
        if (!baseline.has(id)) differences.push({ kind: 'added', key: select(after, keys), values: select(after, compared) });
    }
    const summary = {
        added: differences.filter(d => d.kind === 'added').length,
        removed: differences.filter(d => d.kind === 'removed').length,
        changed: differences.filter(d => d.kind === 'changed').length,
        unchanged,
    };
    const header = {
        entity: input.entity.trim(), baseline: input.baseline.source.trim(), candidate: input.candidate.source.trim(),
        keyFields: keys, compareFields: compared, summary,
        evidence: 'Compares supplied snapshots only; source identity, completeness and current state are not verified.',
    };
    const shown: Difference[] = [];
    for (const difference of differences) {
        const proposed = [...shown, difference];
        if (JSON.stringify({ ...header, differences: proposed, omitted: differences.length - proposed.length }).length > MaxOutput) break;
        shown.push(difference);
    }
    return JSON.stringify({ ...header, differences: shown, omitted: differences.length - shown.length });
}

function fields(value: string[], label: string, min: number, max: number): string[] {
    if (!Array.isArray(value) || value.length < min || value.length > max
        || value.some(field => typeof field !== 'string' || !Field.test(field) || Reserved.has(field))
        || new Set(value).size !== value.length) {
        throw new FunctionalInputError(`${label} must contain ${min}-${max} distinct simple field names.`);
    }
    return value;
}

function snapshot(value: SetupSnapshot, label: string, keys: string[], allFields: string[]): Map<string, Row> {
    if (!value || typeof value !== 'object' || typeof value.source !== 'string'
        || !value.source.trim() || value.source.length > 100 || !Array.isArray(value.rows) || value.rows.length > 100) {
        throw new FunctionalInputError(`${label} requires a source label and at most 100 rows.`);
    }
    if (!keys.length && value.rows.length > 1) {
        throw new FunctionalInputError(`${label} needs key fields when it has more than one row.`);
    }
    const indexed = new Map<string, Row>();
    for (const row of value.rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new FunctionalInputError(`${label} contains an invalid row.`);
        for (const field of allFields) {
            if (!Object.prototype.hasOwnProperty.call(row, field) || !isValue(row[field])) {
                throw new FunctionalInputError(`${label} rows must supply a scalar value for ${field} (strings at most 200 characters).`);
            }
        }
        if (keys.some(key => row[key] === null)) throw new FunctionalInputError(`${label} keys cannot be null.`);
        const id = JSON.stringify(keys.map(key => row[key]));
        if (indexed.has(id)) throw new FunctionalInputError(`${label} has duplicate keys; choose a unique key.`);
        indexed.set(id, row);
    }
    return indexed;
}

function isValue(value: unknown): value is Value {
    return value === null || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value))
        || (typeof value === 'string' && value.length <= 200);
}

function select(row: Row, fields: string[]): Row {
    const result: Row = Object.create(null);
    for (const field of fields) result[field] = row[field];
    return result;
}

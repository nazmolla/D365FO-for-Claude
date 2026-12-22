import { CloudError } from '../cloud/errors';

const Identifier = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const NumberLiteral = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const Operators: Record<string, string> = { eq: '=', ne: '<>', gt: '>', ge: '>=', lt: '<', le: '<=' };

export interface ErpFilter {
    field: string;
    operator: keyof typeof Operators;
    value: string;
    valueType: 'string' | 'number';
}

export interface ErpRecordQuery {
    entitySetName: string;
    companyId: string;
    fields: string[];
    filters: ErpFilter[];
    top?: number;
}

export interface BuiltErpQuery {
    companyId: string;
    sqlExpression: string;
}

/**
 * Construct one simple, bounded SELECT. Callers never supply SQL, table aliases, joins, company
 * predicates, functions, comments or statement separators.
 */
export function buildErpReadQuery(input: ErpRecordQuery): BuiltErpQuery {
    if (!input || typeof input.entitySetName !== 'string' || typeof input.companyId !== 'string'
        || !Array.isArray(input.fields) || !Array.isArray(input.filters)) {
        throw new CloudError('INVALID INPUT', 'Fields and filters must be arrays.');
    }
    if (input.fields.some(field => typeof field !== 'string')) {
        throw new CloudError('INVALID INPUT', 'Every selected field must be a string.');
    }
    const entitySetName = input.entitySetName.trim();
    const companyId = input.companyId.trim();
    const fields = [...new Set(input.fields.map(field => field.trim()))];
    const filters = input.filters;
    const top = input.top ?? 25;

    if (!Identifier.test(entitySetName)) {
        throw new CloudError('INVALID INPUT', 'Entity set must be a simple name returned by the ERP entity search.');
    }
    if (!/^[A-Za-z0-9]{1,4}$/.test(companyId)) {
        throw new CloudError('INVALID INPUT', 'Choose one legal entity ID of 1-4 letters or digits; cross-company reads are not supported.');
    }
    if (fields.length < 1 || fields.length > 10 || fields.some(field => !Identifier.test(field)
        || field.toLowerCase() === 'dataareaid')) {
        throw new CloudError('INVALID INPUT', 'Select 1-10 simple field names from entity metadata; dataAreaId and cross-company fields are not supported.');
    }
    if (!Array.isArray(filters) || filters.length < 1 || filters.length > 8) {
        throw new CloudError('INVALID INPUT', 'Supply 1-8 simple filters to keep the investigation narrow.');
    }
    if (!Number.isInteger(top) || top < 1 || top > 100) {
        throw new CloudError('INVALID INPUT', 'top must be an integer from 1 to 100.');
    }

    let hasEquality = false;
    const predicates = filters.map(filter => {
        if (!filter || typeof filter !== 'object' || typeof filter.field !== 'string') {
            throw new CloudError('INVALID INPUT', 'Each filter must be an object.');
        }
        const field = filter.field.trim();
        if (!Identifier.test(field) || field.toLowerCase() === 'dataareaid'
            || typeof filter.operator !== 'string' || !Object.prototype.hasOwnProperty.call(Operators, filter.operator)) {
            throw new CloudError('INVALID INPUT', 'Each filter needs a simple field name and one of eq, ne, gt, ge, lt or le.');
        }
        if (filter.operator === 'eq') {
            hasEquality = true;
        }
        if (typeof filter.value !== 'string' || filter.value.length > 200) {
            throw new CloudError('INVALID INPUT', 'Filter values must be strings of at most 200 characters.');
        }
        let literal: string;
        if (filter.valueType === 'string') {
            literal = `'${filter.value.replace(/'/g, "''")}'`;
        } else if (filter.valueType === 'number' && NumberLiteral.test(filter.value)) {
            literal = filter.value;
        } else {
            throw new CloudError('INVALID INPUT', 'Filter values must be a string or a plain decimal number.');
        }
        return `e.[${field}] ${Operators[filter.operator]} ${literal}`;
    });
    if (!hasEquality) {
        throw new CloudError('INVALID INPUT', 'Include at least one exact-match (eq) filter; broad scans are not supported.');
    }

    const projection = fields.map(field => `e.[${field}] AS [${field}]`).join(', ');
    return {
        companyId,
        sqlExpression: `SELECT TOP ${top} ${projection} FROM ${entitySetName} e WHERE ${predicates.join(' AND ')}`,
    };
}

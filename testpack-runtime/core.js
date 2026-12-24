// F&O Studio test pack: logic without browser or Excel (templates, comparisons, run order). Covered by unit tests.
'use strict';

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** A short unique text for test data, e.g. "K3X9Q2". */
function uniqueId() {
    return (Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4)).toUpperCase();
}

function builtins(settings) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    return {
        today: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
        now: now.toISOString(),
        unique: uniqueId(),
        company: settings && settings.Company ? String(settings.Company) : '',
    };
}

/** The names a value refers to: {{Name}}, {{Run.Output}} or a built-in. */
function references(text) {
    return [...String(text ?? '').matchAll(TEMPLATE)].map(m => m[1]);
}

/**
 * Replaces {{Name}} (parameter, output of this run or built-in) and {{RunId.Output}} (output of another run).
 * A reference without a value is an error: a chained test must not silently run with an empty key.
 */
function resolve(text, scope) {
    return String(text ?? '').replace(TEMPLATE, (_, ref) => {
        let value;
        if (ref.includes('.')) {
            const [run, output] = ref.split('.');
            const outputs = scope.runs && Object.keys(scope.runs).find(r => r.toLowerCase() === run.toLowerCase());
            value = outputs ? scope.runs[outputs][output] : undefined;
            if (value === undefined || value === '') throw new Error(`{{${ref}}} has no value: run ${run} did not produce ${output} (run it first, or check that it passed).`);
        } else if (scope.out && Object.prototype.hasOwnProperty.call(scope.out, ref)) {
            value = scope.out[ref];
        } else if (scope.params && Object.prototype.hasOwnProperty.call(scope.params, ref)) {
            value = resolve(scope.params[ref], { ...scope, params: {} });
        } else if (scope.builtins && Object.prototype.hasOwnProperty.call(scope.builtins, ref)) {
            value = scope.builtins[ref];
        } else {
            throw new Error(`{{${ref}}} is not a parameter, output or built-in.`);
        }
        return value === undefined || value === null ? '' : String(value);
    });
}

function number(value) {
    const text = String(value ?? '').replace(/[\s\u00a0]/g, '').replace(/,(?=\d{3}(\D|$))/g, '');
    return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
}

/** Compares an actual value with the expected one; numbers numerically, text trimmed and case-insensitively. */
function compare(actual, operator, expected) {
    const a = String(actual ?? '').trim(), e = String(expected ?? '').trim();
    const an = number(a), en = number(e);
    const numeric = an !== undefined && en !== undefined;
    const same = numeric ? an === en : a.toLowerCase() === e.toLowerCase();
    let ok;
    switch (operator) {
        case '=': ok = same; break;
        case '!=': ok = !same; break;
        case 'contains': ok = a.toLowerCase().includes(e.toLowerCase()); break;
        case 'notContains': ok = !a.toLowerCase().includes(e.toLowerCase()); break;
        case '>': ok = numeric ? an > en : a > e; break;
        case '>=': ok = numeric ? an >= en : a >= e; break;
        case '<': ok = numeric ? an < en : a < e; break;
        case '<=': ok = numeric ? an <= en : a <= e; break;
        case 'empty': ok = a === ''; break;
        case 'notEmpty': ok = a !== ''; break;
        default: throw new Error(`Unknown operator ${operator}`);
    }
    return { ok, message: `expected ${operator}${['empty', 'notEmpty'].includes(operator) ? '' : ` "${e}"`}, found "${a}"` };
}

/** Runs a value depends on: DependsOn plus every {{Run.Output}} in its values. */
function dependencies(run) {
    const deps = new Set((run.dependsOn || []).map(d => d.toLowerCase()));
    for (const value of Object.values(run.values || {})) {
        for (const ref of references(value)) if (ref.includes('.')) deps.add(ref.split('.')[0].toLowerCase());
    }
    return deps;
}

/**
 * The runs to execute in order (Chain, then Order, dependencies first). With a selection, the selected runs plus the
 * dependencies whose outputs are not available from an earlier run (previous) are included.
 */
function plan(runs, selection, previous) {
    const byId = new Map(runs.map(r => [r.id.toLowerCase(), r]));
    const sorted = [...runs].sort((a, b) => String(a.chain || '').localeCompare(String(b.chain || '')) || (a.order ?? 0) - (b.order ?? 0));
    let wanted;
    if (selection && selection.length) {
        wanted = new Set();
        const add = id => {
            const run = byId.get(id.toLowerCase());
            if (!run) throw new Error(`Unknown run ${id}. Runs: ${runs.map(r => r.id).join(', ')}`);
            if (wanted.has(run.id.toLowerCase())) return;
            wanted.add(run.id.toLowerCase());
            for (const dep of dependencies(run)) {
                const known = previous && Object.keys(previous).some(r => r.toLowerCase() === dep);
                if (!known) add(dep);
            }
        };
        for (const id of selection) {
            const chainRuns = runs.filter(r => String(r.chain || '').toLowerCase() === id.toLowerCase());
            if (chainRuns.length) chainRuns.forEach(r => add(r.id)); else add(id);
        }
    } else {
        wanted = new Set(runs.filter(r => r.enabled).map(r => r.id.toLowerCase()));
    }
    const ordered = [], placed = new Set(), visiting = new Set();
    const place = run => {
        const id = run.id.toLowerCase();
        if (placed.has(id) || !wanted.has(id)) return;
        if (visiting.has(id)) throw new Error(`Runs depend on each other in a cycle (${run.id}).`);
        visiting.add(id);
        for (const dep of dependencies(run)) { const d = byId.get(dep); if (d) place(d); }
        visiting.delete(id); placed.add(id); ordered.push(run);
    };
    sorted.forEach(place);
    return ordered;
}

/** Text of a cell value read from Excel (numbers as typed, dates as yyyy-mm-dd, formulas by result). */
function cellText(value) {
    if (value === null || value === undefined) return '';
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    if (typeof value === 'object') {
        if ('result' in value) return cellText(value.result);
        if ('text' in value) return cellText(value.text);
        if (Array.isArray(value.richText)) return value.richText.map(r => r.text).join('');
        if ('hyperlink' in value) return String(value.hyperlink);
    }
    return String(value).trim();
}

module.exports = { builtins, references, resolve, compare, dependencies, plan, cellText, number };

import { CloudError } from '../cloud/errors';
import { Tool } from '../cloud/mcp';
import { FunctionalInputError } from './errors';
import { compareSetup, SetupSnapshot } from './setupComparison';
import { MigrationField, validateMigration } from './migrationValidation';
import { CsvMigrationInput, validateMigrationCsv } from './migrationCsv';
import { playwrightDraft, PlaywrightDraft } from './playwrightDraft';
import { inspectTaskRecording } from './taskRecording';
import { inspectRSATParameterFile } from './rsatParameters';

const fieldName = { type: 'string', maxLength: 100 };
const scalar = { type: ['string', 'number', 'boolean', 'null'] };
const row = { type: 'object', additionalProperties: scalar };
const migrationFields = {
    type: 'array', maxItems: 40,
    items: {
        type: 'object',
        properties: {
            name: fieldName,
            type: { type: 'string', enum: ['string', 'number', 'integer', 'boolean'] },
            required: { type: 'boolean' },
            maxLength: { type: 'integer', minimum: 1, maximum: 2000 },
            allowedValues: { type: 'array', maxItems: 100, items: { type: ['string', 'number', 'boolean'] } },
        },
        required: ['name', 'type', 'required'], additionalProperties: false,
    },
};
const snapshot = {
    type: 'object',
    properties: {
        source: { type: 'string', maxLength: 100, description: 'Label identifying the snapshot source, including environment and company.' },
        rows: { type: 'array', maxItems: 100, items: row },
    },
    required: ['source', 'rows'],
    additionalProperties: false,
};

function inputError(error: unknown): never {
    if (error instanceof FunctionalInputError) throw new CloudError('INVALID INPUT', error.message);
    throw error;
}

/** Offline tools only: inputs are provided by the caller, with no environment access or file writes. */
export function functionalTools(): Tool[] {
    return [
        {
            name: 'xpp_compare_setup',
            title: 'Compare setup snapshots',
            description: 'Compares caller-supplied setup records from two environments or companies, without connecting to F&O or changing anything. '
                + 'Provide the same entity, explicit unique key fields, selected comparison fields and a source label for each snapshot. '
                + 'Use empty keyFields for singleton parameters. Every selected field must be present in every row; '
                + 'at most 100 rows per snapshot and 200 characters per string. '
                + 'The result includes supplied values and cannot verify source identity, completeness or current setup.',
            inputSchema: {
                type: 'object',
                properties: {
                    entity: { type: 'string', maxLength: 100 },
                    keyFields: { type: 'array', maxItems: 5, items: fieldName },
                    compareFields: { type: 'array', maxItems: 20, items: fieldName },
                    baseline: snapshot,
                    candidate: snapshot,
                },
                required: ['entity', 'keyFields', 'compareFields', 'baseline', 'candidate'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try {
                    return compareSetup({
                        entity: args.entity as string, keyFields: args.keyFields as string[], compareFields: args.compareFields as string[],
                        baseline: args.baseline as SetupSnapshot, candidate: args.candidate as SetupSnapshot,
                    });
                } catch (error) {
                    return inputError(error);
                }
            },
        },
        {
            name: 'xpp_validate_migration_data',
            title: 'Validate migration data offline',
            description: 'Checks caller-supplied records against caller-supplied data migration field rules and optional composite keys, '
                + 'without connecting to F&O, writing files or importing data. Reports row numbers, issue codes and fields, never row values. '
                + 'Rules must be independently verified against the target; this is not a DMF import or complete business validation. '
                + 'Missing, null and empty-string values are treated as missing. Reports unvalidated fields. '
                + 'Limit 500 rows and 2000 characters per string; types are not automatically converted.',
            inputSchema: {
                type: 'object',
                properties: {
                    entity: { type: 'string', maxLength: 100 },
                    ruleSource: { type: 'string', maxLength: 100, description: 'Source of the supplied mapping or rules.' },
                    fields: migrationFields,
                    keyFields: { type: 'array', maxItems: 5, items: fieldName },
                    rows: { type: 'array', maxItems: 500, items: row },
                },
                required: ['entity', 'ruleSource', 'fields', 'keyFields', 'rows'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try {
                    return validateMigration({
                        entity: args.entity as string, ruleSource: args.ruleSource as string, fields: args.fields as MigrationField[],
                        keyFields: args.keyFields as string[], rows: args.rows as Record<string, unknown>[],
                    });
                } catch (error) {
                    return inputError(error);
                }
            },
        },
        {
            name: 'xpp_validate_migration_csv',
            title: 'Validate a migration CSV',
            description: 'Parses caller-supplied CSV text and checks rows against caller-supplied field rules and explicit column mappings. '
                + 'Reports errors and unmapped columns without returning row values. Does not read files, connect to F&O or import data. '
                + 'Only simple invariant numbers and true/false booleans are converted; ambiguous values remain invalid. '
                + 'Rules are not verified against the target. Limit 500 data records and 500,000 characters.',
            inputSchema: {
                type: 'object',
                properties: {
                    entity: { type: 'string', maxLength: 100 },
                    ruleSource: { type: 'string', maxLength: 100 },
                    fields: migrationFields,
                    keyFields: { type: 'array', maxItems: 5, items: fieldName },
                    csv: { type: 'string', maxLength: 500000 },
                    delimiter: { type: 'string', enum: [',', ';', '\t'] },
                    columnMap: {
                        type: 'array', maxItems: 40,
                        items: {
                            type: 'object',
                            properties: { source: { type: 'string', maxLength: 100 }, field: fieldName },
                            required: ['source', 'field'], additionalProperties: false,
                        },
                    },
                },
                required: ['entity', 'ruleSource', 'fields', 'keyFields', 'csv', 'delimiter', 'columnMap'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try {
                    return validateMigrationCsv({
                        entity: args.entity as string, ruleSource: args.ruleSource as string, fields: args.fields as MigrationField[],
                        keyFields: args.keyFields as string[], csv: args.csv as string, delimiter: args.delimiter as CsvMigrationInput['delimiter'],
                        columnMap: args.columnMap as CsvMigrationInput['columnMap'],
                    });
                } catch (error) {
                    return inputError(error);
                }
            },
        },
        {
            name: 'xpp_inspect_rsat_parameters',
            title: 'Inspect RSAT parameter workbook sections',
            description: 'Inspects a user-approved explicit local .xlsx path for documented RSAT workbook sections without returning cell values. '
                + 'Recognizes General, TestCaseSteps, MessageValidation and CustomParameters; reports unknown sheet counts. '
                + 'No formulas, macros, credentials or test assemblies are executed. Not a complete parameter validator or RSAT runner. '
                + 'Rejects macros, embedded objects, external data links and oversized archives; at most 16 MiB.',
            inputSchema: {
                type: 'object', properties: { file: { type: 'string', maxLength: 1000 } },
                required: ['file'], additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try { return await inspectRSATParameterFile(String(args.file)); } catch (error) { return inputError(error); }
            },
        },
        {
            name: 'xpp_inspect_task_recording',
            title: 'Inspect a Task Recorder XML',
            description: 'Interprets caller-supplied F&O Task Recorder XML offline as menu, click and input hints using supplied sibling Sequence ordering when complete. '
                + 'Reports partial/absent ordering, resolved form-context names, unsupported actions and omitted output counts. '
                + 'Recorded values and descriptions are omitted; unsupported actions are identified, not silently discarded. '
                + 'Chronology and identifiers are not verified; independently review the UI and add assertions before drafting a skipped test. '
                + 'It does not read files, open a browser, authenticate or run tests. Limit 1,000,000 characters and 100 actions.',
            inputSchema: {
                type: 'object',
                properties: { xml: { type: 'string', maxLength: 1000000 } },
                required: ['xml'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try {
                    return inspectTaskRecording(args.xml as string);
                } catch (error) {
                    return inputError(error);
                }
            },
        },
        {
            name: 'xpp_draft_playwright_test',
            title: 'Draft a functional Playwright test',
            description: 'Generates a skipped Playwright Test draft from up to 20 explicit, observed click, fill and assertion steps. '
                + 'At least one assertion is required; input and expected values come from named FNO_TEST_* environment variables, not the draft. '
                + 'It does not parse Task Recorder, write files, open a browser, authenticate, execute a test or prove that a target is non-production. '
                + 'Review locators, assertions, network access, side effects and cleanup; obtain specific non-production approval before unskipping or running.',
            inputSchema: {
                type: 'object',
                properties: {
                    title: { type: 'string', maxLength: 120 },
                    steps: {
                        type: 'array', maxItems: 20,
                        items: {
                            type: 'object',
                            properties: {
                                action: { type: 'string', enum: ['click', 'fill', 'assertVisible', 'assertText'] },
                                target: {
                                    type: 'object',
                                    properties: {
                                        by: { type: 'string', enum: ['role', 'label', 'text'] },
                                        role: { type: 'string', enum: ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio',
                                            'heading', 'gridcell', 'row', 'dialog', 'tab', 'option', 'status'] },
                                        name: { type: 'string', maxLength: 150 },
                                    },
                                    required: ['by', 'name'], additionalProperties: false,
                                },
                                valueEnv: { type: 'string', description: 'FNO_TEST_* variable holding a fill value or expected text.' },
                            },
                            required: ['action', 'target'], additionalProperties: false,
                        },
                    },
                },
                required: ['title', 'steps'], additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async args => {
                try {
                    return playwrightDraft({ title: args.title as string, steps: args.steps as PlaywrightDraft['steps'] });
                } catch (error) {
                    return inputError(error);
                }
            },
        },
    ];
}

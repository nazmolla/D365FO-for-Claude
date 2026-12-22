import { createHash } from 'crypto';
import { MaxOutputChars, NamePattern, optionalString, StudioTool, stringArray } from './common';

const Safety = 'Metadata-derived draft, not a deployed or validated Power BI model. No data was queried. '
    + 'F&O role assignments, XDS and legal-entity security are not reproduced; this is not equivalent RLS. '
    + 'Review relationships, omitted columns, source configuration and security before use.';
const FilePattern = /^(?!.*[\\:\x00-\x1f\x7f])[^/]+(?:\/[^/]+)*$/;

function validFile(name: string): boolean {
    return name.length <= 512 && FilePattern.test(name) && name.split('/').every(p => p !== '.' && p !== '..');
}

function integer(value: unknown, fallback: number, name: string, min: number, max: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer from ${min} to ${max}.`);
    }
    return value;
}

/** Cap the serialized MCP answer too, not just its unescaped text payload. */
function fits(text: string): boolean {
    return Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text }], isError: false }), 'utf8') <= MaxOutputChars;
}

export const semanticModelTools: StudioTool[] = [{
    name: 'xpp_semantic_model_files',
    description: 'Power BI semantic-model handoff (read-only, no allowChanges needed): generates a draft from local F&O metadata '
        + 'using generate_semantic_model, without writing files or contacting Power BI, Fabric or a live environment. '
        + 'view=list pages every exact generated filename and its UTF-16 length; view=file returns that exact file as resumable text; '
        + 'view=metadata returns resumable JSON of ALL other bridge fields (summary, relationships, skipped relationships and warnings). '
        + 'Read metadata completely as well as files: it contains omitted-column and relationship caveats. '
        + 'Repeat identical generation parameters and revision for subsequent pages; offset is a file index for list, otherwise UTF-16 code units. '
        + 'Use nextOffset exactly, until null; concatenate text without separators. Regenerates on each call; a changed revision fails closed. '
        + 'No arbitrary paths/actions, local writes or Power BI writes. A draft is not RLS equivalence or proof of deployability.',
    inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
            tables: { type: 'array', items: { type: 'string' }, maxItems: 30 },
            entities: { type: 'array', items: { type: 'string' }, maxItems: 30 },
            measurements: { type: 'array', items: { type: 'string' }, maxItems: 30 },
            modelName: { type: 'string', maxLength: 128 },
            language: { type: 'string', default: 'en-US' },
            mode: { type: 'string', enum: ['import', 'directLake'], default: 'directLake' },
            includeEnumTables: { type: 'boolean', default: true },
            view: { type: 'string', enum: ['list', 'file', 'metadata'], default: 'list' },
            fileName: { type: 'string', description: 'Exact relative name returned by list; only for view=file.', maxLength: 512 },
            offset: { type: 'integer', minimum: 0, default: 0 },
            maxCount: { type: 'integer', minimum: 1, maximum: 16000,
                description: 'List entries (max 100, default 25), or UTF-16 code units (max 16000, default 12000). Serialized budget may return fewer.' },
            revision: { type: 'string', description: 'Returned revision; required for offset > 0. Recommended for every file/metadata call.' },
        },
    },
    async handler(args, ctx) {
        // Validate at runtime too: MCP clients need not enforce the schema.
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an argument object.');
        const allowed = new Set(['tables', 'entities', 'measurements', 'modelName', 'language', 'mode', 'includeEnumTables',
            'view', 'fileName', 'offset', 'maxCount', 'revision']);
        if (Object.keys(args).some(k => !allowed.has(k))) throw new Error('Unknown semantic-model parameter.');
        const body: Record<string, unknown> = {};
        let sources = 0;
        for (const key of ['tables', 'entities', 'measurements']) {
            if (args[key] !== undefined && (!Array.isArray(args[key]) || args[key].length > 30
                || args[key].some((v: unknown) => typeof v !== 'string' || !v.trim() || v.length > 128))) {
                throw new Error(`${key} must contain at most 30 nonempty metadata names (128 characters each).`);
            }
            const names = stringArray(args, key, NamePattern) ?? [];
            sources += names.length;
            body[key] = names;
        }
        if (!sources || sources > 30) throw new Error('Provide 1 to 30 total tables, entities or measurements.');
        for (const [key, pattern] of [['modelName', NamePattern], ['language', /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/]] as const) {
            if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].length > 128)) {
                throw new Error(`${key} must be a nonempty string of at most 128 characters.`);
            }
            const value = optionalString(args, key, pattern);
            if (value) body[key] = value;
        }
        body.language ??= 'en-US';
        body.modelName ??= 'FnOSemanticModel';
        const mode = args.mode === undefined ? 'directLake' : args.mode;
        if (!['import', 'directLake'].includes(mode)) throw new Error('mode must be import or directLake.');
        body.mode = mode;
        if (args.includeEnumTables !== undefined && typeof args.includeEnumTables !== 'boolean') {
            throw new Error('includeEnumTables must be a boolean.');
        }
        body.includeEnumTables = args.includeEnumTables ?? true;
        const view = args.view === undefined ? 'list' : args.view;
        if (!['list', 'file', 'metadata'].includes(view)) throw new Error('view must be list, file or metadata.');
        if (view === 'file') {
            if (typeof args.fileName !== 'string' || !validFile(args.fileName)) throw new Error('fileName is not a valid generated relative filename.');
        } else if (args.fileName !== undefined) throw new Error('fileName is only valid for view=file.');
        const offset = integer(args.offset, 0, 'offset', 0, Number.MAX_SAFE_INTEGER);
        const maxCount = integer(args.maxCount, view === 'list' ? 25 : 12000, 'maxCount', 1, view === 'list' ? 100 : 16000);
        if (args.revision !== undefined && (typeof args.revision !== 'string' || !/^[a-f0-9]{64}$/.test(args.revision))) {
            throw new Error('revision must be the returned revision token.');
        }
        if (offset > 0 && !args.revision) throw new Error('revision is required for continuation (offset > 0).');

        const result = await ctx.bridge('generate_semantic_model', body);
        if (!result || typeof result !== 'object' || Array.isArray(result) || result.success !== true) {
            // Bound untrusted failure text, including JSON escaping.
            const message = typeof result?.message === 'string' ? result.message.slice(0, 1000) : 'failed or malformed result';
            throw new Error(`generate_semantic_model: ${message}`);
        }
        const files = result.files;
        if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Malformed generated files map.');
        const names = Object.keys(files).sort();
        if (!names.length || names.some(n => !validFile(n) || typeof files[n] !== 'string')) {
            throw new Error('Malformed generated filename or non-string file content.');
        }
        if ((result.fileCount !== undefined && result.fileCount !== names.length)
            || (result.tableCount !== undefined && (!Number.isSafeInteger(result.tableCount) || result.tableCount < 0))
            || ['relationships', 'skippedRelationships', 'warnings', 'notes'].some(k => result[k] !== undefined && !Array.isArray(result[k]))
            || ['modelName', 'language', 'mode', 'summary'].some(k => result[k] !== undefined && typeof result[k] !== 'string')) {
            throw new Error('Malformed semantic-model metadata.');
        }
        const { files: _files, success: _success, ...metadata } = result;
        let metadataText: string;
        try {
            metadataText = JSON.stringify(metadata);
        } catch {
            throw new Error('Malformed semantic-model metadata JSON.');
        }
        // No cache or disk IO: bind all chunks to the same generation inputs AND complete returned content.
        const hash = createHash('sha256').update(JSON.stringify([ctx.configFile, body])).update(metadataText);
        for (const name of names) hash.update(JSON.stringify([name, files[name]]));
        const revision = hash.digest('hex');
        if (args.revision !== undefined && args.revision !== revision) {
            throw new Error('Semantic-model revision changed; restart at offset 0 without revision, then reassemble from scratch.');
        }
        const common = {
            view, revision,
            source: { kind: 'local F&O metadata bridge', configuration: ctx.configFile, action: 'generate_semantic_model', parameters: body },
            safety: Safety,
            metadata: { view: 'metadata', instruction: 'Retrieve all metadata text chunks for source summary, relationships, omissions and warnings.' },
        };
        if (view === 'list') {
            if (offset > names.length) throw new Error('offset exceeds file count.');
            const entries: { fileName: string; length: number }[] = [];
            let answer = '';
            do {
                const nextOffset = offset + entries.length;
                const candidate = JSON.stringify({ ...common, offset, total: names.length, unit: 'file index', files: entries,
                    nextOffset: nextOffset < names.length ? nextOffset : null });
                if (!fits(candidate)) break;
                answer = candidate;
                if (entries.length >= maxCount || nextOffset === names.length) return answer;
                const name = names[nextOffset];
                entries.push({ fileName: name, length: files[name].length });
            } while (true);
            if (entries.length <= 1) throw new Error('Serialized handoff budget exceeded.');
            return answer;
        }
        if (view === 'file' && !Object.hasOwn(files, args.fileName)) throw new Error('Unknown generated fileName; use an exact name from list.');
        const text: string = view === 'file' ? files[args.fileName] : metadataText;
        if (offset > text.length) throw new Error('offset exceeds text length.');
        let count = Math.min(maxCount, text.length - offset);
        while (true) {
            const nextOffset = offset + count;
            const answer = JSON.stringify({ ...common, ...(view === 'file' ? { fileName: args.fileName } : {}),
                offset, total: text.length, unit: 'UTF-16 code units', text: text.slice(offset, nextOffset),
                nextOffset: nextOffset < text.length ? nextOffset : null });
            if (fits(answer)) return answer;
            if (count <= 1) throw new Error('Serialized handoff budget exceeded.');
            count = Math.max(1, Math.floor(count / 2));
        }
    },
}];

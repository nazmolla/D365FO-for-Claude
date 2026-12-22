import { CloudError } from './errors';

const EntityName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FieldName = EntityName;
const FnoHost = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+operations\.dynamics\.com$/;
const MaxServiceDocumentBytes = 2 * 1024 * 1024;
const MaxEntityResponseBytes = 512 * 1024;
const MaxOutputChars = 10_000;
const RequestTimeoutMs = 20_000;

export type ODataFilter = {
    field: string;
    operator: 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le';
    value: string;
    valueType: 'string' | 'number' | 'boolean';
};

export interface ODataEntitySet {
    name: string;
    kind: string;
}

/**
 * Read-only F&O OData access. The only origin is the active configuration's CloudInstanceURL; callers cannot supply
 * hosts or paths. Requests never follow redirects, and response bodies are streamed under a fixed byte limit.
 */
export class ODataClient {
    readonly origin: string;

    constructor(finOpsUrl: string, private readonly token: string, private readonly fetcher: typeof fetch = fetch) {
        this.origin = validateFnoOrigin(finOpsUrl);
        if (!token) {
            throw new CloudError('NOT SIGNED IN', 'No F&O access token is available.');
        }
    }

    async entitySets(signal?: AbortSignal): Promise<ODataEntitySet[]> {
        const document = await this.request('/data/', MaxServiceDocumentBytes, signal);
        let json: any;
        try {
            json = JSON.parse(document);
        } catch {
            throw new CloudError('FAILED', 'F&O returned an invalid OData service document.', 'Check the active environment and the signed-in user\'s OData access.');
        }
        if (!Array.isArray(json?.value)) {
            throw new CloudError('FAILED', 'F&O returned an unexpected OData service document.', 'Check the active environment and the signed-in user\'s OData access.');
        }
        const names = new Map<string, ODataEntitySet>();
        for (const entry of json.value) {
            const name = typeof entry?.name === 'string' ? entry.name : '';
            if (name.length <= 100 && EntityName.test(name) && (entry.kind === undefined || entry.kind === 'EntitySet')) {
                names.set(name, { name, kind: 'EntitySet' });
            }
        }
        return [...names.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    async readEntity(input: {
        entity: string;
        company: string;
        fields: string[];
        filters?: ODataFilter[];
        top?: number;
    }, signal?: AbortSignal): Promise<string> {
        const entity = input.entity.trim();
        const company = input.company.trim();
        const fields = [...new Set(input.fields.map(field => field.trim()))];
        const filters = input.filters ?? [];
        const top = input.top ?? 25;

        if (!EntityName.test(entity)) {
            throw new CloudError('INVALID INPUT', 'Entity must be an OData entity-set name made of letters, digits and underscores.');
        }
        if (!/^[A-Za-z0-9]{1,4}$/.test(company)) {
            throw new CloudError('INVALID INPUT', 'Company must be a legal-entity ID of 1-4 letters or digits, such as USMF.');
        }
        if (!fields.length || fields.length > 20 || fields.some(field => !FieldName.test(field))) {
            throw new CloudError('INVALID INPUT', 'Select 1-20 field names using letters, digits and underscores only.');
        }
        if (!Number.isInteger(top) || top < 1 || top > 100) {
            throw new CloudError('INVALID INPUT', 'top must be an integer from 1 to 100.');
        }
        if (filters.length > 10) {
            throw new CloudError('INVALID INPUT', 'At most 10 simple filters are supported.');
        }
        const safeFilters = filters.map(filter => ({
            field: filter.field.trim(),
            operator: filter.operator,
            value: filter.value,
            valueType: filter.valueType,
        }));
        for (const filter of safeFilters) {
            if (!FieldName.test(filter.field) || !['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(filter.operator)) {
                throw new CloudError('INVALID INPUT', 'Each filter needs a simple field name and one of eq, ne, gt, ge, lt or le.');
            }
            if (typeof filter.value !== 'string' || filter.value.length > 200) {
                throw new CloudError('INVALID INPUT', 'Filter values must be strings of at most 200 characters.');
            }
            if (filter.valueType === 'number' && !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(filter.value)) {
                throw new CloudError('INVALID INPUT', `Filter value for ${filter.field} is not a plain number.`);
            }
            if (filter.valueType === 'boolean' && !/^(?:true|false)$/i.test(filter.value)) {
                throw new CloudError('INVALID INPUT', `Filter value for ${filter.field} must be true or false.`);
            }
            if (!['string', 'number', 'boolean'].includes(filter.valueType)) {
                throw new CloudError('INVALID INPUT', 'Filter valueType must be string, number or boolean.');
            }
        }

        const exposed = await this.entitySets(signal);
        if (!exposed.some(item => item.name === entity)) {
            throw new CloudError('INVALID INPUT', `Entity set "${entity}" is not listed by the active environment's OData service document.`,
                'Call xpp_list_odata_entities to see entity sets exposed to this signed-in user.');
        }

        // F&O permits cross-company reads; always constrain them back to the requested company. Never accept a raw
        // filter expression, and combine additional predicates with AND so they cannot widen the company scope.
        const predicates = [`dataAreaId eq '${company.replace(/'/g, "''")}'`];
        for (const filter of safeFilters) {
            const value = filter.valueType === 'string'
                ? `'${filter.value.replace(/'/g, "''")}'`
                : filter.valueType === 'boolean' ? filter.value.toLowerCase() : filter.value;
            predicates.push(`${filter.field} ${filter.operator} ${value}`);
        }
        const selected = [...new Set(['dataAreaId', ...fields])];
        const query = new URLSearchParams({
            '$select': selected.join(','),
            '$filter': predicates.map(predicate => `(${predicate})`).join(' and '),
            '$top': String(top),
            'cross-company': 'true',
        });
        const body = await this.request(`/data/${entity}?${query.toString()}`, MaxEntityResponseBytes, signal);
        let json: any;
        try {
            json = JSON.parse(body);
        } catch {
            throw new CloudError('FAILED', 'F&O returned an invalid OData result.', 'Reduce the selected fields or check the entity and query.');
        }
        if (!Array.isArray(json?.value)) {
            throw new CloudError('FAILED', 'F&O returned an unexpected OData result.', 'Check the entity, selected fields and the signed-in user\'s access.');
        }
        if (json.value.length > top) {
            throw new CloudError('FAILED', `F&O returned more rows than requested (${json.value.length} > ${top}); the result was discarded.`,
                'Retry with a narrower query. Unexpectedly large responses are never silently trimmed.');
        }
        for (const row of json.value) {
            if (!row || typeof row !== 'object' || Array.isArray(row)
                || typeof row.dataAreaId !== 'string' || row.dataAreaId.trim().toUpperCase() !== company.toUpperCase()) {
                throw new CloudError('FAILED', 'F&O returned a row without the requested company scope; the result was discarded.',
                    'Choose an entity set that returns dataAreaId and verify the environment response. Cross-company reads are not supported.');
            }
        }
        const result = {
            entity,
            company: company.toUpperCase(),
            selectedFields: selected,
            returned: json.value.length,
            rows: json.value,
            moreAvailable: typeof json['@odata.nextLink'] === 'string',
        };
        let text = JSON.stringify(result);
        if (text.length > MaxOutputChars) {
            const rows: unknown[] = [];
            for (const row of json.value) {
                const candidate = JSON.stringify({ ...result, rows: [...rows, row] });
                if (candidate.length > MaxOutputChars - 160) break;
                rows.push(row);
            }
            text = JSON.stringify({
                ...result,
                rows,
                outputLimited: true,
                omittedFromOutput: json.value.length - rows.length,
            });
        }
        return text;
    }

    private async request(pathAndQuery: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
        const controller = new AbortController();
        const onAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
        const timeout = setTimeout(() => controller.abort(), RequestTimeoutMs);
        try {
            const response = await this.fetcher(`${this.origin}${pathAndQuery}`, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    Accept: 'application/json',
                    'OData-Version': '4.0',
                    'OData-MaxVersion': '4.0',
                },
                redirect: 'error',
                signal: controller.signal,
            });
            if (!response.ok) {
                if (response.status === 400) {
                    // Some F&O entities are shared and have no dataAreaId. Inspect only a bounded error body to
                    // recognize that case; never return or log the service's error text.
                    const detail = await readBounded(response, 32 * 1024).catch(() => '');
                    if (/\bcould not find a property named\s+['"]?dataAreaId\b|\b(?:property|field)\s+['"]?dataAreaId['"]?[\s\S]{0,120}\b(?:does not exist|not found|not declared)\b|\b(?:does not exist|not found|not declared)\b[\s\S]{0,120}\bdataAreaId\b/i.test(detail)) {
                        throw new CloudError('NOT AVAILABLE', 'This OData entity set does not expose dataAreaId, so this tool cannot safely read it with a company scope.',
                            'Choose an entity set that exposes dataAreaId. Reads without a company filter are not supported.');
                    }
                }
                const guidance = response.status === 401 || response.status === 403
                    ? 'Check that Azure CLI is signed in to the correct tenant and that the F&O user has permission to use this OData entity.'
                    : 'Check the active environment and the entity/query, then try again.';
                throw new CloudError('FAILED', `F&O OData request failed with HTTP ${response.status}.`, guidance);
            }
            return await readBounded(response, maxBytes);
        } catch (err) {
            if (err instanceof CloudError) throw err;
            if (signal?.aborted) {
                throw new CloudError('FAILED', 'The F&O OData request was cancelled.', 'Retry only if the user still needs this read.');
            }
            if (controller.signal.aborted) {
                throw new CloudError('FAILED', 'The F&O OData request timed out after 20 seconds.', 'Retry later or check that the environment is reachable.');
            }
            if (err instanceof ResponseTooLarge) {
                throw new CloudError('FAILED', err.message, 'Narrow the search or reduce the number of selected fields/rows.');
            }
            throw new CloudError('FAILED', 'Could not reach the active F&O environment over OData.', 'Check connectivity and the environment URL; no request was redirected.');
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
        }
    }
}

/** Accept only an HTTPS root URL for an F&O SaaS host. Rejects credentials, ports, IPs, custom hosts and paths. */
export function validateFnoOrigin(value: string): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new CloudError('REFUSED', 'OData is available only for the active F&O SaaS URL.', 'Select a unified developer environment with an operations.dynamics.com host.');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || (url.pathname !== '/' && url.pathname !== '')
        || url.search || url.hash || !FnoHost.test(url.hostname.toLowerCase())) {
        throw new CloudError('REFUSED', 'OData is restricted to the active F&O HTTPS host ending in operations.dynamics.com; custom hosts, ports and paths are refused.',
            'Use a unified developer environment configuration with its standard F&O URL.');
    }
    return `https://${url.hostname.toLowerCase()}`;
}

class ResponseTooLarge extends Error {}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
        throw new ResponseTooLarge(`F&O OData response exceeded the ${maxBytes}-byte safety limit.`);
    }
    if (!response.body) {
        return '';
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new ResponseTooLarge(`F&O OData response exceeded the ${maxBytes}-byte safety limit.`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new CloudError('FAILED', 'F&O returned a response that was not valid UTF-8.', 'Check the active environment and try again.');
    }
}

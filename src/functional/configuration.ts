import { CloudError } from '../cloud/errors';
import { erpOrigin } from '../erp/status';
import { ApprovalStore } from './approvals';

type Scalar = string | number | boolean;
export interface ConfigurationChange {
    entity: string;
    company: string;
    keys: Record<string, Scalar>;
    changes: Record<string, Scalar>;
}
type Snapshot = { values: Record<string, unknown>; etag: string };
const Name = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

/** Conditional single-record OData changes; approval binds the exact before/after values and ETag. */
export class ConfigurationChanges {
    private readonly origin: string;

    constructor(origin: string, private readonly approvals: ApprovalStore,
        private readonly token: () => Promise<string>, private readonly fetcher: typeof fetch = fetch) {
        this.origin = erpOrigin(origin);
    }

    async propose(input: ConfigurationChange, signal: AbortSignal): Promise<string> {
        this.validate(input);
        const before = await this.snapshot(input, signal);
        for (const [field, value] of Object.entries(input.changes)) {
            if (typeof before.values[field] !== typeof value) throw new CloudError('INVALID INPUT', `The value type for ${field} does not match the current record.`);
        }
        if (Object.entries(input.changes).every(([field, value]) => before.values[field] === value)) {
            throw new CloudError('INVALID INPUT', 'The proposed values already match the record.');
        }
        const plan = await this.approvals.propose('configuration', this.origin, input.company, { input, before });
        return JSON.stringify({
            planId: plan.id, expiresAt: plan.expiresAt, origin: this.origin, company: plan.company,
            entity: input.entity, keys: input.keys, before: before.values, proposed: input.changes,
            next: 'Review and approve this exact plan in the local host approval command. Planning has not changed the environment.',
            warning: 'OData invokes entity logic, not the form. Review validations, integrations and side effects; no automatic rollback is attempted.',
        });
    }

    async apply(id: string, signal: AbortSignal): Promise<string> {
        const proposed = await this.approvals.read(id);
        if (proposed.kind !== 'configuration' || proposed.origin !== this.origin) throw new CloudError('REFUSED', 'Approval target or kind does not match.');
        const input = proposed.payload.input as ConfigurationChange;
        this.validate(input);
        if (proposed.company !== input.company) throw new CloudError('REFUSED', 'Approval company does not match.');
        const current = await this.snapshot(input, signal);
        const approvedBefore = proposed.payload.before as Snapshot;
        if (!approvedBefore || current.etag !== approvedBefore.etag
            || JSON.stringify(current.values) !== JSON.stringify(approvedBefore.values)) {
            throw new CloudError('REFUSED', 'The record changed after planning. Propose and approve a fresh plan.');
        }
        await this.approvals.consume(id, 'configuration', this.origin, proposed);
        let response: Response;
        try {
            response = await this.request(this.recordUrl(input), {
                method: 'PATCH', headers: { 'If-Match': current.etag, 'Content-Type': 'application/json' },
                body: JSON.stringify(input.changes),
            }, signal);
        } catch {
            throw new CloudError('FAILED', 'Configuration request outcome is unknown. Approval consumed; inspect the record before proposing another change. No retry or rollback was attempted.');
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new CloudError('FAILED', `The configuration request returned HTTP ${response.status}. Approval consumed; inspect the record before retrying.`);
        }
        await response.body?.cancel();
        let after: Snapshot;
        try { after = await this.snapshot(input, signal); } catch {
            throw new CloudError('FAILED', 'Configuration request completed, but read-back failed. Approval consumed; inspect the record and downstream effects. No rollback was attempted.');
        }
        const verified = Object.entries(input.changes).every(([field, value]) => after.values[field] === value);
        if (!verified) throw new CloudError('FAILED', 'The request completed but read-back differs from the approved values. Inspect the record; no rollback was attempted.');
        return JSON.stringify({ planId: id, origin: this.origin, company: input.company, entity: input.entity,
            verified: true, values: after.values, notice: 'Only selected fields were checked. Downstream effects and integrations were not independently verified.' });
    }

    private validate(input: ConfigurationChange): void {
        if (!input || typeof input !== 'object' || !Name.test(input.entity)
            || typeof input.company !== 'string' || !/^[A-Za-z0-9]{1,4}$/.test(input.company)
            || !input.keys || typeof input.keys !== 'object' || Array.isArray(input.keys)
            || !input.changes || typeof input.changes !== 'object' || Array.isArray(input.changes)
            || Object.keys(input.keys).length < 1 || Object.keys(input.keys).length > 5
            || Object.keys(input.changes).length < 1 || Object.keys(input.changes).length > 10
            || Object.keys(input).some(key => !['entity', 'company', 'keys', 'changes'].includes(key))) {
            throw new CloudError('INVALID INPUT', 'Supply one entity, company, 1-5 record keys and 1-10 changed fields.');
        }
        for (const [name, value] of [...Object.entries(input.keys), ...Object.entries(input.changes)]) {
            if (!Name.test(name) || /^(?:dataareaid|partition|recid)$/i.test(name)
                || !['string', 'number', 'boolean'].includes(typeof value)
                || (typeof value === 'string' && value.length > 200)
                || (typeof value === 'number' && !Number.isSafeInteger(value))) {
                throw new CloudError('INVALID INPUT', 'Fields must have simple names and short scalar values; system identifiers and non-integer numbers are refused.');
            }
        }
        if (Object.keys(input.keys).some(key => Object.hasOwn(input.changes, key))) throw new CloudError('INVALID INPUT', 'Record keys cannot be changed.');
    }

    private recordUrl(input: ConfigurationChange): URL {
        const literal = (value: Scalar): string => typeof value === 'string' ? `'${encodeURIComponent(value.replace(/'/g, "''")).replace(/'/g, '%27')}'` : String(value);
        const keys = [`dataAreaId='${input.company}'`, ...Object.entries(input.keys).sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => `${key}=${literal(value)}`)];
        const url = new URL(`${this.origin}/data/${input.entity}(${keys.join(',')})`);
        url.searchParams.set('cross-company', 'true');
        return url;
    }

    private async snapshot(input: ConfigurationChange, signal: AbortSignal): Promise<Snapshot> {
        const url = this.recordUrl(input);
        const fields = ['dataAreaId', ...Object.keys(input.keys), ...Object.keys(input.changes)].sort();
        url.searchParams.set('$select', fields.join(','));
        const response = await this.request(url, { method: 'GET' }, signal);
        if (!response.ok) {
            await response.body?.cancel();
            throw new CloudError('FAILED', `The configuration read returned HTTP ${response.status}. Verify entity keys and permissions.`);
        }
        if (!response.body) throw new CloudError('FAILED', 'The configuration read returned an empty body.');
        const reader = response.body.getReader();
        let text = '';
        let bytes = 0;
        const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
            while (true) {
                const part = await reader.read();
                bytes += part.value?.byteLength ?? 0;
                if (bytes > 32_000) throw new CloudError('FAILED', 'Configuration snapshot exceeds 32,000 bytes.');
                text += decoder.decode(part.value, { stream: !part.done });
                if (part.done) break;
            }
        } finally { await reader.cancel(); reader.releaseLock(); }
        let row: Record<string, unknown>;
        try { row = JSON.parse(text); } catch { throw new CloudError('FAILED', 'Configuration snapshot is not valid JSON.'); }
        if (!row || typeof row !== 'object' || Array.isArray(row)
            || typeof row.dataAreaId !== 'string' || row.dataAreaId.toUpperCase() !== input.company.toUpperCase()
            || Object.entries(input.keys).some(([field, value]) => row[field] !== value)) {
            throw new CloudError('REFUSED', 'Configuration response does not match the requested record and company.');
        }
        const etag = response.headers.get('etag') ?? row['@odata.etag'];
        if (typeof etag !== 'string' || !/^(?:W\/)?"[^\r\n"]{1,200}"$/.test(etag)) {
            throw new CloudError('REFUSED', 'The entity does not expose a usable ETag; conditional changes are not supported.');
        }
        const values: Record<string, unknown> = {};
        for (const name of Object.keys(input.changes).sort()) {
            if (!Object.hasOwn(row, name) || !['string', 'boolean', 'number'].includes(typeof row[name])
                || (typeof row[name] === 'string' && row[name].length > 200)) {
                throw new CloudError('REFUSED', 'A selected field is missing, too long or not a supported scalar.');
            }
            values[name] = row[name];
        }
        return { values, etag };
    }

    private async request(url: URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
        if (signal.aborted) throw new CloudError('FAILED', 'Configuration request cancelled.');
        const token = await this.token();
        return this.fetcher(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}`, Accept: 'application/json' },
            redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
    }
}

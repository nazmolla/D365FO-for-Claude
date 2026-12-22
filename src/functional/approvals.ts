import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { CloudError } from '../cloud/errors';
import { erpOrigin } from '../erp/status';

export interface ApprovalPlan {
    version: 1;
    id: string;
    createdAt: string;
    expiresAt: string;
    origin: string;
    company: string;
    kind: 'configuration' | 'browser';
    payload: Record<string, unknown>;
}

const Id = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LifetimeMs = 30 * 60_000;

/** Host approval records are never created by an MCP approval flag or tool argument. */
export class ApprovalStore {
    constructor(private readonly root: string, private readonly now: () => number = Date.now) {}

    async propose(kind: ApprovalPlan['kind'], origin: string, company: string, payload: Record<string, unknown>): Promise<ApprovalPlan> {
        const now = this.now();
        const plan: ApprovalPlan = {
            version: 1, id: randomUUID(), kind, origin: erpOrigin(origin), company,
            createdAt: new Date(now).toISOString(), expiresAt: new Date(now + LifetimeMs).toISOString(), payload,
        };
        this.validate(plan, plan.id);
        await fs.mkdir(this.root, { recursive: true });
        await fs.writeFile(this.file(plan.id, 'plan'), JSON.stringify(plan, null, 2), { flag: 'wx', mode: 0o600 });
        return plan;
    }

    async read(id: string): Promise<ApprovalPlan> {
        const file = this.file(id, 'plan');
        let value: unknown;
        try {
            const stat = await fs.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 100_000) throw new Error('Invalid plan file.');
            value = JSON.parse(await fs.readFile(file, 'utf8'));
        } catch {
            throw new CloudError('REFUSED', 'The approval plan is missing, invalid or unreadable.');
        }
        this.validate(value, id);
        return value;
    }

    /** Called only by the interactive host CLI after displaying the full plan. */
    async approve(plan: ApprovalPlan, confirmation: string): Promise<void> {
        this.validate(plan, plan.id);
        if (confirmation !== `APPROVE ${plan.id}`) throw new CloudError('REFUSED', 'Approval confirmation did not match.');
        const current = await this.read(plan.id);
        if (this.fingerprint(current) !== this.fingerprint(plan)) throw new CloudError('REFUSED', 'Plan changed during review.');
        if (await this.exists(this.file(plan.id, 'consumed'))) throw new CloudError('REFUSED', 'The approval was already consumed.');
        await fs.writeFile(this.file(plan.id, 'approved'), JSON.stringify({ fingerprint: this.fingerprint(plan) }), { flag: 'wx', mode: 0o600 });
    }

    /** Claim before attempting a side effect. A timeout is not permission to replay. */
    async consume(id: string, kind: ApprovalPlan['kind'], origin: string, expected?: ApprovalPlan): Promise<ApprovalPlan> {
        const plan = await this.read(id);
        if (plan.kind !== kind || plan.origin !== erpOrigin(origin)) throw new CloudError('REFUSED', 'Approval kind or target does not match.');
        if (expected && this.fingerprint(expected) !== this.fingerprint(plan)) throw new CloudError('REFUSED', 'Plan changed while preparing execution.');
        let grant: { fingerprint?: unknown };
        try {
            grant = JSON.parse(await fs.readFile(this.file(id, 'approved'), 'utf8'));
        } catch {
            throw new CloudError('REFUSED', 'Host approval is required. Review this plan in the local approval command.');
        }
        if (grant.fingerprint !== this.fingerprint(plan)) throw new CloudError('REFUSED', 'The approved plan has changed.');
        try {
            await fs.writeFile(this.file(id, 'consumed'), new Date(this.now()).toISOString(), { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CloudError('REFUSED', 'The approval was already consumed. Verify the previous outcome before proposing another action.');
            throw error;
        }
        return plan;
    }

    private validate(value: unknown, id: string): asserts value is ApprovalPlan {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CloudError('REFUSED', 'Invalid approval plan.');
        const p = value as ApprovalPlan;
        if (p.version !== 1 || p.id !== id || !Id.test(p.id) || !['configuration', 'browser'].includes(p.kind)
            || typeof p.origin !== 'string' || erpOrigin(p.origin) !== p.origin || !/^[A-Za-z0-9]{1,4}$/.test(p.company)
            || !p.payload || typeof p.payload !== 'object' || Array.isArray(p.payload)
            || !Number.isFinite(Date.parse(p.createdAt)) || !Number.isFinite(Date.parse(p.expiresAt))
            || Date.parse(p.createdAt) > this.now() || Date.parse(p.expiresAt) <= this.now()
            || Date.parse(p.expiresAt) - Date.parse(p.createdAt) > LifetimeMs || JSON.stringify(p).length > 80_000) {
            throw new CloudError('REFUSED', 'Approval plan is invalid or expired; propose a new plan.');
        }
    }

    private file(id: string, suffix: string): string {
        if (!Id.test(id)) throw new CloudError('INVALID INPUT', 'Use the exact plan ID returned by the planning tool.');
        return path.join(this.root, `${id}.${suffix}.json`);
    }

    private fingerprint(plan: ApprovalPlan): string {
        return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    }

    private async exists(file: string): Promise<boolean> {
        try { await fs.access(file); return true; } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
        }
    }
}

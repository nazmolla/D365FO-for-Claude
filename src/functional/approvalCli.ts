import { createInterface } from 'node:readline/promises';
import * as path from 'path';
import { ApprovalStore } from './approvals';

/** Separate human terminal interaction, never exposed as an MCP approval tool. */
export async function approveInTerminal(root: string, id: string): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Approval requires an interactive user terminal, not redirected stdin.');
    const store = new ApprovalStore(path.join(root, 'approvals'));
    const plan = await store.read(id);
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n'
        + 'Review the exact target, company, before/after values or browser actions, side effects and cleanup.\n'
        + 'Execution also requires a fresh OnlineDev check. Approval is single-use, expires, and cannot authorize production.\n');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await terminal.question(`To approve this exact plan type APPROVE ${plan.id}: `);
        await store.approve(plan, answer);
        process.stdout.write('Approved once. Return to Claude to execute this plan before it expires.\n');
    } finally { terminal.close(); }
}

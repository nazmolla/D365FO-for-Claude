import { createRequire } from 'module';
import { createHash } from 'crypto';
import * as path from 'path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { CloudError } from '../cloud/errors';
import { erpOrigin } from '../erp/status';
import { ApprovalStore } from './approvals';
import { PlaywrightDraft, playwrightDraft, Target } from './playwrightDraft';

export interface BrowserScenario extends PlaywrightDraft {
    company: string;
    menuItem: string;
    companyIndicator: Target;
}

export interface BrowserRuntime {
    chromium: { launch(options: { channel: string; headless: boolean }): Promise<Browser> };
}

/** Load the packaged runtime or the user's explicit local installation; never install at tool startup. */
export function browserRuntime(root: string): BrowserRuntime {
    for (const file of [__filename, path.join(root, 'browser', 'runtime.cjs')]) {
        try { return createRequire(file)('playwright-core') as BrowserRuntime; } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
        }
    }
    throw new CloudError('PREREQUISITES MISSING', 'Playwright Core is not installed for browser execution.',
        `In your terminal run: npm install --prefix "${path.join(root, 'browser')}" --ignore-scripts playwright-core@1.58.2. Microsoft Edge must already be installed.`);
}

/** Executes only host-approved declarative steps; no model-supplied JavaScript, files, shell commands or browser profiles. */
export class BrowserTests {
    constructor(private readonly approvals: ApprovalStore, private readonly runtime: () => BrowserRuntime,
        private readonly values: NodeJS.ProcessEnv) {}

    async propose(origin: string, input: BrowserScenario): Promise<string> {
        this.validate(input);
        const plan = await this.approvals.propose('browser', origin, input.company, {
            scenario: input, valueFingerprint: this.valueFingerprint(input), testValues: this.testValues(input),
        });
        return JSON.stringify({ planId: plan.id, expiresAt: plan.expiresAt, origin: plan.origin, scenario: input,
            next: 'Review every navigation, action, assertion, test value and cleanup in the host approval command. A browser has not been opened.',
            notice: 'Sign in manually in the fresh Edge window when executing. No cookies, storage state, screenshots or traces are saved. '
                + 'Click and fill steps may change data immediately; include cleanup explicitly and review external side effects. Network routing is not a security sandbox.' });
    }

    async run(id: string, origin: string, signal: AbortSignal, progress: (message: string) => void): Promise<string> {
        const planned = await this.approvals.read(id);
        if (planned.kind !== 'browser' || planned.origin !== erpOrigin(origin)) throw new CloudError('REFUSED', 'Browser approval target or kind does not match.');
        const scenario = planned.payload.scenario as BrowserScenario;
        this.validate(scenario);
        if (planned.company !== scenario.company) throw new CloudError('REFUSED', 'Browser approval company does not match.');
        if (planned.payload.valueFingerprint !== this.valueFingerprint(scenario)) throw new CloudError('REFUSED', 'Test values changed after planning. Propose a fresh plan.');
        const runtime = this.runtime();
        const testValues = this.testValues(scenario);
        if (JSON.stringify(planned.payload.testValues) !== JSON.stringify(testValues)) throw new CloudError('REFUSED', 'Reviewed test values do not match the execution values.');
        await this.approvals.consume(id, 'browser', origin, planned);
        let browser: Browser | undefined;
        let context: BrowserContext | undefined;
        let stepNumber = 0;
        let browserEventFailed = false;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(240_000)]);
        const closeOnAbort = () => { void browser?.close().catch(() => undefined); };
        deadline.addEventListener('abort', closeOnAbort, { once: true });
        try {
            if (deadline.aborted) throw new CloudError('FAILED', 'Browser test cancelled before launch; approval consumed.');
            browser = await runtime.chromium.launch({ channel: 'msedge', headless: false });
            if (deadline.aborted) throw new CloudError('FAILED', 'Browser test cancelled during launch; approval consumed.');
            context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
            context.setDefaultTimeout(15_000);
            const page = await context.newPage();
            page.on('dialog', dialog => { void dialog.dismiss().catch(() => { browserEventFailed = true; }); });
            context.on('page', popup => { if (popup !== page) void popup.close().catch(() => { browserEventFailed = true; }); });
            const url = new URL(origin);
            url.searchParams.set('cmp', scenario.company);
            url.searchParams.set('mi', scenario.menuItem);
            progress('A fresh Edge window is opening. Sign in manually; no credentials are collected by this tool.');
            await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
            // The user performs authentication; automation starts only after the approved app and company are visible.
            await page.waitForURL(current => current.origin === origin, { timeout: 120_000 });
            await this.target(page, scenario.companyIndicator).filter({ hasText: scenario.company }).waitFor({ state: 'visible', timeout: 120_000 });
            await context.route('**/*', route =>
                new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'));
            for (const step of scenario.steps) {
                stepNumber++;
                if (browserEventFailed || deadline.aborted || new URL(page.url()).origin !== origin) throw new CloudError('REFUSED', 'Browser isolation action failed, browser left the approved origin or the operation was cancelled.');
                const company = (await this.target(page, scenario.companyIndicator).innerText()).trim();
                if (company.toUpperCase() !== scenario.company.toUpperCase()) throw new CloudError('REFUSED', 'Visible company indicator does not match the approved company.');
                const target = this.target(page, step.target);
                progress(`Executing approved step ${stepNumber} of ${scenario.steps.length}.`);
                switch (step.action) {
                    case 'click': await target.click(); break;
                    case 'fill': await target.fill(testValues[step.valueEnv]); break;
                    case 'assertVisible': await target.waitFor({ state: 'visible' }); break;
                    case 'assertText': {
                        await target.waitFor({ state: 'visible' });
                        const expected = testValues[step.valueEnv];
                        const until = Date.now() + 15_000;
                        while ((await target.innerText()).trim() !== expected) {
                            if (Date.now() >= until || deadline.aborted) throw new CloudError('FAILED', 'A business-result text assertion did not match.');
                            await new Promise(resolve => setTimeout(resolve, 100));
                        }
                        break;
                    }
                }
            }
            if (browserEventFailed || deadline.aborted || new URL(page.url()).origin !== origin) throw new CloudError('REFUSED', 'Browser isolation action failed, operation was cancelled or browser left the approved origin after the final step.');
            if ((await this.target(page, scenario.companyIndicator).innerText()).trim().toUpperCase() !== scenario.company.toUpperCase()) {
                throw new CloudError('REFUSED', 'Browser company changed after the final step.');
            }
            return JSON.stringify({ planId: id, origin, company: scenario.company, passed: true,
                executedSteps: stepNumber, assertions: scenario.steps.filter(step => step.action.startsWith('assert')).length,
                notice: 'Only specified assertions were verified. No automatic rollback or implicit cleanup was performed.' });
        } catch (error) {
            // Playwright diagnostics include locator text, page contents and filled values; do not expose them.
            const reason = error instanceof CloudError ? ` ${error.message}` : '';
            throw new CloudError('FAILED', `Browser test stopped at step ${stepNumber}.${reason} Approval consumed. Inspect application state before retrying; cleanup is not automatic.`);
        } finally {
            deadline.removeEventListener('abort', closeOnAbort);
            let cleanupFailed = false;
            try { await context?.close(); } catch { cleanupFailed = true; }
            try { await browser?.close(); } catch { cleanupFailed = true; }
            if (cleanupFailed) throw new CloudError('FAILED', 'Browser cleanup failed. Approval consumed; close Edge manually and inspect the application state.');
        }
    }

    private validate(input: BrowserScenario): void {
        if (!input || typeof input !== 'object' || !/^[A-Za-z0-9]{1,4}$/.test(input.company)
            || !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(input.menuItem)
            || Object.keys(input).some(key => !['title', 'steps', 'company', 'menuItem', 'companyIndicator'].includes(key))) {
            throw new CloudError('INVALID INPUT', 'Supply a scenario, one company, a menu item and an observed company indicator locator.');
        }
        playwrightDraft({ title: input.title, steps: input.steps });
        playwrightDraft({ title: 'Company indicator', steps: [{ action: 'assertVisible', target: input.companyIndicator }] });
    }

    private target(page: Page, target: Target): Locator {
        if (target.by === 'role') return page.getByRole(target.role, { name: target.name, exact: true });
        return target.by === 'label' ? page.getByLabel(target.name, { exact: true }) : page.getByText(target.name, { exact: true });
    }

    private valueFingerprint(input: BrowserScenario): string {
        return createHash('sha256').update(JSON.stringify(this.testValues(input))).digest('hex');
    }

    private testValues(input: BrowserScenario): Record<string, string> {
        const values: Record<string, string> = {};
        for (const step of input.steps) {
            if (!('valueEnv' in step)) continue;
            const value = this.values[step.valueEnv];
            if (!value || value.length > 2000) throw new CloudError('PREREQUISITES MISSING', 'Supply required synthetic FNO_TEST_* values in the server host environment before planning.');
            values[step.valueEnv] = value;
        }
        return values;
    }
}

import { FunctionalInputError } from './errors';

type Role = 'button' | 'link' | 'textbox' | 'combobox' | 'checkbox' | 'radio' | 'heading'
    | 'gridcell' | 'row' | 'dialog' | 'tab' | 'option' | 'status';
export type Target = { by: 'label' | 'text'; name: string } | { by: 'role'; role: Role; name: string };
type Step =
    | { action: 'click' | 'assertVisible'; target: Target }
    | { action: 'fill' | 'assertText'; target: Target; valueEnv: string };

export interface PlaywrightDraft {
    title: string;
    steps: Step[];
}

const Roles = new Set<Role>(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'heading',
    'gridcell', 'row', 'dialog', 'tab', 'option', 'status']);
const EnvName = /^FNO_TEST_[A-Z][A-Z0-9_]{0,70}$/;

/** Generate a skipped draft from explicitly supplied, observed steps. Never open a browser or execute the draft. */
export function playwrightDraft(input: PlaywrightDraft): string {
    if (!input || typeof input !== 'object' || typeof input.title !== 'string' || !input.title.trim()
        || input.title.length > 120 || !Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 20) {
        throw new FunctionalInputError('Provide a title and 1-20 steps.');
    }
    const lines: string[] = [];
    let assertions = 0;
    for (const step of input.steps) {
        if (!step || typeof step !== 'object' || !['click', 'fill', 'assertVisible', 'assertText'].includes(step.action)
            || !step.target || typeof step.target !== 'object'
            || typeof step.target.name !== 'string' || !step.target.name.trim() || step.target.name.length > 150) {
            throw new FunctionalInputError('Each step needs a supported action and an observed target name of at most 150 characters.');
        }
        const needsValue = step.action === 'fill' || step.action === 'assertText';
        if (Object.keys(step).some(key => !['action', 'target', ...(needsValue ? ['valueEnv'] : [])].includes(key))
            || Object.keys(step.target).some(key => !['by', 'name', ...(step.target.by === 'role' ? ['role'] : [])].includes(key))) {
            throw new FunctionalInputError('Unsupported step or target properties cannot be ignored.');
        }
        let target: string;
        if (step.target.by === 'role' && Roles.has(step.target.role)) {
            target = `page.getByRole(${JSON.stringify(step.target.role)}, { name: ${JSON.stringify(step.target.name)}, exact: true })`;
        } else if (step.target.by === 'label' || step.target.by === 'text') {
            const method = step.target.by === 'label' ? 'getByLabel' : 'getByText';
            target = `page.${method}(${JSON.stringify(step.target.name)}, { exact: true })`;
        } else {
            throw new FunctionalInputError('Targets must use a supported role, label or text locator.');
        }
        if (step.action === 'fill' || step.action === 'assertText') {
            if (typeof step.valueEnv !== 'string' || !EnvName.test(step.valueEnv) || step.valueEnv === 'FNO_TEST_APPROVED_ORIGIN') {
                throw new FunctionalInputError('Fill and text assertions require a distinct FNO_TEST_* environment variable name.');
            }
        }
        lines.push('  ensureOrigin(page.url(), origin);');
        switch (step.action) {
            case 'click': lines.push(`  await ${target}.click();`); break;
            case 'fill': lines.push(`  await ${target}.fill(required(${JSON.stringify(step.valueEnv)}));`); break;
            case 'assertVisible': lines.push(`  await expect(${target}).toBeVisible();`); assertions++; break;
            case 'assertText': lines.push(`  await expect(${target}).toHaveText(required(${JSON.stringify(step.valueEnv)}));`); assertions++; break;
        }
    }
    if (!assertions) throw new FunctionalInputError('Include at least one explicit business-result assertion.');
    const title = JSON.stringify(input.title.trim());
    const draft = `// Draft only. Review every action, locator, assertion, side effect and cleanup plan.
// The user must confirm and approve a non-production environment before this test is unskipped.
// Supply FNO_TEST_APPROVED_ORIGIN and the FNO_TEST_* values outside source control.
// Authentication and test isolation require a separately reviewed Playwright configuration.
// Page-routed cross-origin requests are blocked, including sign-in and content delivery endpoints.
// Review popups, service workers and other network channels; routing alone is not a security boundary.
import { test, expect } from '@playwright/test';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(\`Missing environment variable \${name}\`);
  return value;
}

function ensureOrigin(current: string, origin: string): void {
  if (new URL(current).origin !== origin) throw new Error('Unexpected browser origin');
}

test.skip(${title}, async ({ page }) => {
  const url = new URL(required('FNO_TEST_APPROVED_ORIGIN'));
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/'
      || url.search || url.hash || !/^[a-z0-9][a-z0-9.-]*\\.operations\\.dynamics\\.com$/i.test(url.hostname)) {
    throw new Error('Supply the exact approved F&O HTTPS origin');
  }
  const origin = url.origin;
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'));
  await page.goto(origin + '/');
${lines.join('\n')}
});
`;
    if (draft.length > 10_000) throw new FunctionalInputError('The generated draft exceeds 10,000 characters; simplify the scenario.');
    return draft;
}

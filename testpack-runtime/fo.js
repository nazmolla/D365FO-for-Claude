// F&O Studio test pack: Dynamics 365 Finance & Operations web client helper (generic; no project-specific code).
// Controls are found by their AOT control name (data-dyn-controlname, the name Task Recorder records), then by label.
'use strict';
const { compare } = require('./core');

const css = value => String(value).replace(/["\\]/g, '\\$&');
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class FO {
    constructor(context, settings, log) {
        this.context = context;
        this.base = String(settings.FOUrl || '').replace(/\/$/, '');
        this.company = String(settings.Company || '');
        this.timeout = (Number(settings.StepTimeoutSeconds) || 90) * 1000;
        this.log = log || (() => {});
        this.page = null;
        this.lastRecord = null;
    }

    async ensurePage() {
        if (!this.base) throw new Error('Fill in FOUrl on the Settings sheet.');
        if (!this.page || this.page.isClosed()) {
            this.page = await this.context.newPage();
            this.page.setDefaultTimeout(this.timeout);
        }
        if (!this.page.url().startsWith(this.base)) await this.open('DefaultDashboard');
        return this.page;
    }

    menuUrl(menuItem, type) {
        const prefix = type === 'action' ? 'action:' : type === 'output' ? 'output:' : '';
        return `${this.base}/?cmp=${encodeURIComponent(this.company)}&mi=${prefix}${encodeURIComponent(menuItem)}`;
    }

    async open(menuItem, type) {
        if (!this.page || this.page.isClosed()) {
            this.page = await this.context.newPage();
            this.page.setDefaultTimeout(this.timeout);
        }
        await this.page.goto(this.menuUrl(menuItem, type), { waitUntil: 'domcontentloaded' });
        if (/login\.microsoftonline/i.test(this.page.url())) throw new Error('Not signed in to F&O: run "Run tests.cmd signin".');
        await this.page.waitForFunction(() => /Finance and Operations/.test(document.title) || !!document.querySelector('[data-dyn-form-name]'), null, { timeout: this.timeout }).catch(() => {});
        await this.idle();
        await this.dismissNoise();
    }

    /** F&O blocks the page with #ShellBlockingDiv during a server round trip. */
    async idle(timeout = this.timeout) {
        if (!this.page) return;
        await this.page.waitForFunction(() => {
            const b = document.getElementById('ShellBlockingDiv');
            return !b || getComputedStyle(b).display === 'none' || b.offsetParent === null;
        }, null, { timeout }).catch(() => {});
    }

    /** Waits for the "Processing operation" dialog of postings and batch jobs. */
    async waitProcessing(timeout = 300_000) {
        const dialog = this.page.getByRole('dialog', { name: /Processing operation/ });
        await dialog.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
        if (await dialog.count()) await dialog.waitFor({ state: 'detached', timeout }).catch(() => {});
        await this.idle(timeout);
        await this.page.waitForTimeout(300);
    }

    /** "Session ended" prompts, feedback surveys and teaching bubbles. */
    async dismissNoise() {
        const p = this.page;
        for (const name of [/Start new session/, /^Got it$/]) {
            const button = p.getByRole('button', { name });
            if (await button.count().catch(() => 0)) await button.first().click().catch(() => {});
        }
        const survey = p.getByRole('alertdialog', { name: /would love your perspective/ });
        if (await survey.count().catch(() => 0)) await survey.getByRole('button', { name: 'Cancel' }).click().catch(() => {});
    }

    /** The topmost visible form with this name (a page, dialog or drop dialog), else the whole page. */
    async scope(form) {
        if (!form) return this.page;
        const forms = this.page.locator(`[data-dyn-form-name="${css(form)}"]`).filter({ visible: true });
        return (await forms.count()) ? forms.last() : this.page;
    }

    /** A visible control by AOT name (within the form when given), else by its label. */
    async locate(target, role) {
        await this.idle();
        const root = await this.scope(target.form);
        const candidates = [];
        if (target.control && role === 'tab') {
            candidates.push(this.page.locator(`[data-dyn-controlname="${css(target.control)}_header"]`).filter({ visible: true }));
        }
        if (target.control) {
            candidates.push(root.locator(`[data-dyn-controlname="${css(target.control)}"]`).filter({ visible: true }));
            if (root !== this.page) candidates.push(this.page.locator(`[data-dyn-controlname="${css(target.control)}"]`).filter({ visible: true }));
        }
        if (target.label) {
            const exact = new RegExp(`^\\s*${escapeRe(target.label)}\\s*$`, 'i');
            if (role) candidates.push(root.getByRole(role, { name: exact }).filter({ visible: true }));
            candidates.push(root.getByLabel(exact).filter({ visible: true }));
            if (!role) candidates.push(root.getByRole('button', { name: exact }).filter({ visible: true }));
        }
        const end = Date.now() + this.timeout;
        while (Date.now() < end) {
            for (const candidate of candidates) if (await candidate.count().catch(() => 0)) return candidate.last();
            await this.page.waitForTimeout(250);
        }
        throw new Error(`Control ${target.control || ''}${target.label ? ` ("${target.label}")` : ''} not found${target.form ? ` on ${target.form}` : ''}.`);
    }

    /** The editable input inside a control container (or the control itself). */
    async input(locator) {
        const inner = locator.locator('input:not([type=hidden]), textarea').filter({ visible: true });
        return (await inner.count()) ? inner.first() : locator;
    }

    async click(target) {
        const control = await this.locate(target, 'button');
        await this.press(control);
        await this.idle();
        await this.dismissNoise();
    }

    async fill(target, value) {
        const input = await this.input(await this.locate(target));
        await input.click();
        await input.fill('');
        if (value !== '') await input.fill(String(value));
        await input.press('Tab');
        await this.idle();
    }

    async select(target, value) {
        await this.fill(target, value);
        if (compare(await this.read(target), '=', value).ok) return;
        const input = await this.input(await this.locate(target));
        await input.click();
        await this.page.getByRole('option', { name: new RegExp(`^\\s*${escapeRe(value)}\\s*$`, 'i') }).first().click();
        await this.idle();
    }

    async setCheckbox(target, value) {
        const want = /^(1|true|yes|y|on|ja|oui|si)$/i.test(String(value).trim());
        const control = await this.locate(target, 'checkbox');
        const box = control.locator('[role=checkbox], [role=switch], input[type=checkbox]').first();
        const element = (await box.count()) ? box : control;
        const state = (await element.getAttribute('aria-checked')) ?? String(await element.isChecked().catch(() => false));
        if ((state === 'true') !== want) {
            await element.click();
            await this.idle();
        }
    }

    async expand(target) {
        const control = await this.locate(target);
        const header = (await control.getAttribute('aria-expanded')) !== null ? control : control.locator('[aria-expanded]').first();
        if ((await header.getAttribute('aria-expanded').catch(() => null)) !== 'true') await this.press(header);
        await this.idle();
    }

    async tab(target) {
        await this.press(await this.locate(target, 'tab'));
        await this.idle();
    }

    async editMode() {
        const edit = this.page.getByRole('button', { name: /^\s*Edit\s*$/ }).filter({ visible: true });
        if (await edit.count()) {
            await edit.first().click();
            await this.idle();
        }
    }

    async closePage(target = {}) {
        const root = await this.scope(target.form);
        const close = root.locator('[data-dyn-controlname="SystemDefinedCloseButton"]').filter({ visible: true });
        if (await close.count()) await close.last().click();
        else await this.page.keyboard.press('Escape');
        await this.idle();
    }

    /**
     * Finds and selects a record with the page's quick filter: types the key and picks the "<field>" filter option
     * (a recording only knows the row number, so the column and key are explicit here). Falls back to the grid rows.
     */
    async findRecord(target, field, value) {
        if (!value) throw new Error(`No key value to find the record (${field}). Fill it in on the test data sheet or chain it from an earlier run.`);
        await this.idle();
        const filter = this.page.getByRole('combobox', { name: 'Filter' }).filter({ visible: true }).first();
        if (await filter.count()) {
            await filter.click();
            await filter.fill('');
            await filter.pressSequentially(String(value), { delay: 20 });
            const option = this.page.getByRole('option').filter({ hasText: new RegExp(`^\\s*${escapeRe(field)}`, 'i') }).first();
            await option.waitFor({ timeout: 15_000 }).catch(() => { throw new Error(`The quick filter has no "${field}" option.`); });
            await option.click();
            await this.idle();
            // The suggestions refresh after typing can reopen the options list a moment later; close it in the filter
            // (Escape there keeps the filter), or it floats over the record once it opens.
            for (let i = 0; i < 6; i++) {
                await this.page.waitForTimeout(500);
                if (await this.page.locator('[role=option]').filter({ visible: true }).count()) {
                    await filter.focus().catch(() => {});
                    await this.page.keyboard.press('Escape');
                    await this.idle();
                }
            }
        }
        const grid = target.control ? await this.locate(target).catch(() => this.page) : this.page;
        // The grid re-renders (and recycles row elements) after filtering: wait until its first data row shows the key, twice.
        const firstRowHas = () => this.page.waitForFunction(v => {
            const rows = Array.from(document.querySelectorAll('[role=row]')).filter(r => r.offsetParent !== null && r.querySelector('input'));
            return rows.length > 0 && Array.from(rows[0].querySelectorAll('input')).some(i => i.value === v);
        }, String(value), { timeout: 30_000 }).then(() => true, () => false);
        if (!(await firstRowHas())) throw new Error(`No record with ${field} = ${value}.`);
        await this.page.waitForTimeout(700);
        await firstRowHas();
        const row = grid.locator('[role=row]').filter({ visible: true, has: this.page.locator(`input[value="${css(value)}"]`) }).first();
        const cell = row.locator(`input[value="${css(value)}"]`).first();
        // Focusing a cell makes its row the current record (clicking could tick the row's mark box or follow a link).
        await cell.focus();
        await this.idle();
        this.lastRecord = { value: String(value), row };
    }

    /**
     * Opens the current record: Enter on its hyperlink cell (a mouse click on F&O hyperlink fields does not navigate
     * reliably), then waits until no grid row shows the record any more.
     */
    async openRecord(target = {}) {
        const grid = target.control ? await this.locate(target).catch(() => this.page) : this.page;
        const row = this.lastRecord ? this.lastRecord.row : grid.locator('[role=row]').filter({ visible: true, has: this.page.locator('input.dyn-hyperlink') }).first();
        const link = row.locator('input.dyn-hyperlink, [role=link], a').filter({ visible: true }).first();
        if (!(await link.count())) throw new Error('No record link to open in the grid.');
        const value = this.lastRecord ? this.lastRecord.value : await link.inputValue().catch(() => '');
        const gone = () => this.page.waitForFunction(v => !Array.from(document.querySelectorAll('[role=row] input'))
            .some(e => e.value === v && e.offsetParent !== null), value, { timeout: 15_000 }).then(() => true, () => false);
        await link.focus();
        await this.page.keyboard.press('Enter');
        await this.idle();
        if (!(await gone())) {
            await link.click().catch(() => {});
            await this.idle();
            if (!(await gone())) throw new Error('The record did not open.');
        }
        this.lastRecord = null;
        // The list's quick filter keeps focus and can reopen its options over the record: release focus.
        await this.page.evaluate(() => document.activeElement && document.activeElement.blur()).catch(() => {});
        await this.dismissNoise();
    }

    /** Clicks; if something covers the control (a lingering flyout), releases focus and tries once more. */
    async press(control) {
        await control.click({ timeout: Math.min(this.timeout, 15_000) }).catch(async () => {
            await this.page.evaluate(() => document.activeElement && document.activeElement.blur()).catch(() => {});
            await this.page.waitForTimeout(500);
            await control.click();
        });
    }

    async read(target) {
        const control = await this.locate(target);
        const input = control.locator('input:not([type=hidden]), textarea').filter({ visible: true });
        if (await input.count()) return (await input.first().inputValue()).trim();
        const box = control.locator('[role=checkbox], [role=switch]').first();
        if (await box.count()) return (await box.getAttribute('aria-checked')) === 'true' ? 'Yes' : 'No';
        const tag = await control.evaluate(e => e.tagName.toLowerCase());
        if (tag === 'input' || tag === 'textarea') return (await control.inputValue()).trim();
        return (await control.innerText()).trim();
    }

    /** Texts of the visible message bars and notifications (not the hidden screen-reader announcements). */
    async messages() {
        return this.page.evaluate(() => Array.from(new Set(Array.from(document.querySelectorAll('[role=alert], .messageBar-message, .notification-message'))
            .filter(e => e.offsetParent !== null && !e.classList.contains('hidden'))
            .map(e => e.innerText.trim()).filter(t => t && t.length < 2000))));
    }

    async expectMessage(text, operator = 'contains') {
        const end = Date.now() + 15_000;
        let shown = [];
        while (Date.now() < end) {
            shown = await this.messages();
            const found = shown.some(m => compare(m, 'contains', text).ok);
            if (operator === 'contains' ? found : !found) return;
            if (operator !== 'contains') break;
            await this.page.waitForTimeout(500);
        }
        if (operator === 'notContains' && !shown.some(m => compare(m, 'contains', text).ok)) return;
        throw new Error(`Message ${operator === 'contains' ? 'not shown' : 'shown'}: "${text}". Messages: ${shown.join(' | ') || '(none)'}`);
    }

    async expectNoError() {
        const errors = await this.page.evaluate(() => Array.from(document.querySelectorAll('.messageBar-error, .messageBar.error, [class*="MessageBar_Error"], [aria-label^="Error"]'))
            .map(e => e.innerText.trim()).filter(Boolean));
        if (errors.length) throw new Error(`F&O shows an error: ${errors.join(' | ').slice(0, 500)}`);
    }

    /** Reads a data entity through OData in the signed-in session; returns the requested outputs. */
    async query({ entity, filter, select, outputs, expect }) {
        const page = await this.ensurePage();
        const params = { $filter: filter, $top: '2', 'cross-company': 'true' };
        const fields = [...new Set([...(select || []), ...Object.values(outputs || {}), ...(expect || []).map(e => e.field)])];
        if (fields.length) params.$select = fields.join(',');
        const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
        const rows = await page.evaluate(async url => {
            const response = await fetch(url, { headers: { Accept: 'application/json' } });
            if (!response.ok) throw new Error(`OData ${response.status}: ${(await response.text()).slice(0, 300)}`);
            return (await response.json()).value;
        }, `/data/${encodeURIComponent(entity)}?${query}`);
        return evaluateRows(rows, `${entity} where ${filter}`, outputs, expect);
    }
}

/** Outputs and expectations of a data read (first matching row). */
function evaluateRows(rows, description, outputs, expect) {
    if (!rows.length && (Object.keys(outputs || {}).length || (expect || []).length)) throw new Error(`No record in ${description}.`);
    const row = rows[0] || {};
    for (const e of expect || []) {
        const result = compare(row[e.field], e.operator, e.value);
        if (!result.ok) throw new Error(`${e.field}: ${result.message} (${description})`);
    }
    const result = {};
    for (const [output, fieldName] of Object.entries(outputs || {})) result[output] = row[fieldName] === null || row[fieldName] === undefined ? '' : String(row[fieldName]);
    return result;
}

module.exports = { FO, evaluateRows };

// F&O Studio test pack: Dynamics 365 CE / Dataverse model-driven app helper (generic).
// Fields by logical name (data-id="<field>.fieldControl..."), the Xrm form API as fallback, Web API reads in the same session.
'use strict';
const { evaluateRows } = require('./fo');

const css = value => String(value).replace(/["\\]/g, '\\$&');
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class CE {
    constructor(context, settings) {
        this.context = context;
        this.base = String(settings.CEUrl || '').replace(/\/$/, '');
        this.appId = String(settings.CEAppId || '');
        this.timeout = (Number(settings.StepTimeoutSeconds) || 90) * 1000;
        this.page = null;
    }

    async ensurePage() {
        if (!this.base) throw new Error('Fill in CEUrl on the Settings sheet.');
        if (!this.page || this.page.isClosed()) {
            this.page = await this.context.newPage();
            this.page.setDefaultTimeout(this.timeout);
            await this.page.goto(`${this.base}/main.aspx${this.appId ? `?appid=${encodeURIComponent(this.appId)}` : ''}`, { waitUntil: 'domcontentloaded' });
            if (/login\.microsoftonline/i.test(this.page.url())) throw new Error('Not signed in to CE: run "Run tests.cmd signin".');
            await this.page.waitForFunction(() => window.Xrm && window.Xrm.Utility, null, { timeout: this.timeout }).catch(() => {});
        }
        return this.page;
    }

    async open(entity, id) {
        const page = await this.ensurePage();
        const clean = String(id || '').replace(/[{}]/g, '').toLowerCase();
        await page.goto(`${this.base}/main.aspx?${this.appId ? `appid=${encodeURIComponent(this.appId)}&` : ''}pagetype=entityrecord&etn=${encodeURIComponent(entity)}${clean ? `&id=${encodeURIComponent(clean)}` : ''}`);
        await page.waitForFunction(e => window.Xrm?.Page?.data?.entity?.getEntityName?.() === e, entity, { timeout: this.timeout });
        await page.waitForTimeout(800);
        await this.dismissNoise();
    }

    async dismissNoise() {
        for (const name of ['Got it', 'Clear all suggestions']) {
            const b = this.page.getByRole('button', { name, exact: true });
            if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
        }
    }

    async fill(field, value) {
        const input = this.page.locator(`[data-id^="${css(field)}.fieldControl"] input, [data-id^="${css(field)}.fieldControl"] textarea`).first();
        if (await input.count()) {
            await input.click();
            await input.fill(String(value));
            await input.press('Tab');
        }
        if (String((await this.read(field)) ?? '') !== String(value)) await this.set(field, value);
    }

    /** Picks a lookup record by name: through the lookup control, else the exact name through the Web API. */
    async lookup(field, value) {
        const input = this.page.locator(`[data-id="${css(field)}.fieldControl-LookupResultsDropdown_${css(field)}_textInputBox_with_filter_new"]`);
        if (await input.isVisible().catch(() => false)) {
            await input.fill(String(value));
            const results = this.page.locator(`[data-id="${css(field)}.fieldControl-LookupResultsDropdown_${css(field)}_resultsContainer"]`);
            if (await results.first().waitFor({ timeout: 6000 }).then(() => true, () => false)) {
                const match = results.filter({ hasText: new RegExp(escapeRe(value), 'i') }).first();
                await ((await match.count()) ? match : results.first()).click();
                await this.page.waitForTimeout(400);
                return;
            }
        }
        const picked = await this.page.evaluate(async ([a, s]) => {
            const X = window.Xrm, at = X.Page.getAttribute(a);
            if (!at) throw new Error(`Field ${a} is not on the form`);
            const types = (at.getLookupTypes && at.getLookupTypes()) || (X.Page.getControl(a)?.getEntityTypes?.() ?? []);
            for (const et of types) {
                const md = await X.Utility.getEntityMetadata(et);
                const r = await X.WebApi.retrieveMultipleRecords(et, `?$select=${md.PrimaryIdAttribute},${md.PrimaryNameAttribute}&$filter=${md.PrimaryNameAttribute} eq '${s.replace(/'/g, "''")}'&$top=1`);
                if (r.entities.length) {
                    const e = r.entities[0];
                    at.setValue([{ entityType: et, id: e[md.PrimaryIdAttribute], name: e[md.PrimaryNameAttribute] }]);
                    at.fireOnChange();
                    return true;
                }
            }
            return false;
        }, [field, String(value)]);
        if (!picked) throw new Error(`Lookup ${field}: no record named "${value}".`);
    }

    /** Sets a value through the form API (onChange runs): numbers for option sets, true/false for yes/no. */
    async set(field, value) {
        await this.page.evaluate(([a, v]) => {
            const at = window.Xrm.Page.getAttribute(a);
            if (!at) throw new Error(`Field ${a} is not on the form`);
            const type = at.getAttributeType();
            let typed = v;
            if (v === '') typed = null;
            else if (['optionset', 'integer', 'decimal', 'double', 'money'].includes(type)) typed = Number(v);
            else if (type === 'boolean') typed = /^(1|true|yes|y)$/i.test(v);
            else if (type === 'datetime') typed = new Date(v);
            at.setValue(typed);
            at.fireOnChange();
        }, [field, String(value)]);
        await this.page.waitForTimeout(300);
    }

    async read(field) {
        const page = await this.ensurePage();
        return page.evaluate(a => {
            const entity = window.Xrm.Page.data.entity;
            if (a === 'id') return (entity.getId() || '').replace(/[{}]/g, '').toLowerCase();
            const at = window.Xrm.Page.getAttribute(a);
            if (!at) throw new Error(`Field ${a} is not on the form`);
            const v = at.getValue();
            if (Array.isArray(v)) return v[0] ? String(v[0].name ?? v[0].id) : '';
            if (at.getAttributeType() === 'optionset' && at.getText) return at.getText() ?? '';
            if (v instanceof Date) return v.toISOString();
            return v === null || v === undefined ? '' : String(v);
        }, field);
    }

    async save() {
        await this.page.keyboard.press('Control+S');
        const ok = await this.page.waitForFunction(() => {
            const e = window.Xrm?.Page?.data?.entity;
            return e && e.getId() && !e.getIsDirty();
        }, null, { timeout: this.timeout }).then(() => true, () => false);
        if (!ok) {
            const dialog = this.page.locator('[role="dialog"], [role="alertdialog"]').first();
            const text = (await dialog.innerText({ timeout: 2000 }).catch(() => '')).replace(/\s+/g, ' ').trim();
            throw new Error(`Record not saved${text ? `: ${text.slice(0, 300)}` : ''}.`);
        }
    }

    async command(label) {
        const exact = new RegExp(`^\\s*${escapeRe(label)}\\s*$`, 'i');
        let button = this.page.locator('[data-id="CommandBar"]').getByRole('menuitem', { name: exact }).or(this.page.getByRole('button', { name: exact })).first();
        if (!(await button.isVisible().catch(() => false))) {
            await this.page.getByRole('menuitem', { name: /More commands/i }).first().click().catch(() => {});
            button = this.page.getByRole('menuitem', { name: exact }).first();
        }
        await button.click();
        await this.page.waitForTimeout(800);
    }

    /** Reads Dataverse through the Web API in the signed-in session; returns the requested outputs. */
    async query({ entity, filter, select, outputs, expect }) {
        const page = await this.ensurePage();
        const params = { $filter: filter, $top: '2' };
        const fields = [...new Set([...(select || []), ...Object.values(outputs || {}), ...(expect || []).map(e => e.field)])];
        if (fields.length) params.$select = fields.join(',');
        const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
        const rows = await page.evaluate(async url => {
            const response = await fetch(url, { headers: { Accept: 'application/json', Prefer: 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"' } });
            if (!response.ok) throw new Error(`Dataverse ${response.status}: ${(await response.text()).slice(0, 300)}`);
            return (await response.json()).value;
        }, `/api/data/v9.2/${encodeURIComponent(entity)}?${query}`);
        return evaluateRows(rows, `${entity} where ${filter}`, outputs, expect);
    }
}

module.exports = { CE };

// F&O Studio test pack runner: reads "Test data.xlsx", runs the enabled runs (chains in order, outputs passed on),
// writes results\<time>\results.xlsx and report.html.
// Usage: Run tests.cmd [RunId | Chain ...] [headless] [yes] [signin]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const core = require('./core');
const { FO } = require('./fo');
const { CE } = require('./ce');

const root = path.resolve(__dirname, '..');
const workbookFile = path.join(root, 'Test data.xlsx');
const args = process.argv.slice(2);
const flags = new Set(args.filter(a => ['headless', 'headed', 'yes', 'signin'].includes(a.toLowerCase())).map(a => a.toLowerCase()));
const selection = args.filter(a => !flags.has(a.toLowerCase()));

const ask = question => new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
});

function sheetRows(workbook, name) {
    const sheet = workbook.worksheets.find(s => s.name.toLowerCase() === name.toLowerCase());
    if (!sheet) return [];
    const header = [];
    sheet.getRow(1).eachCell({ includeEmpty: true }, (cell, col) => { header[col] = core.cellText(cell.value); });
    const rows = [];
    sheet.eachRow((row, number) => {
        if (number === 1) return;
        const record = {};
        let any = false;
        header.forEach((h, col) => {
            if (!h) return;
            const value = core.cellText(row.getCell(col).value);
            if (value !== '') any = true;
            record[h] = value;
        });
        if (any) rows.push(record);
    });
    return rows;
}

async function loadWorkbook() {
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    try {
        await workbook.xlsx.readFile(workbookFile);
    } catch (error) {
        throw new Error(`Cannot read "Test data.xlsx" (${error.code === 'EBUSY' ? 'close it in Excel first' : error.message}).`);
    }
    const settings = {};
    for (const row of sheetRows(workbook, 'Settings')) if (row.Setting) settings[row.Setting] = row.Value ?? '';
    const index = JSON.parse(fs.readFileSync(path.join(root, 'scenarios', 'index.json'), 'utf8'));
    const scenarios = {};
    for (const [id, entry] of Object.entries(index)) {
        const module = require(path.join(root, 'scenarios', entry.file));
        const values = {};
        for (const row of sheetRows(workbook, entry.sheet)) if (row.RunId) values[row.RunId.toLowerCase()] = row;
        scenarios[id.toLowerCase()] = { id, module, values, source: fs.readFileSync(path.join(root, 'scenarios', entry.file), 'utf8') };
    }
    const runs = sheetRows(workbook, 'Runs').filter(r => r.RunId).map(r => {
        const scenario = scenarios[(r.Scenario || '').toLowerCase()];
        if (!scenario) throw new Error(`Run ${r.RunId}: unknown scenario "${r.Scenario}" (Runs sheet).`);
        const row = scenario.values[r.RunId.toLowerCase()] || {};
        const values = {};
        for (const p of scenario.module.parameters) values[p.name] = row[p.name] !== undefined && row[p.name] !== '' ? row[p.name] : (p.default ?? '');
        return {
            id: r.RunId, scenario, chain: r.Chain || '', order: Number(r.Order) || 0, description: r.Description || '',
            enabled: !/^(n|no|false|0)$/i.test(r.Run || 'Y'),
            dependsOn: (r.DependsOn || '').split(/[,;\s]+/).filter(Boolean), values,
        };
    });
    const checks = sheetRows(workbook, 'Checks').filter(c => c.RunId && c.Type);
    return { settings, runs, checks };
}

function sessionFile(settings) {
    const key = crypto.createHash('sha256').update(`${settings.FOUrl}|${settings.CEUrl}`).digest('hex').slice(0, 16);
    const folder = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'fno-studio', 'test-sessions');
    fs.mkdirSync(folder, { recursive: true });
    return path.join(folder, `${key}.json`);
}

async function signedIn(context, settings, needCe) {
    const page = await context.newPage();
    try {
        if (settings.FOUrl) {
            await page.goto(`${settings.FOUrl}/?cmp=${encodeURIComponent(settings.Company || '')}&mi=DefaultDashboard`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
            if (/login\.microsoftonline|login\.live/i.test(page.url())) return false;
            const ok = await page.evaluate(async () => (await fetch('/data/Companies?$top=1', { headers: { Accept: 'application/json' } })).ok).catch(() => false);
            if (!ok) return false;
        }
        if (needCe && settings.CEUrl) {
            await page.goto(`${settings.CEUrl}/api/data/v9.2/WhoAmI`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
            if (/login\.microsoftonline|login\.live/i.test(page.url())) return false;
        }
        return true;
    } catch {
        return false;
    } finally {
        await page.close().catch(() => {});
    }
}

/** Polls (survives the redirects of the Microsoft sign-in) until the page is on the app and loaded. */
async function waitForApp(page, origin, ready, label) {
    const end = Date.now() + 600_000;
    let told = 0;
    while (Date.now() < end) {
        if (page.isClosed()) throw new Error('The sign-in window was closed.');
        const url = page.url();
        if (url.startsWith(origin) && await page.evaluate(ready).catch(() => false)) return;
        if (Date.now() - told > 30_000) { told = Date.now(); console.log(`>>> Waiting for ${label} sign-in... (now at ${new URL(url).host})`); }
        await page.waitForTimeout(1500);
    }
    throw new Error(`${label} sign-in did not finish within 10 minutes.`);
}

/** One browser window; the tester signs in to F&O (and CE) with MFA; the session is saved for the next runs. */
async function interactiveSignIn(chromium, settings, needCe, file) {
    console.log('\n>>> Sign-in needed. In the browser window that opens, sign in (MFA if asked). This window waits up to 10 minutes.');
    const browser = await chromium.launch({ channel: 'msedge', headless: false });
    try {
        const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
        const page = await context.newPage();
        if (settings.FOUrl) {
            await page.goto(`${settings.FOUrl}/?cmp=${encodeURIComponent(settings.Company || '')}`);
            await waitForApp(page, settings.FOUrl, () => !!document.querySelector('[data-dyn-form-name]') || /Finance and Operations/.test(document.title), 'F&O');
        }
        if (needCe && settings.CEUrl) {
            await page.goto(`${settings.CEUrl}/main.aspx${settings.CEAppId ? `?appid=${settings.CEAppId}` : ''}`);
            await waitForApp(page, settings.CEUrl, () => !!(window.Xrm && window.Xrm.Utility), 'CE');
        }
        await context.storageState({ path: file });
        console.log('>>> Signed in; session saved.\n');
    } finally {
        await browser.close().catch(() => {});
    }
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function writeResults(folder, results, outputs, settings) {
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    const add = (name, columns, rows) => {
        const sheet = workbook.addWorksheet(name);
        sheet.columns = columns.map(([header, width]) => ({ header, key: header, width }));
        sheet.getRow(1).font = { bold: true };
        sheet.views = [{ state: 'frozen', ySplit: 1 }];
        rows.forEach(r => sheet.addRow(r));
        return sheet;
    };
    const summary = add('Summary', [['RunId', 16], ['Scenario', 24], ['Status', 10], ['Seconds', 9], ['Error', 80], ['Screenshot', 40]],
        results.map(r => ({ RunId: r.id, Scenario: r.scenario, Status: r.status, Seconds: r.seconds, Error: r.error || '', Screenshot: r.screenshot || '' })));
    summary.eachRow((row, n) => {
        if (n === 1) return;
        const color = { Passed: 'FFC6EFCE', Failed: 'FFFFC7CE', Blocked: 'FFFFEB9C' }[row.getCell(3).value];
        if (color) row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
    });
    add('Steps', [['RunId', 16], ['Step', 60], ['Status', 10], ['Seconds', 9], ['Error', 80]],
        results.flatMap(r => r.steps.map(s => ({ RunId: r.id, Step: s.title, Status: s.status, Seconds: s.seconds, Error: s.error || '' }))));
    add('Outputs', [['RunId', 16], ['Output', 30], ['Value', 50]],
        Object.entries(outputs).flatMap(([run, values]) => Object.entries(values).map(([k, v]) => ({ RunId: run, Output: k, Value: v }))));
    add('Checks', [['RunId', 16], ['Check', 60], ['Status', 10], ['Message', 80]],
        results.flatMap(r => r.checks.map(c => ({ RunId: r.id, Check: c.title, Status: c.status, Message: c.message || '' }))));
    await workbook.xlsx.writeFile(path.join(folder, 'results.xlsx'));

    const badge = s => `<span class="${s.toLowerCase()}">${s}</span>`;
    const html = `<!doctype html><meta charset="utf-8"><title>Test results</title><style>
body{font-family:Segoe UI,Arial,sans-serif;margin:24px;color:#222}table{border-collapse:collapse;width:100%;margin-bottom:20px}
td,th{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top;font-size:13px}th{background:#1f4e79;color:#fff}
.passed{color:#0a7a2f;font-weight:600}.failed{color:#c00;font-weight:600}.blocked,.skipped{color:#9a6700;font-weight:600}details{margin:8px 0}</style>
<h1>Test results</h1><p>${escapeHtml(new Date().toLocaleString())} &middot; F&amp;O ${escapeHtml(settings.FOUrl || '-')} (${escapeHtml(settings.Company || '-')})${settings.CEUrl ? ` &middot; CE ${escapeHtml(settings.CEUrl)}` : ''}</p>
<table><tr><th>Run</th><th>Scenario</th><th>Status</th><th>Seconds</th><th>Error</th></tr>
${results.map(r => `<tr><td>${escapeHtml(r.id)}</td><td>${escapeHtml(r.scenario)}</td><td>${badge(r.status)}</td><td>${r.seconds}</td><td>${escapeHtml(r.error || '')}${r.screenshot ? `<br><a href="${escapeHtml(r.screenshot)}">screenshot</a>` : ''}</td></tr>`).join('\n')}</table>
${results.map(r => `<details${r.status === 'Failed' ? ' open' : ''}><summary>${escapeHtml(r.id)}: ${badge(r.status)}</summary><table><tr><th>Step</th><th>Status</th><th>Seconds</th><th>Error</th></tr>
${r.steps.map(s => `<tr><td>${escapeHtml(s.title)}</td><td>${badge(s.status)}</td><td>${s.seconds}</td><td>${escapeHtml(s.error || '')}</td></tr>`).join('')}
${r.checks.map(c => `<tr><td>Check: ${escapeHtml(c.title)}</td><td>${badge(c.status)}</td><td></td><td>${escapeHtml(c.message || '')}</td></tr>`).join('')}</table>
${Object.keys(outputs[r.id] || {}).length ? `<p>Outputs: ${Object.entries(outputs[r.id]).map(([k, v]) => `${escapeHtml(k)} = <b>${escapeHtml(v)}</b>`).join(', ')}</p>` : ''}</details>`).join('\n')}`;
    fs.writeFileSync(path.join(folder, 'report.html'), html);
}

async function main() {
    if (!fs.existsSync(workbookFile)) throw new Error('"Test data.xlsx" is missing next to "Run tests.cmd".');
    const { settings, runs, checks } = await loadWorkbook();
    const latest = path.join(root, 'results', 'latest-outputs.json');
    const previous = fs.existsSync(latest) ? JSON.parse(fs.readFileSync(latest, 'utf8')) : {};
    const planned = core.plan(runs, selection, selection.length ? previous : undefined);
    if (!planned.length && !flags.has('signin')) {
        console.log('Nothing to run: set Run = Y on the Runs sheet, or name runs or chains: Run tests.cmd Run1 Chain2');
        return 0;
    }
    const needCe = planned.some(r => /\bce\.\w+\(/.test(r.scenario.source));
    if (!settings.FOUrl && planned.some(r => /\bfo\.\w+\(/.test(r.scenario.source))) {
        throw new Error('Fill in FOUrl (https://<environment>.operations.dynamics.com) and Company on the Settings sheet.');
    }
    console.log(`\nF&O: ${settings.FOUrl || '-'}  company ${settings.Company || '-'}${needCe ? `\nCE:  ${settings.CEUrl || '-'}` : ''}`);
    console.log(`Runs: ${planned.map(r => r.id).join(', ') || '(sign-in only)'}`);
    if (!flags.has('yes') && !/^n/i.test(settings.ConfirmBeforeRun || 'Y')) {
        console.log('These tests use the application like a user: they can create, change and post data. Use a test environment, never production.');
        if (!/^y(es)?$/i.test(await ask('Type Y to run against this environment: '))) { console.log('Cancelled.'); return 1; }
    }

    const { chromium } = require('playwright-core');
    const file = sessionFile(settings);
    const headless = flags.has('headless') || (!flags.has('headed') && /^y/i.test(settings.Headless || 'N'));
    let browser = await chromium.launch({ channel: 'msedge', headless, slowMo: Number(settings.SlowMoMs) || 0 })
        .catch(error => { throw new Error(`Microsoft Edge could not start (${error.message.split('\n')[0]}). Install Edge, or check that it is not blocked.`); });
    let context = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...(fs.existsSync(file) ? { storageState: file } : {}) });
    if (flags.has('signin') || !(await signedIn(context, settings, needCe))) {
        await browser.close();
        await interactiveSignIn(chromium, settings, needCe, file);
        browser = await chromium.launch({ channel: 'msedge', headless, slowMo: Number(settings.SlowMoMs) || 0 });
        context = await browser.newContext({ viewport: { width: 1400, height: 900 }, storageState: file });
    }
    if (!planned.length) { await browser.close(); return 0; }

    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const folder = path.join(root, 'results', stamp);
    fs.mkdirSync(folder, { recursive: true });
    const outputs = { ...previous };
    const results = [];
    const status = new Map();
    for (const run of planned) {
        const started = Date.now();
        const result = { id: run.id, scenario: run.scenario.id, status: 'Passed', steps: [], checks: [], seconds: 0 };
        results.push(result);
        const blocker = [...core.dependencies(run)].find(dep => status.has(dep) && status.get(dep) !== 'Passed');
        if (blocker) {
            result.status = 'Blocked';
            result.error = `Depends on ${blocker}, which did not pass.`;
            status.set(run.id.toLowerCase(), 'Blocked');
            console.log(`\n[${run.id}] BLOCKED: ${result.error}`);
            continue;
        }
        console.log(`\n[${run.id}] ${run.scenario.module.title}${run.description ? ` - ${run.description}` : ''}`);
        const fo = new FO(context, settings);
        const ce = new CE(context, settings);
        const out = {};
        const builtins = core.builtins(settings);
        const scope = () => ({ params: run.values, out, runs: outputs, builtins });
        const v = text => core.resolve(text, scope());
        const lastPage = () => [ce.page, fo.page].filter(p => p && !p.isClosed()).pop();
        const step = async (title, fn) => {
            const t = Date.now();
            try {
                await fn();
                result.steps.push({ title, status: 'Passed', seconds: Math.round((Date.now() - t) / 100) / 10 });
                console.log(`  ok   ${title}`);
            } catch (error) {
                const message = String(error && error.message || error).split('\n')[0].slice(0, 500);
                result.steps.push({ title, status: 'Failed', seconds: Math.round((Date.now() - t) / 100) / 10, error: message });
                console.log(`  FAIL ${title}\n       ${message}`);
                throw Object.assign(new Error(`${title}: ${message}`), { reported: true });
            }
        };
        const expect = (actual, operator, expected, label) => {
            const r = core.compare(actual, operator, expected);
            if (!r.ok) throw new Error(`${label || 'Value'}: ${r.message}`);
        };
        const manual = async instruction => {
            if (headless) throw new Error(`Manual step needs a visible browser: ${instruction}`);
            const answer = await ask(`\n  MANUAL STEP: ${instruction}\n  Do it in the browser, then press Enter (type F and Enter if it failed): `);
            if (/^f/i.test(answer)) throw new Error('Marked as failed by the tester.');
        };
        const wait = seconds => new Promise(r => setTimeout(r, seconds * 1000));
        try {
            await run.scenario.module.run({ fo, ce, v, out, step, expect, manual, wait });
            for (const check of checks.filter(c => c.RunId.toLowerCase() === run.id.toLowerCase())) {
                const title = check.Description || `${check.Type} ${check.Target || ''} ${check.Field || ''} ${check.Operator} ${check.Expected || ''}`.trim();
                try {
                    const type = check.Type.toLowerCase();
                    if (type === 'fo.message') await fo.expectMessage(v(check.Expected), check.Operator === 'notContains' ? 'notContains' : 'contains');
                    else {
                        const helper = type === 'ce.query' ? ce : fo;
                        await helper.query({ entity: check.Target, filter: v(check.Filter), expect: [{ field: check.Field, operator: check.Operator, value: v(check.Expected) }] });
                    }
                    result.checks.push({ title, status: 'Passed' });
                    console.log(`  ok   Check: ${title}`);
                } catch (error) {
                    result.checks.push({ title, status: 'Failed', message: String(error.message).slice(0, 500) });
                    result.status = 'Failed';
                    result.error = result.error || `Check failed: ${title}: ${error.message}`;
                    console.log(`  FAIL Check: ${title}\n       ${error.message}`);
                }
            }
        } catch (error) {
            result.status = 'Failed';
            result.error = String(error.message).slice(0, 600);
            if (!error.reported) console.log(`  FAIL ${result.error}`);
            const page = lastPage();
            if (page) {
                const shot = `${run.id}.png`;
                await page.screenshot({ path: path.join(folder, shot), fullPage: false }).then(() => { result.screenshot = shot; }).catch(() => {});
            }
        }
        await Promise.all([fo.page, ce.page].filter(Boolean).map(p => p.close().catch(() => {})));
        if (Object.keys(out).length) outputs[run.id] = { ...out };
        result.seconds = Math.round((Date.now() - started) / 1000);
        status.set(run.id.toLowerCase(), result.status);
        console.log(`[${run.id}] ${result.status.toUpperCase()} in ${result.seconds}s${Object.keys(out).length ? `  outputs: ${Object.entries(out).map(([k, val]) => `${k}=${val}`).join(', ')}` : ''}`);
    }
    await context.storageState({ path: file }).catch(() => {});
    await browser.close().catch(() => {});
    fs.writeFileSync(path.join(folder, 'outputs.json'), JSON.stringify(outputs, null, 2));
    fs.writeFileSync(latest, JSON.stringify(outputs, null, 2));
    await writeResults(folder, results, outputs, settings);
    const summary = { finished: new Date().toISOString(), folder: path.relative(root, folder), results: results.map(r => ({
        id: r.id, scenario: r.scenario, status: r.status, error: r.error, seconds: r.seconds,
        failedStep: (r.steps.find(s => s.status === 'Failed') || {}).title,
        failedChecks: r.checks.filter(c => c.status === 'Failed').map(c => `${c.title}: ${c.message}`),
    })) };
    fs.writeFileSync(path.join(folder, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(root, 'results', 'latest-summary.json'), JSON.stringify(summary, null, 2));
    const passed = results.filter(r => r.status === 'Passed').length;
    console.log(`\n${passed} of ${results.length} runs passed. Results: ${path.relative(root, folder)}\\report.html and results.xlsx`);
    return passed === results.length ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, error => {
    console.error(`\nERROR: ${error.message}`);
    process.exitCode = 2;
});

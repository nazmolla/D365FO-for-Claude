// A stand-in for XppVsCode.Server.exe in fno-cloud's tests: newline-delimited JSON-RPC on stdio. Records every request
// (including the database connection fno-cloud sends) to the file named by its first argument.
'use strict';
const fs = require('fs');
const record = process.argv[2];
const args = process.argv.slice(3);
fs.appendFileSync(record, JSON.stringify({ args }) + '\n');
/** @type {Record<string, any>} */
const classes = {
    XvsCoreLiveTest: {
        declaration: 'class XvsCoreLiveTest extends SysTestCase\n{\n}',
        methods: [
            { name: 'testAddition', source: 'public void testAddition()\n{\n}' },
            { name: 'testFails', source: '[SysTestMethod]\npublic void testFails()\n{\n}' },
        ],
    },
};
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        fs.appendFileSync(record, JSON.stringify(msg) + '\n');
        let result;
        if (msg.method === 'initialize') {
            result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake' } };
        } else if (msg.method === 'xpp/bridge') {
            const cls = classes[msg.params.body.objectName];
            result = JSON.stringify(cls ? { success: true, objectName: msg.params.body.objectName, ...cls } : { success: false });
        } else if (msg.method === 'xpp/data') {
            const sql = msg.params.body.sql ?? '';
            if (msg.params.action === 'plan') {
                result = JSON.stringify({ success: true, estimatedCost: 12.5, operators: 4, notes: ['Clustered index scan on CUSTTRANS'], missingIndexes: ['CUSTTRANS (ACCOUNTNUM) INCLUDE (AMOUNTMST)'], warnings: [] });
            } else if (/FAILLOGIN/.test(sql)) {
                result = JSON.stringify({ success: false, sqlError: 18456, message: 'Login failed.' });
            } else if (/SUM/i.test(sql)) {
                result = JSON.stringify({ success: true, resultSets: [{ columns: [{ name: 'Total', type: 'decimal' }], rows: [[1000.5]], truncated: false }], rowsAffected: 0, messages: [], elapsedMs: 3, committed: false });
            } else {
                result = JSON.stringify({ success: true, resultSets: [{ columns: [{ name: 'CUSTGROUP', type: 'nvarchar' }, { name: 'NAME', type: 'nvarchar' }], rows: [['10', 'Wholesale'], ['20', 'Retail']], truncated: false }], rowsAffected: 0, messages: [], elapsedMs: 5, committed: false });
            }
        } else {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } }) + '\n');
            continue;
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    }
});

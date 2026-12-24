import { deflateRawSync } from 'zlib';
import { crc32 } from '../launcher/zip';

export type Cell = string | number | boolean | null | undefined;
export interface Sheet {
    name: string;
    rows: Cell[][];
    /** Column widths in characters. */
    widths?: number[];
    /** First row is a header: bold, frozen, filter buttons. */
    header?: boolean;
    /** Drop-down lists: column index (0-based) -> allowed values, applied to rows 2..1000. */
    lists?: Record<number, string[]>;
    /** Wrap long text in these columns. */
    wrap?: number[];
}

/** A stored-or-deflated ZIP archive (no zip64), as Office expects. */
export function writeZip(files: { name: string; data: Buffer }[]): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const file of files) {
        const name = Buffer.from(file.name, 'utf8');
        const compressed = deflateRawSync(file.data);
        const crc = crc32(file.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(8, 8); local.writeUInt32LE(0x21, 10); local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(file.data.length, 22);
        local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
        locals.push(local, name, compressed);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6);
        entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(0x21, 12);
        entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(compressed.length, 20); entry.writeUInt32LE(file.data.length, 24);
        entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
        central.push(entry, name);
        offset += local.length + name.length + compressed.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}

const xml = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function column(index: number): string {
    let name = '';
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    return name;
}

/** A valid, unique Excel sheet name (at most 31 characters, none of []:*?/\). */
export function sheetName(name: string, taken: Set<string>): string {
    const base = name.replace(/[[\]:*?/\\]/g, '_').slice(0, 31) || 'Sheet';
    let candidate = base, i = 2;
    while (taken.has(candidate.toLowerCase())) candidate = `${base.slice(0, 28)}_${i++}`;
    taken.add(candidate.toLowerCase());
    return candidate;
}

function worksheet(sheet: Sheet): string {
    const width = Math.max(1, ...sheet.rows.map(r => r.length));
    const parts: string[] = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'];
    if (sheet.header) {
        parts.push('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>');
    }
    if (sheet.widths?.length) {
        parts.push('<cols>', ...sheet.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(120, Math.max(4, w))}" customWidth="1"/>`), '</cols>');
    }
    parts.push('<sheetData>');
    sheet.rows.forEach((row, r) => {
        parts.push(`<row r="${r + 1}">`);
        row.forEach((value, c) => {
            if (value === null || value === undefined || value === '') return;
            const ref = `${column(c)}${r + 1}`;
            const style = sheet.header && r === 0 ? ' s="1"' : sheet.wrap?.includes(c) ? ' s="2"' : '';
            if (typeof value === 'number' && Number.isFinite(value)) parts.push(`<c r="${ref}"${style}><v>${value}</v></c>`);
            else parts.push(`<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xml(String(value).slice(0, 32000))}</t></is></c>`);
        });
        parts.push('</row>');
    });
    parts.push('</sheetData>');
    if (sheet.header && sheet.rows.length) parts.push(`<autoFilter ref="A1:${column(width - 1)}${Math.max(1, sheet.rows.length)}"/>`);
    const lists = Object.entries(sheet.lists ?? {});
    if (lists.length) {
        parts.push(`<dataValidations count="${lists.length}">`);
        for (const [c, values] of lists) {
            const col = column(Number(c));
            parts.push(`<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${col}2:${col}1000"><formula1>"${xml(values.join(','))}"</formula1></dataValidation>`);
        }
        parts.push('</dataValidations>');
    }
    parts.push('</worksheet>');
    return parts.join('');
}

/** An .xlsx workbook with inline strings: opens in Excel and reads with any xlsx library. */
export function writeWorkbook(sheets: Sheet[]): Buffer {
    const taken = new Set<string>();
    const names = sheets.map(sheet => sheetName(sheet.name, taken));
    const files = [
        { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
            + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
            + '</Types>' },
        { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
        { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
            + names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets>'
            + (sheets.some(s => s.header && s.rows.length) ? '<definedNames>' + sheets.map((s, i) => s.header && s.rows.length
                ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(names[i].replace(/'/g, "''"))}'!$A$1:$${column(Math.max(1, ...s.rows.map(r => r.length)) - 1)}$${s.rows.length}</definedName>` : '').join('') + '</definedNames>' : '')
            + '</workbook>' },
        { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
            + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
        { name: 'xl/styles.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>'
            + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill></fills>'
            + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
            + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
            + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>'
            + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
        ...sheets.map((sheet, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: worksheet(sheet) })),
    ];
    return writeZip(files.map(f => ({ name: f.name, data: Buffer.from(f.data, 'utf8') })));
}

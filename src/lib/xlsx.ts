// Small in-house .xlsx reader and writer. No dependencies, no DOMParser, so it
// runs in the browser and in Node's test runner. Deflate goes through the
// platform CompressionStream / DecompressionStream.

export type Cell = string | number | boolean | null;

export interface Sheet {
  name: string;
  hidden: boolean;
  rows: Cell[][];
}

export interface WriteSheet {
  name: string;
  rows: Cell[][];
  hidden?: boolean;
  widths?: number[];
  /** Dropdown lists; allowOther keeps the dropdown but lets any other value be typed or pasted (no error message) */
  lists?: { range: string; source: string; allowOther?: boolean }[];
  /** Columns (0-based) in text format (@, numFmtId 49): Excel keeps what is typed there as typed, a date included */
  textColumns?: number[];
  /** Single cells in text format, such as 'B1' (written even when empty, so the format is there to type into) */
  textCells?: string[];
}

// The cellXfs index of the text format in styles.xml
const TEXT_STYLE = 1;

const NOT_XLSX = 'This is not an Excel file (.xlsx)';
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- deflate

async function pipeThrough(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const source = new Blob([data as BlobPart]).stream();
  const out = await new Response(source.pipeThrough(stream as unknown as ReadableWritablePair)).arrayBuffer();
  return new Uint8Array(out);
}

const deflateRaw = (d: Uint8Array) => pipeThrough(d, new CompressionStream('deflate-raw'));
const inflateRaw = (d: Uint8Array) => pipeThrough(d, new DecompressionStream('deflate-raw'));

// ---------------------------------------------------------------- ZIP

export async function zip(files: { name: string; data: Uint8Array }[], compress: boolean): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data);
    let method = 0;
    let body = f.data;
    if (compress && f.data.length > 0) {
      const packed = await deflateRaw(f.data);
      if (packed.length < f.data.length) {
        method = 8;
        body = packed;
      }
    }

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true); // 1980-01-01
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    chunks.push(local, body);
    central.push(cd);
    offset += local.length + body.length;
  }

  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0;
  for (const c of all) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export async function unzip(data: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(NOT_XLSX);

  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const files = new Map<string, Uint8Array>();

  for (let n = 0; n < count; n++) {
    if (p + 46 > data.length || view.getUint32(p, true) !== 0x02014b50) throw new Error(NOT_XLSX);
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = dec.decode(data.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > data.length || view.getUint32(localOffset, true) !== 0x04034b50) throw new Error(NOT_XLSX);
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const raw = data.subarray(start, start + compSize);
    if (name.endsWith('/')) continue;
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, await inflateRaw(raw));
    else throw new Error(NOT_XLSX);
  }
  return files;
}

// ---------------------------------------------------------------- XML helpers

function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    switch (e) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
    }
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return '';
    }
  });
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) out[m[1]] = decodeEntities(m[2] ?? m[3] ?? '');
  return out;
}

// Concatenated text of every <t> in a fragment, ignoring phonetic runs.
function textOf(fragment: string): string {
  const clean = fragment.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) out += decodeEntities(m[1] ?? '');
  return out;
}

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function colLetters(index: number): string {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// ---------------------------------------------------------------- reader

function resolveTarget(target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = ('xl/' + target).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part !== '.') out.push(part);
  }
  return out.join('/');
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(textOf(m[1] ?? ''));
  return out;
}

function parseSheet(xml: string, shared: string[]): Cell[][] {
  const rows: Cell[][] = [];
  let width = 0;
  let nextRow = 0;
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm: RegExpExecArray | null;

  while ((rm = rowRe.exec(xml))) {
    const rowAttrs = attrs(rm[1]);
    const r = rowAttrs.r ? parseInt(rowAttrs.r, 10) - 1 : nextRow;
    nextRow = r + 1;
    const body = rm[2] ?? '';
    let nextCol = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;

    while ((cm = cellRe.exec(body))) {
      const a = attrs(cm[1]);
      let c = nextCol;
      const ref = a.r ? /^([A-Za-z]+)\d*$/.exec(a.r) : null;
      if (ref) c = colIndex(ref[1]);
      nextCol = c + 1;

      const inner = cm[2] ?? '';
      const vMatch = /<v\b[^>]*?(?:\/>|>([\s\S]*?)<\/v>)/.exec(inner);
      const v = vMatch ? decodeEntities(vMatch[1] ?? '') : '';
      let value: Cell = null;
      switch (a.t) {
        case 's':
          value = v === '' ? null : (shared[parseInt(v, 10)] ?? null);
          break;
        case 'inlineStr':
          value = textOf(inner);
          break;
        case 'str':
        case 'd':
          value = vMatch ? v : null;
          break;
        case 'b':
          value = v === '' ? null : v === '1' || v.toLowerCase() === 'true';
          break;
        case 'e':
          value = null;
          break;
        default: {
          const n = v === '' ? NaN : Number(v);
          value = Number.isFinite(n) ? n : null;
        }
      }

      while (rows.length <= r) rows.push([]);
      const row = rows[r];
      while (row.length <= c) row.push(null);
      row[c] = value;
      if (c + 1 > width) width = c + 1;
    }
    while (rows.length <= r) rows.push([]);
  }

  for (const row of rows) while (row.length < width) row.push(null);
  while (rows.length && rows[rows.length - 1].every(v => v === null)) rows.pop();
  return rows;
}

export async function readXlsx(data: Uint8Array): Promise<Sheet[]> {
  try {
    const files = await unzip(data);
    const text = (name: string) => {
      const f = files.get(name);
      return f ? dec.decode(f) : null;
    };

    const workbook = text('xl/workbook.xml');
    const rels = text('xl/_rels/workbook.xml.rels');
    if (!workbook || !rels) throw new Error(NOT_XLSX);

    const targets = new Map<string, string>();
    for (const m of rels.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const a = attrs(m[1]);
      if (a.Id && a.Target) targets.set(a.Id, resolveTarget(a.Target));
    }

    const sst = text('xl/sharedStrings.xml');
    const shared = sst ? parseSharedStrings(sst) : [];

    const sheets: Sheet[] = [];
    for (const m of workbook.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
      const a = attrs(m[1]);
      const path = targets.get(a['r:id'] ?? a.id ?? '');
      const xml = path ? text(path) : null;
      if (!a.name || xml === null) throw new Error(NOT_XLSX);
      sheets.push({ name: a.name, hidden: a.state === 'hidden' || a.state === 'veryHidden', rows: parseSheet(xml, shared) });
    }
    if (sheets.length === 0) throw new Error(NOT_XLSX);
    return sheets;
  } catch {
    throw new Error(NOT_XLSX);
  }
}

// ---------------------------------------------------------------- writer

function sheetXml(sheet: WriteSheet): string {
  let xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';

  const widths = sheet.widths ?? [];
  const textCols = new Set(sheet.textColumns ?? []);
  const colCount = Math.max(widths.length, ...[...textCols].map(c => c + 1), 0);
  if (colCount > 0) {
    xml += '<cols>';
    for (let i = 0; i < colCount; i++) {
      const w = widths[i];
      if (w === undefined && !textCols.has(i)) continue;
      xml += `<col min="${i + 1}" max="${i + 1}" width="${w ?? 9}"${w === undefined ? '' : ' customWidth="1"'}${textCols.has(i) ? ` style="${TEXT_STYLE}"` : ''}/>`;
    }
    xml += '</cols>';
  }

  // text cells by row index: their column indexes
  const textCells = new Map<number, Set<number>>();
  for (const ref of sheet.textCells ?? []) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
    if (!m) continue;
    const r = parseInt(m[2], 10) - 1;
    if (!textCells.has(r)) textCells.set(r, new Set());
    textCells.get(r)!.add(colIndex(m[1]));
  }
  const rowCount = Math.max(sheet.rows.length, ...[...textCells.keys()].map(r => r + 1));

  xml += '<sheetData>';
  for (let r = 0; r < rowCount; r++) {
    const row = sheet.rows[r] ?? [];
    const textHere = textCells.get(r) ?? new Set<number>();
    let cells = '';
    for (let c = 0; c < Math.max(row.length, ...[...textHere].map(x => x + 1)); c++) {
      const v = row[c];
      const ref = colLetters(c) + (r + 1);
      const s = textCols.has(c) || textHere.has(c) ? ` s="${TEXT_STYLE}"` : '';
      if (v === null || v === undefined) {
        if (textHere.has(c)) cells += `<c r="${ref}"${s}/>`;
      } else if (typeof v === 'number') {
        if (Number.isFinite(v)) cells += `<c r="${ref}"${s}><v>${v}</v></c>`;
      } else if (typeof v === 'boolean') {
        cells += `<c r="${ref}"${s} t="b"><v>${v ? 1 : 0}</v></c>`;
      } else {
        cells += `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
      }
    }
    if (cells) xml += `<row r="${r + 1}">${cells}</row>`;
  }
  xml += '</sheetData>';

  if (sheet.lists && sheet.lists.length) {
    xml += `<dataValidations count="${sheet.lists.length}">`;
    for (const l of sheet.lists) {
      xml +=
        `<dataValidation type="list" allowBlank="1" showErrorMessage="${l.allowOther ? 0 : 1}" sqref="${escapeXml(l.range)}">` +
        `<formula1>${escapeXml(l.source.replace(/^=/, ''))}</formula1></dataValidation>`;
    }
    xml += '</dataValidations>';
  }
  return xml + '</worksheet>';
}

export async function writeXlsx(sheets: WriteSheet[], opts?: { compress?: boolean }): Promise<Uint8Array> {
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const files: { name: string; data: Uint8Array }[] = [];
  const add = (name: string, content: string) => files.push({ name, data: enc.encode(content) });

  add(
    '[Content_Types].xml',
    head +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      sheets
        .map(
          (_s, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        )
        .join('') +
      '</Types>'
  );
  add(
    '_rels/.rels',
    head +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'
  );
  add(
    'xl/workbook.xml',
    head +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      sheets
        .map(
          (s, i) =>
            `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`
        )
        .join('') +
      '</sheets></workbook>'
  );
  add(
    'xl/_rels/workbook.xml.rels',
    head +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets
        .map(
          (_s, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
        )
        .join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      '</Relationships>'
  );
  add(
    'xl/styles.xml',
    head +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      // 0: General; 1 (TEXT_STYLE): text, numFmtId 49 ("@"), a built-in format
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
      '</styleSheet>'
  );
  sheets.forEach((s, i) => add(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)));

  return zip(files, opts?.compress ?? false);
}

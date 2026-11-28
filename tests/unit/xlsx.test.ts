import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readXlsx, writeXlsx, zip, unzip } from '../../src/lib/xlsx.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

test('round trip keeps text, numbers, booleans, blanks and sheet order', async () => {
  const row = ['Name', 12.5, true, null, 'A & B <c>'];
  const bytes = await writeXlsx([
    { name: 'First', rows: [row] },
    { name: 'Hidden', rows: [row], hidden: true },
  ]);
  const sheets = await readXlsx(bytes);
  assert.deepEqual(sheets.map(s => s.name), ['First', 'Hidden']);
  assert.deepEqual(sheets.map(s => s.hidden), [false, true]);
  assert.deepEqual(sheets[0].rows, [row]);
  assert.deepEqual(sheets[1].rows, [row]);
});

test('reads a deflated workbook', async () => {
  const row = ['Name', 12.5, true, null, 'A & B <c>'];
  const bytes = await writeXlsx(
    [{ name: 'First', rows: [row] }, { name: 'Hidden', rows: [row], hidden: true }],
    { compress: true }
  );
  const sheets = await readXlsx(bytes);
  assert.deepEqual(sheets.map(s => s.name), ['First', 'Hidden']);
  assert.deepEqual(sheets[0].rows, [row]);
  assert.equal(sheets[1].hidden, true);
});

async function workbook(sheetXml: string, sharedStrings?: string): Promise<Uint8Array> {
  const files = [
    {
      name: 'xl/workbook.xml',
      data: enc.encode(
        '<?xml version="1.0"?><workbook xmlns="x" xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: enc.encode(
        '<?xml version="1.0"?><Relationships xmlns="x"><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>'
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
  ];
  if (sharedStrings) files.push({ name: 'xl/sharedStrings.xml', data: enc.encode(sharedStrings) });
  return zip(files, false);
}

test('reads shared strings with rich-text runs', async () => {
  const bytes = await workbook(
    '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    '<sst><si><r><t>Mainte</t></r><r><t>nance</t></r></si></sst>'
  );
  const sheets = await readXlsx(bytes);
  assert.deepEqual(sheets[0].rows, [['Maintenance']]);
});

test('reads formula results and skips errors', async () => {
  const bytes = await workbook(
    '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="str"><f>B1&amp;"x"</f><v>x</v></c>' +
      '<c r="B1" t="e"><v>#DIV/0!</v></c>' +
      '</row></sheetData></worksheet>'
  );
  const sheets = await readXlsx(bytes);
  assert.deepEqual(sheets[0].rows, [['x', null]]);
});

test('places cells by reference when rows and columns are skipped', async () => {
  const bytes = await workbook(
    '<worksheet><sheetData>' +
      '<row r="3"><c r="C3" t="inlineStr"><is><t>c3</t></is></c></row>' +
      '<row r="5"><c r="A5"><v>7</v></c></row>' +
      '</sheetData></worksheet>'
  );
  const rows = (await readXlsx(bytes))[0].rows;
  assert.equal(rows[2][2], 'c3');
  assert.equal(rows[4][0], 7);
  assert.equal(rows[0][0], null);
  assert.equal(rows.length, 5);
});

test('writes data-validation lists', async () => {
  const bytes = await writeXlsx([
    {
      name: 'Entry',
      rows: [['a']],
      lists: [{ range: 'B2:B2000', source: '=_sahvaas!$A$3:$A$16' }],
    },
  ]);
  const files = await unzip(bytes);
  const xml = dec.decode(files.get('xl/worksheets/sheet1.xml'));
  assert.ok(xml.includes('<dataValidation type="list"'));
  assert.ok(xml.includes('sqref="B2:B2000"'));
});

test('refuses a file that is not a zip', async () => {
  await assert.rejects(() => readXlsx(new Uint8Array([1, 2, 3])), /not an Excel file/);
});

test('zip() really uses method 8 for repetitive data and round-trips it', async () => {
  const big = enc.encode('<row>abcabcabc</row>'.repeat(500));
  const stored = await zip([{ name: 'a.xml', data: big }], false);
  const packed = await zip([{ name: 'a.xml', data: big }], true);
  assert.ok(packed.length < stored.length / 2);
  // local header: method at offset 8
  assert.equal(new DataView(packed.buffer, packed.byteOffset).getUint16(8, true), 8);
  assert.equal(new DataView(stored.buffer, stored.byteOffset).getUint16(8, true), 0);
  const back = await unzip(packed);
  assert.deepEqual(back.get('a.xml'), big);
});

// Hand-built archive the way Excel writes it: bit 3 set, zeros in the local
// header, real sizes only in the data descriptor and central directory.
function descriptorZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0008, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const desc = new Uint8Array(16);
    const dv = new DataView(desc.buffer);
    dv.setUint32(0, 0x08074b50, true);
    dv.setUint32(8, e.data.length, true);
    dv.setUint32(12, e.data.length, true);
    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0008, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    parts.push(local, e.data, desc);
    central.push(cd);
    offset += local.length + e.data.length + desc.length;
  }
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, central.reduce((n, c) => n + c.length, 0), true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

test('unzip reads entries that use a data descriptor (sizes only in central directory)', async () => {
  const files = await unzip(descriptorZip([
    { name: 'one.txt', data: enc.encode('hello') },
    { name: 'two.txt', data: enc.encode('world!') },
  ]));
  assert.equal(dec.decode(files.get('one.txt')), 'hello');
  assert.equal(dec.decode(files.get('two.txt')), 'world!');
});

test('reads a whole workbook from a data-descriptor zip, with cell quirks', async () => {
  const wb = await workbook(
    '<worksheet><sheetData><row r="1">' +
      '<c t="n"><v>1.5</v></c>' +
      '<c t="inlineStr"><is><t>it&apos;s &#65;&#x42;</t></is></c>' +
      '<c><v>3</v></c>' +
      '</row></sheetData></worksheet>'
  );
  const inner = await unzip(wb);
  const entries = [...inner].map(([name, data]) => ({ name, data }));
  const sheets = await readXlsx(descriptorZip(entries));
  assert.deepEqual(sheets[0].rows, [[1.5, "it's AB", 3]]);
});

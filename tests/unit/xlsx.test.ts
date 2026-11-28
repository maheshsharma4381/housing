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

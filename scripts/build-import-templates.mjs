#!/usr/bin/env node
// Builds the general Sahvaas import templates (the flats CSV and the books-import workbook) into a folder, then reads
// the workbook back the way the app does and checks it: it must be v2 and, filled with nothing, ask only for the
// trial balance's "As on" date, with every group it holds known.
//   node scripts/build-import-templates.mjs "D:/Sahvaas import templates"
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lib = join(dirname(fileURLToPath(import.meta.url)), '../src/lib');
const load = (file) => import(pathToFileURL(join(lib, file)).href);
const { buildImportTemplate, completeLedgers, parseImportWorkbook } = await load('books-import.ts');
const { readXlsx, writeXlsx } = await load('xlsx.ts');
const { ASSET_TYPES } = await load('tds.ts');
const { UNIT_CSV_TEMPLATE } = await load('unit-csv.ts');

const out = process.argv[2];
if (!out) {
  console.error('Usage: node scripts/build-import-templates.mjs <output folder>');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

writeFileSync(join(out, 'sahvaas-flats-template.csv'), UNIT_CSV_TEMPLATE);

const sheets = buildImportTemplate({
  society_name: 'Your Society',
  ledgers: [
    { name: 'Maintenance Charges', head: 'income' },
    { name: 'Interest on Late Payment', head: 'income' },
    { name: 'Repairs & Maintenance', head: 'expense' },
    { name: 'Electricity Charges', head: 'expense' },
    { name: 'Security Charges', head: 'expense' },
    { name: 'Bank Account', head: 'bank' },
    { name: 'Cash', head: 'cash' },
    { name: 'Sinking Fund', head: 'fund' },
    { name: 'Income & Expenditure A/c', head: 'fund' },
    { name: 'TDS Payable', head: 'duties_taxes' },
  ],
  flats: [],
  vendors: [],
  asset_types: ASSET_TYPES.map((a) => a.label),
});
const file = join(out, 'sahvaas-books-import-template.xlsx');
writeFileSync(file, await writeXlsx(sheets));
console.log('written to', out);

// the check: read the written file back as an upload would
const back = await readXlsx(new Uint8Array(readFileSync(file)));
const r = parseImportWorkbook(back);
const c = completeLedgers(r.drafts);
const problems = r.problems.map((p) => `${p.sheet}: ${p.message}`);
console.log('sheets:', back.map((s) => s.name).join(', '));
console.log('version:', r.version, '· ledgers:', r.drafts.length, '· groups:', c.groups.map((g) => `${g.group} → ${g.head}`).join(', '));
console.log('problems:', problems);
const ok = r.version === 2 && problems.length === 1 && problems[0] === 'Trial Balance: Enter the "As on" date in cell B1' && c.ready;
if (!ok) {
  console.error('CHECK FAILED: the template should only ask for the As-on date');
  process.exit(1);
}
console.log('check OK: only the As-on date is asked');

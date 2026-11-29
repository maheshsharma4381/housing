import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Cell, Sheet } from '../../src/lib/xlsx.ts';
import {
  buildImportTemplate,
  chunks,
  correctionProblem,
  correctionTargets,
  ledgerRowsFirst,
  voucherActions,
  parseAmount,
  parseDate,
  HEADS,
  ledgersForHead,
  matchFilter,
  parseImportWorkbook,
  TEMPLATE_VERSION,
} from '../../src/lib/books-import.ts';

const VERSION: Sheet = { name: '_sahvaas', hidden: true, rows: [['Version', TEMPLATE_VERSION]] };

const LEDGER_HEAD: Cell[] = ['Ledger name', 'Head', 'Flat', 'Asset type', 'Put-to-use date', 'Accumulated depreciation', 'Opening debit', 'Opening credit'];
const TXN_HEAD: Cell[] = ['Date', 'Voucher type', 'Voucher no', 'Ledger', 'Debit', 'Credit', 'Narration', 'Reference'];
const TB_HEAD: Cell[] = ['Name', 'Debit', 'Credit'];

function book(ledgers: Cell[][], txns: Cell[][], asOn: Cell = '30-09-2026'): Sheet[] {
  return [
    { name: 'Ledgers', hidden: false, rows: [LEDGER_HEAD, ...ledgers] },
    { name: 'Transactions', hidden: false, rows: [TXN_HEAD, ...txns] },
    { name: 'Trial Balance', hidden: false, rows: [['As on', asOn, null], [null, null, null], TB_HEAD, ['HDFC Bank', 80000, null]] },
    VERSION,
  ];
}

test('dates in every common form read the same', () => {
  for (const v of [46143, '01-05-2026', '1/5/2026', '2026-05-01', '01-May-2026', '2026-05-01T00:00:00']) {
    assert.equal(parseDate(v), '2026-05-01', String(v));
  }
  for (const v of ['05/13/2026', '31-02-2026', 'abc', null, '']) assert.equal(parseDate(v), null, String(v));
});

test('amounts with commas and rupee signs', () => {
  assert.equal(parseAmount('1,50,000.50'), 150000.5);
  assert.equal(parseAmount('₹ 2,000'), 2000);
  assert.equal(parseAmount(2000), 2000);
  assert.equal(parseAmount(null), null);
  assert.equal(parseAmount('-5'), null);
  assert.equal(parseAmount('x'), null);
});

test('a filled template parses into ledgers, lines and trial balance', () => {
  const sheets = book(
    [
      ['HDFC Bank', 'Bank', null, null, null, null, 80000, null],
      ['Sharma 101', 'Member', 101, null, null, null, 4000, null],
      ['Lift', 'Fixed asset', null, 'Plant & machinery (pump, generator, lift)', '01-04-2020', 100000, 300000, null],
    ],
    [
      [46143, 'Bill', 12, 'Repairs', 2000, null, 'Pump repair', 'INV-9'],
      ['01-05-2026', 'Bill', 12, 'Shiv Lifts', null, 2000, null, null],
      [null, null, null, null, null, null, null, null],
    ]
  );
  const r = parseImportWorkbook(sheets);
  assert.deepEqual(r.problems, []);
  assert.equal(r.asOf, '2026-09-30');
  assert.equal(r.ledgers.length, 3);
  assert.equal(r.ledgers[0].opening, 80000);
  assert.equal(r.ledgers[1].flat, '101');
  assert.equal(r.ledgers[2].acc_dep, 100000);
  assert.equal(r.ledgers[2].put_to_use, '2020-04-01');
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].voucher_no, '12');
  assert.equal(r.lines[0].row, 2);
  assert.equal(r.lines[1].amount, -2000);
  assert.deepEqual(r.tb, [{ row: 4, name: 'HDFC Bank', amount: 80000 }]);
});

test('shape problems name the sheet and Excel row', () => {
  const both = parseImportWorkbook(book([], [['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, 10, null, null]]));
  assert.deepEqual(both.problems, [{ sheet: 'Transactions', row: 2, message: 'Enter either a debit or a credit, not both' }]);

  const third = parseImportWorkbook(
    book([], [
      ['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, null, null, null],
      ['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, 10, null, null],
    ])
  );
  assert.deepEqual(third.problems[0], { sheet: 'Transactions', row: 3, message: 'Enter either a debit or a credit, not both' });

  const head = parseImportWorkbook(book([['X', 'Nonsense', null, null, null, null, 1, null]], []));
  assert.deepEqual(head.problems, [{ sheet: 'Ledgers', row: 2, message: 'Choose a head from the list' }]);

  const date = parseImportWorkbook(book([], [['soon', 'Bill', 'B-1', 'Repairs', 10, null, null, null]]));
  assert.deepEqual(date.problems, [{ sheet: 'Transactions', row: 2, message: 'Date is not a date (use DD-MM-YYYY)' }]);

  const asOn = parseImportWorkbook(book([], [], null));
  assert.deepEqual(asOn.problems, [{ sheet: 'Trial Balance', row: 1, message: 'Enter the "As on" date in cell B1' }]);
  assert.equal(asOn.asOf, null);

  const vno = parseImportWorkbook(book([], [['01-05-2026', 'Bill', null, 'Repairs', 10, null, null, null]]));
  assert.deepEqual(vno.problems, [{ sheet: 'Transactions', row: 2, message: 'Enter the voucher no' }]);
});

test('a workbook without the version sheet is refused', () => {
  const r = parseImportWorkbook(book([], []).slice(0, 3));
  assert.deepEqual(r.problems, [
    { sheet: 'File', row: null, message: 'This is not the Sahvaas import template: download it again from Sahvaas' },
  ]);
  assert.equal(r.ledgers.length + r.lines.length + r.tb.length, 0);
});

test('blank rows are skipped and more than 50,000 lines are refused', () => {
  const blank: Cell[] = [null, '  ', null, null, null, null, null, null];
  const ok = parseImportWorkbook(book([blank, blank], [blank, ['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, null, null, null], blank]));
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.lines.length, 1);
  assert.equal(ok.lines[0].row, 3);

  const many: Cell[][] = Array.from({ length: 50001 }, () => ['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, null, null, null]);
  const r = parseImportWorkbook(book([], many));
  assert.deepEqual(r.problems, [{ sheet: 'Transactions', row: null, message: 'More than 50,000 transaction lines: ask Sahvaas support' }]);
  assert.equal(r.lines.length, 0);
});

test('the template pre-fills ledgers, flats and vendors with dropdowns', () => {
  const sheets = buildImportTemplate({
    society_name: 'Green Park',
    ledgers: [
      { name: 'HDFC Bank', head: 'bank' },
      { name: 'Maintenance income', head: 'income' },
    ],
    flats: ['101', '102'],
    vendors: ['Shiv Lifts'],
    asset_types: ['Furniture', 'Plant & machinery (pump, generator, lift)'],
  });
  const by = (n: string) => sheets.find(s => s.name === n)!;
  assert.deepEqual(
    sheets.map(s => s.name),
    ['How to fill', 'Ledgers', 'Transactions', 'Trial Balance', '_sahvaas']
  );

  const led = by('Ledgers').rows;
  assert.equal(led[1][0], 'HDFC Bank');
  assert.equal(led[1][1], 'Bank');
  assert.equal(led[3][1], 'Member');
  assert.equal(led[3][2], '101');
  assert.equal(led[4][2], '102');
  assert.equal(led[5][1], 'Vendor');
  assert.equal(led[5][0], 'Shiv Lifts');
  assert.equal(led.length, 6);

  const ranges = (n: string) => (by(n).lists ?? []).map(l => l.range);
  assert.ok(ranges('Ledgers').includes('B2:B2000'));
  assert.ok(ranges('Ledgers').includes('D2:D2000'));
  const txnLedger = by('Transactions').lists!.find(l => l.range === 'D2:D50001')!;
  assert.equal(txnLedger.source, '=Ledgers!$A$2:$A$2000');

  const hidden = by('_sahvaas');
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.rows[0][1], 'books-import-v1');
  const headList = by('Ledgers').lists!.find(l => l.range === 'B2:B2000')!;
  assert.equal(headList.source, '=_sahvaas!$A$3:$A$16');
  assert.equal(hidden.rows[2][0], 'Income');
  assert.equal(hidden.rows[15][0], 'Accumulated depreciation');

  const r = parseImportWorkbook(sheets.map(s => ({ name: s.name, hidden: !!s.hidden, rows: s.rows })));
  assert.deepEqual(r.problems, [{ sheet: 'Trial Balance', row: 1, message: 'Enter the "As on" date in cell B1' }]);
  assert.equal(r.ledgers.length, 5);
});

test('chunks splits rows', () => {
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunks([], 3), []);
});

test('head labels, version cell and How to fill examples match the plan', () => {
  assert.deepEqual(
    HEADS.map(h => h.label),
    ['Income', 'Expense', 'Bank', 'Cash', 'Fund / Reserve', 'Duties & taxes', 'Other liability', 'Investment', 'Loans & advances', 'Other asset', 'Member', 'Vendor', 'Fixed asset', 'Accumulated depreciation']
  );
  const sheets = buildImportTemplate({ society_name: 'S', ledgers: [{ name: 'Reserve', head: 'fund' }], flats: [], vendors: [], asset_types: [] });
  const hidden = sheets.find(s => s.name === '_sahvaas')!;
  assert.deepEqual(hidden.rows[0], ['template', 'books-import-v1']);
  assert.equal(sheets[1].rows[1][1], 'Fund / Reserve');
  const how = sheets[0].rows.map(r => String(r[0] ?? '')).join(' | ');
  assert.match(how, /Fund \/ Reserve covers share capital and the Income & Expenditure account/);
  for (const k of ['Example 1: a bill', 'Example 2: a receipt', 'Example 3: an expense with TDS', 'Example 4: a vendor bill on credit', 'Example 5: a cash-basis conversion entry']) {
    assert.ok(how.includes(k), k);
  }
  // a Fund / Reserve label must parse back to the fund head
  const r = parseImportWorkbook(sheets.map(s => ({ name: s.name, hidden: !!s.hidden, rows: s.rows })));
  assert.equal(r.ledgers[0].head, 'fund');
});

test('matchFilter keeps only rows that need attention', () => {
  const rows = [
    { key: 'L:1', status: 'match' },
    { key: 'L:2', status: 'mismatch' },
    { key: 'N:x', status: 'only_theirs' },
  ];
  assert.equal(matchFilter(rows, 'all').length, 3);
  assert.deepEqual(matchFilter(rows, 'problems').map(r => r.key), ['L:2', 'N:x']);
});

test('ledgersForHead keeps active ledgers under the head group, and the mapped one', () => {
  const groups = [
    { id: 'g1', parent_id: null, system_key: 'bank_accounts' },
    { id: 'g2', parent_id: 'g1', system_key: null },
    { id: 'g3', parent_id: null, system_key: 'income' },
  ];
  const l = [
    { code: 'A', group_id: 'g1', is_active: true },
    { code: 'B', group_id: 'g2', is_active: true },
    { code: 'C', group_id: 'g2', is_active: false },
    { code: 'D', group_id: 'g3', is_active: true },
  ];
  assert.deepEqual(ledgersForHead('bank', groups, l).map(x => x.code), ['A', 'B']);
  assert.deepEqual(ledgersForHead('bank', groups, l, 'C').map(x => x.code), ['A', 'B', 'C']);
  assert.deepEqual(ledgersForHead('fixed_asset', groups, l), []);
});

test('the template keeps dates as text and explains assets, the year, the trial balance and dates', () => {
  const sheets = buildImportTemplate({ society_name: 'S', ledgers: [], flats: [], vendors: [], asset_types: ['Furniture'] });
  const by = (n: string) => sheets.find(s => s.name === n)!;
  // Put-to-use date (E), Transactions Date (A) and the trial balance's As on (B1) are text cells
  assert.deepEqual(by('Ledgers').textColumns, [4]);
  assert.equal(by('Ledgers').rows[0][4], 'Put-to-use date');
  assert.deepEqual(by('Transactions').textColumns, [0]);
  assert.equal(by('Transactions').rows[0][0], 'Date');
  assert.deepEqual(by('Trial Balance').textCells, ['B1']);
  assert.equal(by('Trial Balance').rows[0][0], 'As on');

  const how = sheets[0].rows.map(r => String(r[0] ?? '')).join('\n');
  for (const line of [
    /One import covers one financial year/,
    /Fixed assets: one row per asset, Head "Fixed asset"\. Pick its Asset type, enter its Put-to-use date and its Accumulated depreciation/,
    /only the written-down value, enter that value as the cost and 0 as the accumulated depreciation/,
    /Put each member and each vendor on its own row, named as in Ledgers; leave out group totals/,
    /Type dates as DD-MM-YYYY/,
  ]) assert.match(how, line);
});

test('the ledgers card lists rows that need a choice, then rows to create, before matched ones', () => {
  const rows = [
    ...Array.from({ length: 300 }, (_, i) => ({ row: i + 2, action: 'match' })),
    { row: 302, action: 'create' }, { row: 303, action: 'problem' }, { row: 304, action: 'match' }, { row: 305, action: 'problem' },
  ];
  const r = ledgerRowsFirst(rows, 200);
  assert.equal(r.shown.length, 200);
  assert.deepEqual(r.shown.slice(0, 4).map(x => [x.row, x.action]), [[303, 'problem'], [305, 'problem'], [302, 'create'], [2, 'match']]);
  assert.deepEqual([r.problem, r.create, r.match], [2, 1, 301]);
});

test('correction targets: one list, and a name for every line of the voucher', () => {
  const { targets, labelOf } = correctionTargets(
    [{ code: '4000', name: 'Maintenance' }],
    [{ unit_id: 'u1', name: '101', owner_name: 'Sharma' }, { unit_id: 'u2', name: '102' }],
    [{ vendor_id: 'v1', name: 'Shiv Lifts' }],
    [
      { code: '1500', ledger_name: 'Plant & Machinery', unit_id: null, vendor_id: null, party_name: null },
      { code: '1200', ledger_name: 'Members', unit_id: 'u9', vendor_id: null, party_name: 'Flat 109' },
    ],
  );
  assert.deepEqual(targets.map(t => [t.value, t.label, t.group]), [
    ['L:4000', 'Maintenance (4000)', 'Ledgers'], ['F:u1', 'Flat 101 (Sharma)', 'Flats'], ['F:u2', 'Flat 102', 'Flats'], ['V:v1', 'Shiv Lifts', 'Vendors'],
  ]);
  assert.deepEqual(['L:4000', 'F:u1', 'V:v1', 'L:1500', 'F:u9', 'L:', 'L:9999'].map(labelOf),
    ['Maintenance (4000)', 'Flat 101 (Sharma)', 'Shiv Lifts', 'Plant & Machinery (1500)', 'Flat 109', 'Choose…', '9999']);
});

test('a corrected voucher can be corrected again; a removed one is done', () => {
  const v = (status: string, pending: string | null = null) => voucherActions({ status, pending_correction_id: pending }, true);
  assert.deepEqual(v('posted'), { correct: true, remove: true, withdraw: false });
  assert.deepEqual(v('corrected'), { correct: true, remove: true, withdraw: false });
  assert.deepEqual(v('corrected', 'c1'), { correct: false, remove: false, withdraw: true });
  assert.deepEqual(v('removed'), { correct: false, remove: false, withdraw: false });
  assert.deepEqual(voucherActions({ status: 'posted', pending_correction_id: null }, false), { correct: false, remove: false, withdraw: false });
});

test('correctionProblem matches the database message', () => {
  assert.equal(correctionProblem([{ amount: 100 }, { amount: -90 }]), 'Debits and credits must be equal (difference ₹10.00)');
  assert.equal(correctionProblem([{ amount: -1234567.5 }, { amount: 0 }]), 'Debits and credits must be equal (difference ₹12,34,567.50)');
  assert.equal(correctionProblem([{ amount: 100.1 }, { amount: -50.05 }, { amount: -50.05 }]), null);
  assert.equal(correctionProblem([]), null);
});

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
  completeLedgers,
  importYearStart,
  NOT_A_FLAT,
  type DetailAnswers,
  TEMPLATE_VERSION,
} from '../../src/lib/books-import.ts';

// v1 workbooks (8-column Ledgers sheet) still parse as before
const VERSION: Sheet = { name: '_sahvaas', hidden: true, rows: [['Version', 'books-import-v1']] };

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

test('the template pre-fills ledgers, flats and vendors with a 4-column Ledgers sheet', () => {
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
  assert.deepEqual(led[0], ['Ledger', 'Group', 'Opening debit', 'Opening credit']);
  assert.deepEqual(led[1], ['HDFC Bank', 'Bank', null, null]);
  assert.deepEqual(led[3], ['Flat 101', 'Member', null, null]);
  assert.deepEqual(led[4], ['Flat 102', 'Member', null, null]);
  assert.deepEqual(led[5], ['Shiv Lifts', 'Vendor', null, null]);
  assert.equal(led.length, 6);
  assert.equal(by('Ledgers').textColumns, undefined);

  // the Group dropdown offers the Sahvaas heads but takes any other group (pasted from Tally)
  const groupList = by('Ledgers').lists!.find(l => l.range === 'B2:B2000')!;
  assert.equal(groupList.source, '=_sahvaas!$A$3:$A$16');
  assert.equal(groupList.allowOther, true);
  assert.equal(by('Ledgers').lists!.length, 1);
  const txnLedger = by('Transactions').lists!.find(l => l.range === 'D2:D50001')!;
  assert.equal(txnLedger.source, '=Ledgers!$A$2:$A$2000');
  const txnType = by('Transactions').lists!.find(l => l.range === 'B2:B50001')!;
  assert.equal(txnType.source, '=_sahvaas!$B$3:$B$7');

  const hidden = by('_sahvaas');
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.rows[0][1], 'books-import-v2');
  assert.equal(TEMPLATE_VERSION, 'books-import-v2');
  assert.equal(hidden.rows[2][0], 'Income');
  assert.equal(hidden.rows[2][1], 'Bill');
  assert.equal(hidden.rows[15][0], 'Accumulated depreciation');

  const r = parseImportWorkbook(sheets.map(s => ({ name: s.name, hidden: !!s.hidden, rows: s.rows })), { flats: ['101', '102'] });
  assert.deepEqual(r.problems, [{ sheet: 'Trial Balance', row: 1, message: 'Enter the "As on" date in cell B1' }]);
  assert.equal(r.version, 2);
  assert.deepEqual(r.ledgers, []); // v2 rows come from completeLedgers
  const c = completeLedgers(r.drafts);
  assert.equal(c.ready, true);
  assert.equal(c.ledgers.length, 5);
  assert.deepEqual(c.ledgers[2], { row: 4, name: 'Flat 101', head: 'member', flat: '101', asset_type: null, put_to_use: null, acc_dep: 0, opening: 0 });
  // "Flat <label>", as the template writes it, is a flat matched by name: pre-confirmed
  assert.deepEqual(c.matched.map(m => [m.name, m.flat, m.exact]), [['Flat 101', '101', true], ['Flat 102', '102', true]]);
});

const V2_HEAD: Cell[] = ['Ledger', 'Group', 'Opening debit', 'Opening credit'];

function bookV2(ledgers: Cell[][], head: Cell[] = V2_HEAD): Sheet[] {
  return [
    { name: 'Ledgers', hidden: false, rows: [head, ...ledgers] },
    { name: 'Transactions', hidden: false, rows: [TXN_HEAD, ['01-05-2026', 'Bill', 'B-1', 'Repairs', 10, null, null, null]] },
    { name: 'Trial Balance', hidden: false, rows: [['As on', '30-09-2026', null], [null, null, null], TB_HEAD, ['HDFC Bank', 80000, null]] },
    { name: '_sahvaas', hidden: true, rows: [['template', 'books-import-v2']] },
  ];
}

const FLATS = ['A-101', 'A-102', 'B-101'];
const V2_ROWS: Cell[][] = [
  ['HDFC Bank', 'Bank Accounts', 80000, null], // 2
  ['A-101 Sharma', 'Sundry Debtors', 4000, null], // 3
  ['Gupta', 'Sundry Debtors', '2,000', null], // 4: no flat in the name
  ['B-101 / A-102 joint', 'sundry debtors', null, 500], // 5: two flats in the name
  ['Lift', 'Fixed Assets', 300000, null], // 6: asset details
  ['Acc Dep on Lift', 'Fixed Assets', null, 100000], // 7: credit, so accumulated depreciation
  ['Odd one', 'Primary', null, null], // 8: group not known
  ['Shiv Lifts', 'Sundry Creditors', null, 2000], // 9
  ['Maintenance', 'Indirect Incomes', null, null], // 10
  [null, null, null, null],
];

const ASOF = { asOf: '2026-09-30' };
const NONE: DetailAnswers = { groups: {}, ledgers: {} };
const LIFT = { asset_type: 'Plant & machinery (pump, generator, lift)', put_to_use: '2020-04-01', acc_dep: 100000 };

test('a v2 workbook is read per group: every group with its head and its ledgers, unknown ones missing', () => {
  const r = parseImportWorkbook(bookV2(V2_ROWS), { flats: FLATS });
  assert.deepEqual(r.problems, []);
  assert.equal(r.version, 2);
  assert.equal(r.asOf, '2026-09-30');
  assert.equal(r.lines.length, 1);
  assert.equal(r.drafts.length, 9);
  assert.deepEqual(r.ledgers, []);
  const c = completeLedgers(r.drafts, NONE, ASOF);
  // one row per group, any case or spacing, in sheet order, recognised or not
  assert.deepEqual(c.groups.map(g => [g.group, g.count, g.auto, g.head]), [
    ['Bank Accounts', 1, 'bank', 'bank'],
    ['Sundry Debtors', 3, 'member', 'member'],
    ['Fixed Assets', 2, 'fixed_asset', 'fixed_asset'],
    ['Primary', 1, null, null],
    ['Sundry Creditors', 1, 'vendor', 'vendor'],
    ['Indirect Incomes', 1, 'income', 'income'],
  ]);
  // per row only member flats and fixed-asset details
  assert.deepEqual(c.details.map(d => [d.row, d.head, d.needs, d.flatChoices]), [
    [4, 'member', ['flat'], []],
    [5, 'member', ['flat'], ['A-102', 'B-101']],
    [6, 'fixed_asset', ['asset_type', 'put_to_use'], []],
  ]);
  assert.deepEqual(c.matched.map(m => [m.row, m.flat, m.chosen, m.exact]), [[3, 'A-101', 'A-101', false]]);
  assert.equal(c.missing, 4); // the Primary group and rows 4, 5, 6
  assert.equal(c.ready, false);
  // complete rows so far; the Primary row waits for its group's head
  assert.deepEqual(c.ledgers.map(l => [l.row, l.head, l.flat, l.opening]), [
    [2, 'bank', null, 80000], [3, 'member', 'A-101', 4000], [7, 'acc_dep', null, -100000], [9, 'vendor', null, -2000], [10, 'income', null, 0],
  ]);
});

test('a head chosen for a group applies to every ledger in it, with the depreciation rule for fixed assets', () => {
  const rows: Cell[][] = [['Pump', 'Plant', 50000, null], ['Dep on pump', 'Plant', null, 10000], ['Bench', 'plant ', null, null], ['Misc', 'Others', 5, null]];
  const { drafts } = parseImportWorkbook(bookV2(rows), { flats: [] });
  const c = completeLedgers(drafts, { groups: { plant: 'fixed_asset', others: 'other_asset' }, ledgers: {} }, ASOF);
  assert.deepEqual(c.groups.map(g => [g.group, g.count, g.auto, g.head]), [['Plant', 3, null, 'fixed_asset'], ['Others', 1, null, 'other_asset']]);
  assert.deepEqual(c.details.map(d => [d.row, d.head, d.needs]), [[2, 'fixed_asset', ['asset_type', 'put_to_use']], [4, 'fixed_asset', ['asset_type']]]);
  assert.deepEqual(c.ledgers.map(l => [l.row, l.head]), [[3, 'acc_dep'], [5, 'other_asset']]);
  // a recognised group can be changed too
  const d = completeLedgers(drafts, { groups: { plant: 'expense', others: 'expense' }, ledgers: {} }, ASOF);
  assert.deepEqual(d.ledgers.map(l => [l.row, l.head]), [[2, 'expense'], [3, 'expense'], [4, 'expense'], [5, 'expense']]);
});

test('the details entered complete the same LedgerRow JSON as v1, keyed by ledger name', () => {
  const { drafts } = parseImportWorkbook(bookV2(V2_ROWS), { flats: FLATS });
  const half = completeLedgers(drafts, {
    groups: { primary: 'member' },
    ledgers: { gupta: { flat: 'A-102' }, b101a102joint: { flat: NOT_A_FLAT }, lift: LIFT },
  }, ASOF);
  // a group picked as Member makes its rows need a flat
  assert.deepEqual(half.details.filter(d => d.needs.length).map(d => [d.row, d.needs]), [[8, ['flat']]]);
  assert.equal(half.missing, 1);

  const done = completeLedgers(drafts, {
    groups: { primary: 'member' },
    ledgers: { gupta: { flat: 'A-102' }, b101a102joint: { flat: NOT_A_FLAT }, lift: LIFT, oddone: { flat: 'B-101' } },
  }, ASOF);
  assert.equal(done.missing, 0);
  assert.equal(done.blocker, null);
  assert.equal(done.ready, true);
  assert.equal(done.ledgers.length, 9);
  const byRow = (n: number) => done.ledgers.find(l => l.row === n);
  assert.deepEqual(byRow(4), { row: 4, name: 'Gupta', head: 'member', flat: 'A-102', asset_type: null, put_to_use: null, acc_dep: 0, opening: 2000 });
  // "Not a flat" keeps it as an ordinary ledger
  assert.deepEqual(byRow(5), { row: 5, name: 'B-101 / A-102 joint', head: 'other_asset', flat: null, asset_type: null, put_to_use: null, acc_dep: 0, opening: -500 });
  assert.deepEqual(byRow(6), { row: 6, name: 'Lift', head: 'fixed_asset', flat: null, ...LIFT, opening: 300000 });
  assert.deepEqual(byRow(8), { row: 8, name: 'Odd one', head: 'member', flat: 'B-101', asset_type: null, put_to_use: null, acc_dep: 0, opening: 0 });
  assert.deepEqual(done.ledgers.map(l => Object.keys(l)), done.ledgers.map(() => ['row', 'name', 'head', 'flat', 'asset_type', 'put_to_use', 'acc_dep', 'opening']));
  assert.deepEqual(done.ledgers.map(l => l.row), [2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('a flat found in the name can be changed or made Not a flat; the answers carry over to a new upload', () => {
  const first = parseImportWorkbook(bookV2(V2_ROWS), { flats: FLATS });
  const answers: DetailAnswers = { groups: { primary: 'other_asset' }, ledgers: { a101sharma: { flat: 'A-102' }, gupta: { flat: 'A-101' }, lift: LIFT } };
  const c = completeLedgers(first.drafts, answers, ASOF);
  assert.deepEqual(c.matched.map(m => [m.row, m.flat, m.chosen]), [[3, 'A-101', 'A-102']]);
  assert.equal(c.ledgers.find(l => l.row === 3)!.flat, 'A-102');
  const notFlat = completeLedgers(first.drafts, { ...answers, ledgers: { ...answers.ledgers, a101sharma: { flat: NOT_A_FLAT } } }, ASOF);
  assert.deepEqual(notFlat.ledgers.find(l => l.row === 3), { row: 3, name: 'A-101 Sharma', head: 'other_asset', flat: null, asset_type: null, put_to_use: null, acc_dep: 0, opening: 4000 });
  // the same answers on a re-upload with rows moved and names re-spaced: matched by group and name, not row
  const moved = parseImportWorkbook(bookV2([V2_ROWS[6], ['a-101  sharma', 'SUNDRY DEBTORS', 4000, null], V2_ROWS[4], ['GUPTA', 'Sundry Debtors', 2000, null]]), { flats: FLATS });
  const again = completeLedgers(moved.drafts, answers, ASOF);
  assert.deepEqual(again.ledgers.map(l => [l.row, l.head, l.flat]), [[2, 'other_asset', null], [3, 'member', 'A-102'], [4, 'fixed_asset', null], [5, 'member', 'A-101']]);
  assert.deepEqual(again.details.map(d => [d.row, d.needs]), [[4, []], [5, []]]);
});

test('fixed-asset details are refused where the database would refuse them', () => {
  assert.equal(importYearStart('2026-09-30'), '2026-04-01');
  assert.equal(importYearStart('2027-03-31'), '2026-04-01');
  assert.equal(importYearStart(null), null);
  const rows: Cell[][] = [['Pump', 'Fixed asset', 50000, null], ['Bench', 'Fixed asset', null, null], ['Acc dep', 'Accumulated depreciation', null, 20000]];
  const { drafts } = parseImportWorkbook(bookV2(rows), { flats: [] });
  const at = (ledgers: DetailAnswers['ledgers']) => completeLedgers(drafts, { groups: {}, ledgers }, ASOF);
  // a zero-opening asset needs no date; accumulated depreciation defaults to 0
  const ok = at({ pump: { asset_type: 'Furniture', put_to_use: '2019-06-01', acc_dep: 20000 }, bench: { asset_type: 'Furniture' } });
  assert.equal(ok.ready, true);
  assert.equal(ok.ledgers.find(l => l.row === 3)!.acc_dep, 0);
  assert.equal(ok.ledgers.find(l => l.row === 3)!.put_to_use, null);
  assert.deepEqual(ok.accDep, { file: 20000, entered: 20000 });

  // a date on or after the year's start, more accumulated depreciation than the cost, a bad amount
  const bad = at({ pump: { asset_type: 'Furniture', put_to_use: '2026-04-01', acc_dep: 60000 }, bench: { asset_type: '', acc_dep: Number.NaN } });
  assert.deepEqual(bad.details.map(d => [d.row, d.needs, d.why]), [
    [2, ['put_to_use', 'acc_dep'], ['The put-to-use date must be on or before 31-Mar-2026', 'Accumulated depreciation cannot be more than the cost (₹50,000.00)']],
    [3, ['asset_type', 'acc_dep'], ['Choose the asset type', 'Accumulated depreciation is not a valid amount']],
  ]);
  const invalid = at({ pump: { asset_type: 'Furniture', put_to_use: '2019-02-30', acc_dep: 20000 }, bench: { asset_type: 'Furniture' } });
  assert.deepEqual(invalid.details[0].why, ['Enter the put-to-use date']);

  // the assets' accumulated depreciation must equal the file's accumulated depreciation row
  const off = at({ pump: { asset_type: 'Furniture', put_to_use: '2019-06-01', acc_dep: 5000 }, bench: { asset_type: 'Furniture' } });
  assert.equal(off.missing, 0);
  assert.deepEqual(off.accDep, { file: 20000, entered: 5000 });
  assert.equal(off.blocker, 'Accumulated depreciation entered on the assets (₹5,000.00) must equal the accumulated depreciation in the file (₹20,000.00)');
  assert.equal(off.ready, false);
});

test('a v2 workbook without the society flats asks every member for its flat; shape problems still name the row', () => {
  const r = parseImportWorkbook(bookV2([['Flat 101', 'Member', 10, null]]));
  assert.deepEqual(completeLedgers(r.drafts).details.map(d => [d.row, d.needs]), [[2, ['flat']]]);

  const bad = parseImportWorkbook(bookV2([[null, 'Member', 10, null], ['X', 'Member', 10, 10], ['Y', 'Bank', 'abc', null]]));
  assert.deepEqual(bad.problems, [
    { sheet: 'Ledgers', row: 2, message: 'Enter the ledger name' },
    { sheet: 'Ledgers', row: 3, message: 'Enter either a debit or a credit, not both' },
    { sheet: 'Ledgers', row: 4, message: 'Opening debit is not a valid amount' },
  ]);

  const head = parseImportWorkbook(bookV2([], ['Ledger name', 'Head', 'Opening debit', 'Opening credit']));
  assert.deepEqual(head.problems, [
    { sheet: 'Ledgers', row: 1, message: 'Column A must be headed "Ledger"' },
    { sheet: 'Ledgers', row: 1, message: 'Column B must be headed "Group"' },
  ]);
});

test('a v1 workbook still parses as before and needs no details', () => {
  const r = parseImportWorkbook(book([['Sharma 101', 'Member', 101, null, null, null, 4000, null]], []), { flats: ['101'] });
  assert.equal(r.version, 1);
  assert.deepEqual(r.drafts, []);
  assert.deepEqual(r.ledgers, [{ row: 2, name: 'Sharma 101', head: 'member', flat: '101', asset_type: null, put_to_use: null, acc_dep: 0, opening: 4000 }]);
  // a v1 file with a group the v1 Head list does not have is still refused, as before
  const head = parseImportWorkbook(book([['X', 'Sundry Debtors', null, null, null, null, 1, null]], []));
  assert.deepEqual(head.problems, [{ sheet: 'Ledgers', row: 2, message: 'Choose a head from the list' }]);
  // another version is not the template
  const other = book([], []);
  other[3] = { name: '_sahvaas', hidden: true, rows: [['template', 'books-import-v3']] };
  assert.equal(parseImportWorkbook(other).problems[0].message, 'This is not the Sahvaas import template: download it again from Sahvaas');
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
  assert.deepEqual(hidden.rows[0], ['template', 'books-import-v2']);
  assert.equal(sheets[1].rows[1][1], 'Fund / Reserve');
  const how = sheets[0].rows.map(r => String(r[0] ?? '')).join(' | ');
  assert.match(how, /Fund \/ Reserve covers share capital and the Income & Expenditure account/);
  for (const k of ['Example 1: a bill', 'Example 2: a receipt', 'Example 3: an expense with TDS', 'Example 4: a vendor bill on credit', 'Example 5: a cash-basis conversion entry']) {
    assert.ok(how.includes(k), k);
  }
  // a Fund / Reserve label must parse back to the fund head
  const r = parseImportWorkbook(sheets.map(s => ({ name: s.name, hidden: !!s.hidden, rows: s.rows })));
  assert.equal(completeLedgers(r.drafts).ledgers[0].head, 'fund');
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

test('the template keeps dates as text and explains groups, the details asked after upload, the year, the trial balance and dates', () => {
  const sheets = buildImportTemplate({ society_name: 'S', ledgers: [], flats: [], vendors: [], asset_types: ['Furniture'] });
  const by = (n: string) => sheets.find(s => s.name === n)!;
  // Transactions Date (A) and the trial balance's As on (B1) are text cells
  assert.deepEqual(by('Transactions').textColumns, [0]);
  assert.equal(by('Transactions').rows[0][0], 'Date');
  assert.deepEqual(by('Trial Balance').textCells, ['B1']);
  assert.equal(by('Trial Balance').rows[0][0], 'As on');

  const how = sheets[0].rows.map(r => String(r[0] ?? '')).join('\n');
  for (const line of [
    /One import covers one financial year/,
    /3\. Ledgers: one row per account: its name, its Group and its opening balance/,
    /a Tally group such as Sundry Debtors, Bank Accounts or Duties & Taxes, or a Sahvaas head from the list/,
    /4\. Flat and asset details are asked after upload/,
    /only the written-down value, enter that value as the cost and 0 as the accumulated depreciation/,
    /Put each member and each vendor on its own row, named as in Ledgers; leave out group totals/,
    /Type dates as DD-MM-YYYY/,
    /with Group "Member"/,
  ]) assert.match(how, line);
  assert.doesNotMatch(how, /Pick the Head from the list|Pick its Asset type/);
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

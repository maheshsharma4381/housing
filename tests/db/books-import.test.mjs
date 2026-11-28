// 046 part 1: the books import draft. The CA uploads the workbook's rows; Sahvaas resolves every
// ledger name to a ledger, flat, vendor or asset type and lists every problem by sheet and row.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, asUser } from './harness.mjs';
import { approveOpening } from './opening-helpers.mjs';
import { makeImportSociety, SAMPLE, copyOf, uploadImport, shiftYear } from './books-import-helpers.mjs';

let db;
let A;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const show = (s, user = s.ca) => val(user, 'SELECT public.books_import($1)', [s.societyId]);
const upload = (s, data) => uploadImport(db, s.ca, s.societyId, data);
const row = (b, name) => b.ledgers.find((l) => l.name === name);

before(async () => {
  db = await createDb();
  A = await makeImportSociety(db, 'a');
});

test("template data lists the society's ledgers, flats, vendors and asset types", async () => {
  const t = await val(A.ca, 'SELECT public.books_import_template_data($1)', [A.societyId]);
  assert.equal(t.society_name, 'Import Heights a');
  assert.deepEqual(t.ledgers.find((l) => l.name === 'Sinking Fund'), { name: 'Sinking Fund', head: 'fund' });
  assert.deepEqual(t.ledgers.find((l) => l.name === 'Accumulated Depreciation'), { name: 'Accumulated Depreciation', head: 'acc_dep' });
  assert.equal(t.ledgers.some((l) => l.name === 'Members Receivable'), false);
  assert.equal(t.ledgers.some((l) => l.name === 'Plant & Machinery'), false, 'asset types are not ledger rows');
  assert.deepEqual(t.flats, ['101', '102', '103']);
  const flat = async (label) => (await db.query('SELECT public.import_flat_unit($1,$2) AS id', [A.societyId, label])).rows[0].id;
  assert.deepEqual([await flat('101'), await flat('Flat 102'), await flat('909'), await flat(null)], [A.u101, A.u102, null, null]);
  assert.deepEqual(t.vendors, ['Shiv Lifts']);
  assert.equal(t.asset_types.length, 6);
});

test('a flat is found by its label, its number when unique, or its wing and number', async () => {
  const G = await makeImportSociety(db, 'g');
  await q(G.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [G.societyId, JSON.stringify([{ wing: 'B', unit_number: '101' }])]);
  const b101 = (await db.query(`SELECT u.id FROM units u JOIN wings w ON w.id = u.wing_id WHERE u.society_id = $1 AND w.name = 'B'`,
    [G.societyId])).rows[0].id;
  const t = await val(G.ca, 'SELECT public.books_import_template_data($1)', [G.societyId]);
  assert.deepEqual(t.flats, ['A-101', '102', '103', 'B-101']);
  const flat = async (label) => (await db.query('SELECT public.import_flat_unit($1,$2) AS id', [G.societyId, label])).rows[0].id;
  assert.deepEqual([await flat('101'), await flat('A-101'), await flat('b 101'), await flat('Flat B-101'), await flat('102')],
    [null, G.u101, b101, b101, G.u102]);

  // the Ledgers rows resolve from the same index
  const d = copyOf();
  d.ledgers.push({ ...d.ledgers.find((l) => l.name === 'Om Electricals'), row: d.ledgers.length + 2, name: 'Rao B-101', head: 'member', flat: 'B-101' });
  await upload(G, d);
  const b = await show(G);
  assert.deepEqual(b.problems, [{ sheet: 'Ledgers', row: row(d, 'Sharma 101').row, message: 'Flat "101" is not in Sahvaas' }]);
  assert.deepEqual([row(b, 'Rao B-101').action, row(b, 'Rao B-101').sahvaas_name], ['match', 'Flat B-101']);
});

test('a society with 600 flats resolves 600 Member rows', async () => {
  const H = await makeImportSociety(db, 'h');
  const numbers = Array.from({ length: 600 }, (_, i) => String(1001 + i));
  await q(H.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [H.societyId, JSON.stringify(numbers.map((n) => ({ unit_number: n })))]);
  const d = copyOf();
  for (const n of numbers) {
    d.ledgers.push({ row: d.ledgers.length + 2, name: `Member ${n}`, head: 'member', flat: n, asset_type: null, put_to_use: null, acc_dep: 0, opening: 0 });
  }
  await upload(H, d);
  const b = await show(H);
  assert.deepEqual(b.problems, []);
  const members = b.ledgers.filter((l) => l.name.startsWith('Member '));
  assert.equal(members.length, 600);
  assert.deepEqual(members.filter((l) => l.action !== 'match' || l.sahvaas_name !== `Flat ${l.name.slice(7)}`), []);
});

test('only the CA or accountant uploads', async () => {
  await assert.rejects(uploadImport(db, A.treasurer, A.societyId, SAMPLE), /Only the society's CA or accountant can prepare the import/);
  const today = new Date().toISOString().slice(0, 10);
  await assert.rejects(upload(A, { ...copyOf(), asOf: today }), /The cut-off date must be before today/);
  assert.equal((await show(A)).status, 'none');
});

test('the sample uploads with no problems and resolves names', async () => {
  await upload(A, SAMPLE);
  const b = await show(A);
  assert.deepEqual([b.status, b.as_of, b.fy_start], ['draft', '2026-09-30', '2026-04-01']);
  assert.deepEqual(b.problems, []);
  assert.equal(b.problem_count, 0);
  assert.deepEqual([row(b, 'Sinking Fund').action, row(b, 'Sinking Fund').code], ['match', '3000']);
  assert.equal(row(b, 'Lift AMC').action, 'create');
  assert.deepEqual([row(b, 'HDFC Bank').action, row(b, 'HDFC Bank').head], ['create', 'bank']);
  assert.equal(row(b, 'Shiv Lifts').action, 'match');
  assert.equal(row(b, 'Om Electricals').action, 'create');
  assert.deepEqual([row(b, 'Sharma 101').action, row(b, 'Sharma 101').sahvaas_name], ['match', 'Flat 101']);
  assert.deepEqual([row(b, 'Lift').action, row(b, 'Lift').code], ['match', '1500']);
  assert.deepEqual([row(b, 'Accumulated Depreciation').action, row(b, 'Accumulated Depreciation').code], ['match', '1590']);
  assert.deepEqual(b.counts, { ledgers: 14, new_ledgers: 3, new_vendors: 1, assets: 2, vouchers: 7, lines: 17 });
});

test('the sample a year earlier, cut off on 31 March, uploads cleanly too', async () => {
  const F = await makeImportSociety(db, 'f');
  const earlier = shiftYear(SAMPLE, -1);
  assert.deepEqual([earlier.asOf, earlier.lines[0].date, SAMPLE.lines[0].date], ['2026-03-31', '2025-05-01', '2026-05-01']);
  await upload(F, earlier);
  const b = await show(F);
  assert.deepEqual([b.fy_start, b.problems, b.counts.vouchers], ['2025-04-01', [], 7]);
});

test('the same voucher number in two types on one day is two vouchers', async () => {
  const d = copyOf();
  const next = d.lines.length + 2;
  d.lines.push(
    { row: next, date: '2026-05-01', voucher_type: 'Receipt', voucher_no: '1', ledger: 'HDFC Bank', amount: 100, narration: null, reference: null },
    { row: next + 1, date: '2026-05-01', voucher_type: 'Receipt', voucher_no: '1', ledger: 'Sharma 101', amount: -100, narration: null, reference: null },
    { row: next + 2, date: '2026-05-01', voucher_type: 'Payment', voucher_no: '1', ledger: 'Security Charges', amount: 100, narration: null, reference: null },
    { row: next + 3, date: '2026-05-01', voucher_type: 'Payment', voucher_no: '1', ledger: 'HDFC Bank', amount: -100, narration: null, reference: null },
  );
  await upload(A, d);
  const b = await show(A);
  assert.deepEqual(b.problems, []);
  assert.equal(b.counts.vouchers, 9);

  // each is checked on its own: Receipt 1 short by 50 and Payment 1 over by 50 would hide each other in one voucher
  d.lines[d.lines.length - 4].amount = 150;
  d.lines[d.lines.length - 1].amount = -150;
  await upload(A, d);
  assert.deepEqual((await show(A)).problems, [
    { sheet: 'Transactions', row: next, message: 'Voucher Receipt 1 of 01-May-2026 does not balance: debits and credits differ by ₹50.00' },
    { sheet: 'Transactions', row: next + 2, message: 'Voucher Payment 1 of 01-May-2026 does not balance: debits and credits differ by ₹50.00' },
  ]);
});

test('problems name the sheet and row', async () => {
  const problemsOf = async (change) => {
    const d = copyOf();
    change(d);
    await upload(A, d);
    return (await show(A)).problems;
  };
  const line = (d, no, name) => d.lines.find((l) => l.voucher_no === no && l.ledger === name);
  const ledgerRow = (name) => SAMPLE.ledgers.find((l) => l.name === name).row;
  const lineRow = (no, name) => line(SAMPLE, no, name).row;

  assert.deepEqual(await problemsOf((d) => { line(d, 'J-2', 'Lift').amount = 51000; }), [{ sheet: 'Transactions', row: lineRow('J-2', 'Lift'),
    message: 'Voucher Journal J-2 of 15-Aug-2026 does not balance: debits and credits differ by ₹1,000.00' }]);

  assert.deepEqual(await problemsOf((d) => { for (const l of d.lines.filter((x) => x.voucher_no === 'P-3')) l.date = '2026-03-01'; }),
    ['Security Charges', 'HDFC Bank'].map((name) => ({ sheet: 'Transactions', row: lineRow('P-3', name),
      message: 'Date must be between 01-Apr-2026 and 30-Sep-2026' })));

  assert.deepEqual(await problemsOf((d) => { line(d, 'P-3', 'Security Charges').ledger = 'Repairs'; }),
    [{ sheet: 'Transactions', row: lineRow('P-3', 'Security Charges'), message: 'Ledger "Repairs" is not in the Ledgers sheet' }]);

  assert.deepEqual(await problemsOf((d) => { d.ledgers.find((l) => l.name === 'Sharma 101').flat = '909'; }),
    [{ sheet: 'Ledgers', row: ledgerRow('Sharma 101'), message: 'Flat "909" is not in Sahvaas' }]);

  assert.deepEqual(await problemsOf((d) => { d.ledgers.find((l) => l.name === 'Sinking Fund').head = 'income'; }),
    [{ sheet: 'Ledgers', row: ledgerRow('Sinking Fund'),
      message: '"Sinking Fund" is already a Capital & Funds ledger in Sahvaas: choose that head, or map it to another ledger' }]);

  const next = SAMPLE.lines.length + 2;
  assert.deepEqual(await problemsOf((d) => d.lines.push(
    { row: next, date: '2026-09-01', voucher_type: 'Journal', voucher_no: 'J-3', ledger: 'HDFC Bank', amount: 1000, narration: 'Lift scrap sold', reference: null },
    { row: next + 1, date: '2026-09-01', voucher_type: 'Journal', voucher_no: 'J-3', ledger: 'Lift', amount: -1000, narration: 'Lift scrap sold', reference: null },
  )), [{ sheet: 'Transactions', row: next + 1, message: 'Record depreciation or a sale in the asset register after go-live' }]);

  assert.deepEqual(await problemsOf((d) => { d.ledgers.find((l) => l.name === 'HDFC Bank').opening = 80500; }),
    [{ sheet: 'File', row: null, message: 'The opening balances do not balance: debits and credits differ by ₹500.00' }]);
});

test('mapping a ledger to an existing one survives a re-upload', async () => {
  const id = await upload(A, SAMPLE);
  const mapped = await val(A.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'liftamc', '5000']);
  assert.deepEqual([row(mapped, 'Lift AMC').action, row(mapped, 'Lift AMC').code], ['match', '5000']);

  assert.equal(await upload(A, SAMPLE), id, 'the same draft');
  const again = await show(A);
  assert.deepEqual([row(again, 'Lift AMC').action, row(again, 'Lift AMC').code], ['match', '5000']);
  assert.equal(again.counts.lines, SAMPLE.lines.length);

  const cleared = await val(A.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'liftamc', null]);
  assert.equal(row(cleared, 'Lift AMC').action, 'create');
});

test('the society state is checked', async () => {
  const B = await makeImportSociety(db, 'b');
  await db.query(`SELECT public.post_journal($1,'2026-09-15','test.entry',gen_random_uuid(),'Bank charges',$2)`,
    [B.societyId, JSON.stringify([{ code: '5900', amount: 100 }, { code: '1000', amount: -100 }])]);
  await upload(B, SAMPLE);
  assert.deepEqual((await show(B)).problems, [{ sheet: 'File', row: null,
    message: 'Sahvaas already has entries dated on or before 30-Sep-2026: choose an earlier cut-off date' }]);

  const C = await makeImportSociety(db, 'c');
  await approveOpening(db, { societyId: C.societyId, ca: C.ca, approver: C.treasurer,
    audited: [{ code: '1000', amount: 1000, side: 'assets' }, { code: '3000', amount: -1000, side: 'liabilities' }] });
  await upload(C, SAMPLE);
  assert.ok((await show(C)).problems.some((p) => p.sheet === 'File' && p.message === 'Opening balances are already in the books for this society'));
});

test('the other ledger and file problems', async () => {
  const D = await makeImportSociety(db, 'd');
  await db.query(`INSERT INTO vendors (society_id, name, phone) VALUES ($1,'Om Electricals','1'),($1,'OM ELECTRICALS','2')`, [D.societyId]);
  await db.query(`INSERT INTO financial_year_locks (society_id, fy_end) VALUES ($1,'2026-03-31')`, [D.societyId]);
  const d = copyOf();
  const add = (name, head, extra) => d.ledgers.push({ row: d.ledgers.length + 2, name, head, flat: null, asset_type: null, put_to_use: null,
    acc_dep: 0, opening: 0, ...extra });
  add('HDFC-Bank', 'bank');
  add('Pump', 'fixed_asset', { asset_type: 'Rockets', put_to_use: '2020-04-01', opening: 100 });
  add('Gate', 'fixed_asset', { asset_type: 'Furniture & fixtures', put_to_use: '2020-04-01', acc_dep: 500, opening: 400 });
  add('Generator', 'fixed_asset', { asset_type: 'Electrical installations', put_to_use: '2026-04-01', opening: 100 });
  add('Other Income', 'income', { opening: -600 });
  const id = await upload(D, d);
  const b = await show(D);
  const at = (name) => d.ledgers.find((l) => l.name === name).row;
  assert.deepEqual(b.problems, [
    { sheet: 'File', row: null, message: 'The books up to 31-Mar-2026 are locked' },
    { sheet: 'File', row: null, message: 'Accumulated depreciation openings (₹1,00,000.00) do not equal the Accumulated depreciation column (₹1,00,500.00)' },
    { sheet: 'Ledgers', row: at('Om Electricals'), message: 'Two vendors in Sahvaas are named "Om Electricals"' },
    { sheet: 'Ledgers', row: at('HDFC-Bank'), message: 'Two ledgers are named "HDFC-Bank"' },
    { sheet: 'Ledgers', row: at('Pump'), message: 'Choose an asset type from the list' },
    { sheet: 'Ledgers', row: at('Gate'), message: "A fixed asset's opening is its cost, a debit at least its accumulated depreciation" },
    { sheet: 'Ledgers', row: at('Generator'), message: 'Enter the put-to-use date (on or before 31-Mar-2026)' },
    { sheet: 'Ledgers', row: at('Other Income'), message: 'Income and expense ledgers have no opening balance' },
  ]);
  assert.equal(b.problem_count, 8);
  assert.deepEqual((await db.query('SELECT public.book_import_problems($1) AS p', [id])).rows[0].p, b.problems);
  assert.deepEqual([row(b, 'Generator').action, row(b, 'Generator').code], ['problem', '1510']);
});

test('uploads are limited', async () => {
  const id = await upload(A, SAMPLE);
  const many = Array.from({ length: 5001 }, (_, i) => ({ row: i + 2, date: '2026-05-01', voucher_type: 'Journal', voucher_no: `X-${i}`,
    ledger: 'HDFC Bank', amount: 1, narration: null, reference: null }));
  await assert.rejects(q(A.ca, 'SELECT public.add_books_import_lines($1,$2)', [id, JSON.stringify(many)]), /Send at most 5,000 lines at a time/);
  assert.equal((await show(A)).counts.lines, SAMPLE.lines.length);

  // fill the draft to 50,000 lines; one more is refused
  await db.query(`INSERT INTO book_import_lines (import_id, row_no, entry_date, voucher_no, ledger_name, norm, amount)
    SELECT $1, g, '2026-05-01', 'X', 'HDFC Bank', 'hdfcbank', 0 FROM generate_series(1000, 50981) g`, [id]);
  const one = (r) => JSON.stringify([{ ...many[0], row: r }]);
  assert.equal(await val(A.ca, 'SELECT public.add_books_import_lines($1,$2)', [id, one(60000)]), 50000);
  await assert.rejects(q(A.ca, 'SELECT public.add_books_import_lines($1,$2)', [id, one(60001)]), /An import holds at most 50,000 lines/);
  await upload(A, SAMPLE);
  assert.equal((await show(A)).counts.lines, SAMPLE.lines.length, 'a new upload removes the old lines');
});

test('a submitted or approved import is not changed by an upload', async () => {
  const E = await makeImportSociety(db, 'e');
  const id = await upload(E, SAMPLE);
  for (const [status, message] of [['submitted', /The import is waiting for the committee: withdraw it to make changes/],
    ['approved', /The import is already approved: correct a voucher instead/]]) {
    await db.query('UPDATE book_imports SET status = $2 WHERE id = $1', [id, status]);
    await assert.rejects(upload(E, SAMPLE), message);
    await assert.rejects(q(E.ca, 'SELECT public.add_books_import_lines($1,$2)', [id, JSON.stringify([])]), message);
    await assert.rejects(q(E.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'liftamc', '5000']), message);
  }
});

test('the draft is read by the committee and the CA, and written only through the functions', async () => {
  assert.equal((await q(A.treasurer, 'SELECT id FROM book_imports WHERE society_id = $1', [A.societyId])).length, 1);
  assert.equal((await q(A.treasurer, 'SELECT count(*)::int n FROM book_import_lines')).at(0).n, SAMPLE.lines.length);
  assert.equal((await q(A.r101, 'SELECT id FROM book_imports WHERE society_id = $1', [A.societyId])).length, 0);
  assert.equal((await q(A.r101, 'SELECT count(*)::int n FROM book_import_ledgers')).at(0).n, 0);
  await assert.rejects(show(A, A.r101), /do not have access/);
  await assert.rejects(q(A.ca, `UPDATE book_imports SET status = 'approved' WHERE society_id = $1`, [A.societyId]), /permission denied/);
  await assert.rejects(q(A.ca, 'DELETE FROM book_import_lines'), /permission denied/);
});

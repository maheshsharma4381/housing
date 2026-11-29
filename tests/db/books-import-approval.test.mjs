// 046 part 3: the committee approves a submitted books import. In one transaction Sahvaas creates the ledgers,
// vendors and register assets, posts the opening and every voucher as journals (plus any round-off), turns each
// flat's and vendor's balance on the cut-off date into the app's payable items (go-live) and fills last year's
// balance sheet column. Reject sends the draft back with a reason.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, asUser } from './harness.mjs';
import { makeImportSociety, SAMPLE, copyOf, uploadImport, submitImport, approveImport, shiftYear, lockProbe } from './books-import-helpers.mjs';

let db;
let tags = 0;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const society = async () => {
  const tag = `ap${++tags}`;
  return { ...(await makeImportSociety(db, tag)), name: `Import Heights ${tag}` };
};
const approve = (s, data = SAMPLE, approver = s.secretary) => approveImport(db, s.ca, approver, s.societyId, data);
const decide = (s, user, yes, note = null) => q(user, 'SELECT public.decide_books_import($1,$2,$3)', [s.societyId, yes, note]);
const show = (s) => val(s.ca, 'SELECT public.books_import($1)', [s.societyId]);
const pickMatch = (b) => [b.match.can_submit, b.match.blocker];
const groupId = async (s, key) =>
  (await db.query('SELECT id FROM account_groups WHERE society_id = $1 AND system_key = $2', [s.societyId, key])).rows[0].id;
const importId = async (s) => (await db.query(`SELECT id FROM book_imports WHERE society_id = $1 AND status <> 'undone'`, [s.societyId])).rows[0].id;
const tbRow = (d, name) => d.tb.find((r) => r.name === name);
const ledgerRow = (d, name) => d.ledgers.find((l) => l.name === name);

/** The trial balance on a date, debit positive, by ledger name and by code */
async function trialBalance(s, asOf = '2026-09-30') {
  const rows = await q(s.secretary, 'SELECT code, name, debit - credit AS amount FROM public.trial_balance($1,$2)', [s.societyId, asOf]);
  return { byName: Object.fromEntries(rows.map((r) => [r.name, Number(r.amount)])), byCode: Object.fromEntries(rows.map((r) => [r.code, Number(r.amount)])) };
}

const parties = (s, kind, asOf = '2026-09-30') => val(s.secretary, 'SELECT public.party_balances($1,$2,$3)', [s.societyId, kind, asOf]);
const partyBalance = (p, name) => Number(p.parties.find((x) => x.name === name).balance);

/** A flat's dues in the app: its open bills less its unused advances */
async function appDues(unitId) {
  const r = await db.query(`SELECT
      coalesce((SELECT sum(balance_due) FROM bills WHERE unit_id = $1 AND status IN ('issued', 'partially_paid', 'overdue')), 0)
    - coalesce((SELECT sum(remaining) FROM opening_advances WHERE unit_id = $1), 0) AS dues`, [unitId]);
  return Number(r.rows[0].dues);
}

before(async () => {
  db = await createDb();
});

test('approval posts the old books exactly', async () => {
  const s = await society();
  const b = await approve(s);
  assert.equal(b.status, 'approved');
  assert.ok(b.decided_at);

  const { byName, byCode } = await trialBalance(s);
  assert.equal(byName['HDFC Bank'], 18000);
  assert.equal(byCode['3000'], -60400);
  assert.equal(byCode['1500'], 350000);
  assert.equal(byCode['1590'], -100000);
  assert.equal(byCode['1200'], 5000);
  // every old trial balance row is what Sahvaas now shows (old rows on one target added)
  assert.deepEqual([byName['Income & Expenditure Account'], byCode['4000'], byName['Lift AMC'], byCode['2200'], byCode['2000']],
    [-217000, -3600, 10000, -1000, -8000]);

  const flats = await parties(s, 'flat');
  assert.deepEqual([partyBalance(flats, 'Flat 101'), partyBalance(flats, 'Flat 102'), partyBalance(flats, 'Flat 103')], [4000, 1000, 0]);
  const vendors = await parties(s, 'vendor');
  // party_balances shows a vendor credit-positive: what the society owes them
  assert.deepEqual([partyBalance(vendors, 'Shiv Lifts'), partyBalance(vendors, 'Om Electricals')], [8000, 0]);

  // the vendor the import named for the first time is created with its name only
  const om = (await db.query(`SELECT phone FROM vendors WHERE society_id = $1 AND name = 'Om Electricals'`, [s.societyId])).rows;
  assert.deepEqual(om, [{ phone: '' }]);
  const created = (await db.query(`SELECT new_value FROM audit_logs WHERE society_id = $1 AND action = 'chart.ledger_created'`,
    [s.societyId])).rows.map((r) => [r.new_value.name, r.new_value.source]).sort();
  assert.deepEqual(created, [['HDFC Bank', 'import'], ['Income & Expenditure Account', 'import'], ['Lift AMC', 'import']]);
});

test('every imported journal balances and carries the old voucher', async () => {
  const s = await society();
  await approve(s);
  const journals = (await db.query(`SELECT j.id, j.reference_event_type AS type, j.reference_event_id AS event, j.entry_date::text AS date,
      j.narration, coalesce(sum(l.amount), 0)::numeric AS total, count(l.id)::int AS lines
    FROM journal_entries j LEFT JOIN ledger_entries l ON l.journal_entry_id = j.id
    WHERE j.society_id = $1 AND j.reference_event_type LIKE 'import.%'
    GROUP BY j.id ORDER BY j.entry_number`, [s.societyId])).rows;
  assert.equal(journals.length, 9);
  assert.deepEqual(journals.map((j) => j.type), ['import.opening', ...Array(7).fill('import.voucher'), 'import.asset_netting']);
  assert.deepEqual(journals.filter((j) => Number(j.total) !== 0 || j.lines < 2), []);
  assert.deepEqual(journals.map((j) => j.date),
    ['2026-03-31', '2026-05-01', '2026-05-01', '2026-05-08', '2026-06-10', '2026-06-20', '2026-07-01', '2026-08-15', '2026-10-01']);

  const r1 = journals.find((j) => j.narration.startsWith('Imported Receipt R-1'));
  assert.equal(r1.narration, 'Imported Receipt R-1: Maintenance received');
  const r1Lines = (await db.query(`SELECT l.narration, l.party_key FROM ledger_entries l WHERE l.journal_entry_id = $1 ORDER BY l.amount`,
    [r1.id])).rows;
  assert.deepEqual(r1Lines, [{ narration: 'Maintenance received', party_key: s.u101 }, { narration: 'Maintenance received', party_key: null }]);

  // each journal is one voucher of the import, the opening included
  const vouchers = (await db.query(`SELECT id, voucher_key, voucher_type, voucher_no, entry_date::text AS date, journal_entry_id, status
    FROM book_import_vouchers WHERE import_id = $1`, [await importId(s)])).rows;
  assert.equal(vouchers.length, 8);
  assert.deepEqual(vouchers.filter((v) => v.status !== 'posted'), []);
  const opening = vouchers.find((v) => v.voucher_key === 'opening');
  assert.deepEqual([opening.voucher_type, opening.voucher_no, opening.date], ['Opening', null, '2026-03-31']);
  const voucherJournals = journals.filter((j) => j.type !== 'import.asset_netting');
  assert.deepEqual(voucherJournals.map((j) => [j.id, j.event]).sort(), vouchers.map((v) => [v.journal_entry_id, v.id]).sort());
});

test('go-live turns balances into payable items', async () => {
  const s = await society();
  const before = new Set((await db.query('SELECT id FROM notifications')).rows.map((r) => r.id));
  const submitted = await submitImport(db, s.ca, s.societyId);
  assert.deepEqual(submitted.totals, { flat_dues: 5000, flat_advances: 0, vendor_payables: 8000, round_off: 0 });
  await decide(s, s.secretary, true);

  const bills = (await db.query(`SELECT unit_id, user_id, bill_number, bill_date::text AS date, total_amount, balance_due, status
    FROM bills WHERE society_id = $1 AND is_opening_balance ORDER BY bill_number`, [s.societyId])).rows;
  assert.deepEqual(bills.map((b) => [b.unit_id, b.user_id, b.bill_number, b.date, Number(b.total_amount), Number(b.balance_due), b.status]), [
    [s.u101, s.r101, 'OB-0001', '2026-10-01', 4000, 4000, 'issued'],
    [s.u102, s.r102, 'OB-0002', '2026-10-01', 1000, 1000, 'issued'],
  ]);
  const item = (await db.query(`SELECT i.description FROM bill_items i JOIN bills b ON b.id = i.bill_id WHERE b.unit_id = $1 AND b.is_opening_balance`,
    [s.u101])).rows;
  assert.deepEqual(item, [{ description: 'Opening balance (dues as on 30-Sep-2026)' }]);
  const cycle = (await db.query(`SELECT c.cycle_name, c.book_import_id FROM billing_cycles c JOIN bills b ON b.cycle_id = c.id
    WHERE b.unit_id = $1 AND b.is_opening_balance`, [s.u101])).rows[0];
  assert.deepEqual(cycle, { cycle_name: 'Opening balance (dues)', book_import_id: await importId(s) });

  const payables = (await db.query(`SELECT vendor_id, status, subtotal, title, invoice_number, book_import_id FROM expenses
    WHERE society_id = $1 AND is_opening_balance`, [s.societyId])).rows;
  assert.deepEqual(payables.map((e) => [e.vendor_id, e.status, Number(e.subtotal), e.title, e.invoice_number, e.book_import_id]),
    [[s.vendor, 'approved', 8000, 'Opening balance (payable as on 30-Sep-2026)', 'OB-0001', await importId(s)]]);
  const accrual = await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1 AND reference_event_type LIKE 'expense.%'`,
    [s.societyId]);
  assert.equal(accrual.rows[0].n, 0, 'the opening journal already holds the payable');

  // every flat's dues in the app equal its ledger
  const flats = await parties(s, 'flat', '2999-12-31');
  for (const [unit, name] of [[s.u101, 'Flat 101'], [s.u102, 'Flat 102'], [s.u103, 'Flat 103']]) {
    assert.equal(await appDues(unit), partyBalance(flats, name), name);
  }

  // imported rows create no notifications to residents, no payments; the preparer hears of the approval
  const created = (await db.query('SELECT id, user_id, kind, title FROM notifications')).rows.filter((n) => !before.has(n.id));
  assert.deepEqual(created.filter((n) => n.kind !== 'books_import'), []);
  assert.deepEqual(created.map((n) => [n.user_id, n.title]), [[s.ca, `Books import approved for ${s.name}`]]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM payments WHERE society_id = $1', [s.societyId])).rows[0].n, 0);

  const audit = (await db.query(`SELECT action FROM audit_logs WHERE entity_type = 'books_import' AND entity_id = $1 AND action = 'books_import.approved'`,
    [await importId(s)])).rows;
  assert.equal(audit.length, 1);
});

test("a flat's advance meets the app's own bills after go-live", async () => {
  const s = await society();
  const d = copyOf();
  ledgerRow(d, 'Patil 102').opening = -3000;
  ledgerRow(d, 'Income & Expenditure Account').opening = -215000;
  tbRow(d, 'Income & Expenditure Account').amount = -215000;
  tbRow(d, 'Patil 102').amount = -1000;

  // the society is already billing on Sahvaas: flat 102's October bill, before the import is approved
  const bill = await db.transaction(async (tx) => {
    const cycle = (await tx.query(`INSERT INTO billing_cycles (society_id, cycle_name, period_start, period_end, due_date, status)
      VALUES ($1,'October 2026','2026-10-01','2026-10-31','2026-10-15','published') RETURNING id`, [s.societyId])).rows[0].id;
    const id = (await tx.query(`INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
        subtotal_amount, total_amount, amount_paid, balance_due, status)
      VALUES ($1,$2,$3,$4,'MB-0001','2026-10-05','2026-10-15',1000,1000,0,1000,'issued') RETURNING id`,
    [s.societyId, cycle, s.u102, s.r102])).rows[0].id;
    await tx.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
      VALUES ($1,'Maintenance',1,1000,1000,1000)`, [id]);
    return id;
  });

  const submitted = await submitImport(db, s.ca, s.societyId, d);
  assert.deepEqual(submitted.totals, { flat_dues: 4000, flat_advances: 1000, vendor_payables: 8000, round_off: 0 });
  await decide(s, s.secretary, true);

  const b = (await db.query('SELECT status, balance_due FROM bills WHERE id = $1', [bill])).rows[0];
  assert.deepEqual([b.status, Number(b.balance_due)], ['paid', 0]);
  const adv = (await db.query('SELECT amount, remaining, as_of::text AS as_of, book_import_id FROM opening_advances WHERE unit_id = $1', [s.u102])).rows;
  assert.deepEqual(adv.map((a) => [Number(a.amount), Number(a.remaining), a.as_of, a.book_import_id]), [[1000, 0, '2026-10-01', await importId(s)]]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bills WHERE unit_id = $1 AND is_opening_balance', [s.u102])).rows[0].n, 0);

  const moved = (await db.query(`SELECT j.entry_date::text AS date, l.amount, a.code, l.party_key FROM journal_entries j
    JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
    WHERE j.society_id = $1 AND j.reference_event_type = 'import.advance_moved' ORDER BY a.code`, [s.societyId])).rows;
  assert.deepEqual(moved.map((m) => [m.date, m.code, Number(m.amount), m.party_key]),
    [['2026-10-01', '1200', 1000, s.u102], ['2026-10-01', '2300', -1000, s.u102]]);
  const applied = await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1 AND reference_event_type = 'opening_advance.applied'`,
    [s.societyId]);
  assert.equal(applied.rows[0].n, 1);

  // flat 102's ledger (its 1200 and 2300 party lines) is nil, and so are its dues in the app
  const flats = await parties(s, 'flat', '2999-12-31');
  const f102 = flats.parties.find((p) => p.name === 'Flat 102');
  assert.deepEqual([Number(f102.dues), Number(f102.advance)], [0, 0]);
  assert.equal(await appDues(s.u102), 0);
  assert.equal(await appDues(s.u101), partyBalance(flats, 'Flat 101'));
  assert.equal(flats.parties.reduce((t, p) => t + Number(p.dues), 0), Number(flats.control.dues));
  assert.equal(flats.parties.reduce((t, p) => t + Number(p.advance), 0), Number(flats.control.advance));
});

test('the register agrees with the ledgers', async () => {
  const s = await society();
  await approve(s);
  const assets = (await db.query(`SELECT name, account_code, cost, opening_wdv, opening_as_of::text AS as_of, put_to_use_date::text AS put_to_use, dep_rate, status
    FROM fixed_assets WHERE book_import_id = $1 ORDER BY cost DESC`, [await importId(s)])).rows;
  assert.deepEqual(assets.map((a) => [a.name, a.account_code, Number(a.cost), a.opening_wdv === null ? null : Number(a.opening_wdv), a.as_of, a.put_to_use, a.status]), [
    ['Lift', '1500', 300000, 200000, '2026-03-31', '2020-04-01', 'active'],
    ['Lift (Journal J-2)', '1500', 50000, null, null, '2026-08-15', 'active'],
  ]);
  const rate = Number((await db.query(`SELECT public.asset_dep_rate($1,'1500') AS r`, [s.societyId])).rows[0].r);
  assert.deepEqual(assets.map((a) => Number(a.dep_rate)), [rate, rate]);

  const reg = (await db.query(`SELECT sum(cost) FILTER (WHERE account_code = '1500') AS cost, sum(cost - opening_wdv) AS dep
    FROM fixed_assets WHERE society_id = $1 AND status = 'active'`, [s.societyId])).rows[0];
  const { byCode } = await trialBalance(s);
  assert.equal(Number(reg.cost), byCode['1500']);
  assert.equal(Number(reg.dep), -byCode['1590']);
});

test('imported opening assets are held at their written-down value from go-live', async () => {
  const s = await society();
  await approve(s);
  // on D the asset ledgers still match the old books
  const onD = (await trialBalance(s)).byCode;
  assert.deepEqual([onD['1500'], onD['1590']], [350000, -100000]);
  // from go-live the opening Lift is at its written-down value (2,00,000, plus the 50,000 bought in the year) and 1590 is nil
  const live = (await trialBalance(s, '2026-10-01')).byCode;
  assert.deepEqual([live['1500'], live['1590'] ?? 0], [250000, 0]);
  const netting = (await db.query(`SELECT j.entry_date::text AS date, j.reference_event_id AS event, a.code, l.amount
    FROM journal_entries j JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
    WHERE j.society_id = $1 AND j.reference_event_type = 'import.asset_netting' ORDER BY a.code`, [s.societyId])).rows;
  assert.deepEqual(netting.map((n) => [n.date, n.event, n.code, Number(n.amount)]),
    [['2026-10-01', await importId(s), '1500', -100000], ['2026-10-01', await importId(s), '1590', 100000]]);

  // so the register's own rules hold: disposing of the opening Lift for nothing takes its written-down value off 1500
  const lift = (await db.query(`SELECT id FROM fixed_assets WHERE society_id = $1 AND name = 'Lift'`, [s.societyId])).rows[0].id;
  await q(s.secretary, `SELECT public.dispose_asset($1,current_date,0,'bank','Scrapped')`, [lift]);
  const after = (await trialBalance(s, '2999-12-31')).byCode;
  assert.deepEqual([after['1500'], after['1590'] ?? 0], [50000, 0]);

  // no accumulated depreciation, no netting
  const t = await society();
  const d = copyOf();
  ledgerRow(d, 'Lift').acc_dep = 0;
  ledgerRow(d, 'Accumulated Depreciation').opening = 0;
  ledgerRow(d, 'Income & Expenditure Account').opening = -317000;
  tbRow(d, 'Income & Expenditure Account').amount = -317000;
  d.tb = d.tb.filter((r) => r.name !== 'Accumulated Depreciation');
  await approve(t, d);
  const none = await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1 AND reference_event_type = 'import.asset_netting'`,
    [t.societyId]);
  assert.equal(none.rows[0].n, 0);
  assert.equal((await trialBalance(t, '2026-10-01')).byCode['1500'], 350000);
});

test('a rounding difference posts one round-off', async () => {
  const s = await society();
  const d = copyOf();
  tbRow(d, 'Maintenance Charges').amount = -3600.40;
  const submitted = await submitImport(db, s.ca, s.societyId, d);
  assert.equal(submitted.totals.round_off, 0.4);
  await decide(s, s.secretary, true);

  const { byName, byCode } = await trialBalance(s);
  assert.equal(byCode['4000'], -3600.40);
  assert.equal(byName['Round Off'], 0.40);
  const ro = (await db.query(`SELECT a.is_active, public.account_group_key(a.group_id) AS gkey FROM accounts a
    WHERE a.society_id = $1 AND a.name = 'Round Off'`, [s.societyId])).rows;
  assert.deepEqual(ro, [{ is_active: true, gkey: 'expenses' }]);
  const j = (await db.query(`SELECT entry_date::text AS date, reference_event_id FROM journal_entries
    WHERE society_id = $1 AND reference_event_type = 'import.round_off'`, [s.societyId])).rows;
  assert.deepEqual(j, [{ date: '2026-09-30', reference_event_id: await importId(s) }]);
});

test("last year's balance sheet column is filled", async () => {
  const s = await society();
  await approve(s);
  const rows = (await db.query(`SELECT account_code, amount FROM prior_year_balances WHERE society_id = $1 AND fy_end = '2026-03-31'`,
    [s.societyId])).rows;
  const byCode = Object.fromEntries(rows.map((r) => [r.account_code, Number(r.amount)]));
  assert.equal(byCode['3000'], -60000);
  assert.equal(byCode['1200'], 4000);
  // the asset type at its written-down value, and no accumulated depreciation line (as go-live holds them)
  assert.deepEqual([byCode['2300'], byCode['2000'], byCode['1500'], byCode['1590'], byCode['1100']], [-1000, -8000, 200000, undefined, 2000]);
  assert.equal(rows.reduce((t, r) => t + Number(r.amount), 0), 0);

  // figures the committee already saved are kept
  const t = await society();
  await q(t.secretary, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`,
    [t.societyId, JSON.stringify([{ code: '1100', amount: 5 }, { code: '3000', amount: -5 }])]);
  await approve(t);
  const kept = (await db.query(`SELECT account_code, amount FROM prior_year_balances WHERE society_id = $1 ORDER BY account_code`, [t.societyId])).rows;
  assert.deepEqual(kept.map((r) => [r.account_code, Number(r.amount)]), [['1100', 5], ['3000', -5]]);
});

test('the submitter cannot approve; a reason is needed to reject', async () => {
  const s = await society();
  await submitImport(db, s.ca, s.societyId);
  await assert.rejects(decide(s, s.ca, true), /Only the society committee can approve the import/);
  await assert.rejects(decide(s, s.r101, true), /Only the society committee can approve the import/);
  await assert.rejects(decide(s, s.secretary, false), /Give a reason for rejecting/);
  await assert.rejects(decide(s, s.secretary, false, '   '), /Give a reason for rejecting/);

  // the treasurer as the society's Accountant prepares and submits; the treasurer cannot also approve
  const t = await society();
  await q(t.secretary, 'SELECT public.set_accountant($1,$2,true)', [t.societyId, t.treasurer]);
  await submitImport(db, t.treasurer, t.societyId);
  await assert.rejects(decide(t, t.treasurer, true), { message: 'You submitted this; another committee member must approve it' });

  // the secretary sends it back with a reason: a draft again, and the preparer is told why
  const sent = (await decide(t, t.secretary, false, 'Add the March bank charges'))[0].decide_books_import;
  assert.deepEqual([sent.status, sent.decision_note, sent.submitted_at], ['draft', 'Add the March bank charges', null]);
  const told = (await db.query(`SELECT kind, title FROM notifications WHERE user_id = $1 AND kind = 'books_import'`, [t.treasurer])).rows;
  assert.deepEqual(told, [{ kind: 'books_import', title: 'Books import sent back: Add the March bank charges' }]);
  const audit = (await db.query(`SELECT reason FROM audit_logs WHERE entity_type = 'books_import' AND action = 'books_import.rejected' AND entity_id = $1`,
    [await importId(t)])).rows;
  assert.deepEqual(audit, [{ reason: 'Add the March bank charges' }]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1', [t.societyId])).rows[0].n, 0);
  await assert.rejects(decide(t, t.secretary, true), /There is no import waiting for approval/);
});

test('approval runs once', async () => {
  const s = await society();
  await approve(s);
  await assert.rejects(decide(s, s.treasurer, true), { message: 'There is no import waiting for approval' });
  const n = await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1 AND reference_event_type LIKE 'import.%'`, [s.societyId]);
  assert.equal(n.rows[0].n, 9);
});

test('the summary opening and the import exclude each other', async () => {
  const s = await society();
  await approve(s);
  await q(s.ca, 'SELECT public.save_opening_balance($1,$2,$3,$4,$5,$6,$7)', [s.societyId, '2026-03-31', '2026-03-31',
    JSON.stringify([{ code: '1100', amount: 1000, side: 'assets' }, { code: '3000', amount: -1000, side: 'liabilities' }]), '[]', '[]', '[]']);
  await assert.rejects(q(s.ca, 'SELECT public.submit_opening_balance($1)', [s.societyId]),
    { message: 'This society is bringing its books in from Excel: finish or undo that import first' });

  // a draft import never blocks the summary (Ruling R2)
  const t = await society();
  await uploadImport(db, t.ca, t.societyId);
  await q(t.ca, 'SELECT public.save_opening_balance($1,$2,$3,$4,$5,$6,$7)', [t.societyId, '2026-03-31', '2026-03-31',
    JSON.stringify([{ code: '1100', amount: 1000, side: 'assets' }, { code: '3000', amount: -1000, side: 'liabilities' }]), '[]', '[]', '[]']);
  assert.equal((await val(t.ca, 'SELECT public.submit_opening_balance($1)', [t.societyId])).status, 'submitted');
});

test('a locked year refuses import journals', async () => {
  const s = await society();
  await approve(s, shiftYear(SAMPLE, -1));
  const proposal = await val(s.secretary, `SELECT public.lock_financial_year($1,'2026-03-31','Audited by the CA')`, [s.societyId]);
  await val(s.treasurer, 'SELECT public.decide_adjustment($1,true)', [proposal.id]);
  assert.equal((await db.query('SELECT public.books_locked_until($1)::text AS d', [s.societyId])).rows[0].d, '2026-03-31');
  for (const type of ['import.opening', 'import.voucher', 'import.round_off', 'import.advance_moved', 'import.voucher_reversed',
    'import.voucher_corrected', 'import.undone', 'import.asset_netting']) {
    await assert.rejects(db.query(`SELECT public.post_journal($1,'2025-06-01',$2,gen_random_uuid(),'Late import',$3)`,
      [s.societyId, type, JSON.stringify([{ code: '1100', amount: 1 }, { code: '3000', amount: -1 }])]), /The books up to/, type);
  }
});

test('an inactive Sahvaas ledger is a problem, so approval never meets one', async () => {
  const s = await society();
  const group = (await db.query(`SELECT id FROM account_groups WHERE society_id = $1 AND system_key = 'expenses'`, [s.societyId])).rows[0].id;
  const code = await val(s.ca, 'SELECT public.create_ledger($1,$2,$3)', [s.societyId, group, 'Lift AMC']);
  await q(s.ca, 'SELECT public.set_ledger_active($1,$2,false)', [s.societyId, code]);
  const id = await uploadImport(db, s.ca, s.societyId);
  const problem = (name) => ({ sheet: 'Ledgers', row: ledgerRow(SAMPLE, name).row,
    message: '"Lift AMC" is inactive in Sahvaas: activate it or map it to another ledger' });
  const shown = await val(s.ca, 'SELECT public.books_import($1)', [s.societyId]);
  assert.deepEqual(shown.problems, [problem('Lift AMC')]);
  await assert.rejects(q(s.ca, 'SELECT public.submit_books_import($1)', [s.societyId]), { message: 'Fix the problems first' });

  // a row mapped to the inactive ledger is a problem too; mapped to an active one, it is not
  const mapped = await val(s.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'securitycharges', code]);
  assert.deepEqual(mapped.problems, [problem('Security Charges'), problem('Lift AMC')]);
  await val(s.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'securitycharges', null]);
  const fixed = await val(s.ca, 'SELECT public.map_books_import_ledger($1,$2,$3)', [id, 'liftamc', '5000']);
  assert.deepEqual(fixed.problems, []);
});

test('the round-off uses an income or expense ledger of that name; one elsewhere stops it', async () => {
  const rounded = copyOf();
  tbRow(rounded, 'Maintenance Charges').amount = -3600.40;
  const blocker = 'A ledger named "Round Off" already exists outside Income and Expenses: rename it before importing';

  // an active income ledger spelt another way takes the round-off; no second ledger is made
  const s = await society();
  const code = await val(s.ca, 'SELECT public.create_ledger($1,$2,$3)', [s.societyId, await groupId(s, 'income'), 'Round-off']);
  await approve(s, rounded);
  assert.equal((await trialBalance(s)).byCode[code], 0.40);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE society_id = $1 AND public.import_norm(name) = 'roundoff'`,
    [s.societyId])).rows[0].n, 1);

  // a "Round Off" outside Income and Expenses blocks the import, but only when a round-off is needed
  const t = await society();
  await val(t.ca, 'SELECT public.create_ledger($1,$2,$3)', [t.societyId, await groupId(t, 'current_liabilities'), 'Round Off']);
  await uploadImport(db, t.ca, t.societyId, rounded);
  const m = (await show(t)).match;
  assert.deepEqual([m.can_submit, m.blocker], [false, blocker]);
  await assert.rejects(q(t.ca, 'SELECT public.submit_books_import($1)', [t.societyId]), { message: blocker });
  await uploadImport(db, t.ca, t.societyId, SAMPLE);
  assert.deepEqual(pickMatch(await show(t)), [true, null]);

  // so does a Ledgers row that would make one there
  const u = await society();
  const outside = copyOf(rounded);
  outside.ledgers.push({ row: outside.ledgers.length + 2, name: 'Round Off', head: 'other_liability', flat: null, asset_type: null,
    put_to_use: null, acc_dep: 0, opening: 0 });
  await uploadImport(db, u.ca, u.societyId, outside);
  assert.deepEqual(pickMatch(await show(u)), [false, blocker]);

  // an inactive expense "Round Off" cannot take it either
  const w = await society();
  const off = await val(w.ca, 'SELECT public.create_ledger($1,$2,$3)', [w.societyId, await groupId(w, 'expenses'), 'Round Off']);
  await q(w.ca, 'SELECT public.set_ledger_active($1,$2,false)', [w.societyId, off]);
  await uploadImport(db, w.ca, w.societyId, rounded);
  assert.deepEqual(pickMatch(await show(w)), [false, '"Round Off" is inactive in Sahvaas: activate it before importing']);
});

test('a Ledgers name Sahvaas cannot give a ledger is a problem', async () => {
  const s = await society();
  const d = copyOf();
  const add = (name) => d.ledgers.push({ row: d.ledgers.length + 2, name, head: 'expense', flat: null, asset_type: null, put_to_use: null,
    acc_dep: 0, opening: 0 });
  add(' Q ');
  add('L'.repeat(129));
  add('M'.repeat(128));
  await uploadImport(db, s.ca, s.societyId, d);
  const rowOf = (name) => d.ledgers.find((l) => l.name === name).row;
  assert.deepEqual((await show(s)).problems, [' Q ', 'L'.repeat(129)].map((name) =>
    ({ sheet: 'Ledgers', row: rowOf(name), message: 'A name must be 2 to 128 characters' })));
});

// ---------------------------------------------------------------- final review fixes

test('approval locks the society before it checks the import again', async () => {
  // post_journal locks the society to number a journal: holding it first, no entry dated on or before the cut-off
  // can slip in between the checks and the posting
  const s = await society();
  await submitImport(db, s.ca, s.societyId);
  const held = await lockProbe(db, 'book_import_problem_list', 'UUID, JSONB', 'TABLE (sheet TEXT, row_no INT, message TEXT, ord BIGINT)', {
    society: `SELECT xmax FROM societies WHERE id = '${s.societyId}'`,
  }, () => decide(s, s.secretary, true));
  assert.deepEqual(held, { society: true });
  assert.equal((await show(s)).status, 'approved');
});

test('the preparer cannot approve either, though someone else submitted (R21)', async () => {
  const t = await society();
  await q(t.secretary, 'SELECT public.set_accountant($1,$2,true)', [t.societyId, t.treasurer]);
  await uploadImport(db, t.treasurer, t.societyId);
  await q(t.ca, 'SELECT public.submit_books_import($1)', [t.societyId]);
  const mine = { message: 'You submitted this; another committee member must approve it' };
  await assert.rejects(decide(t, t.treasurer, true), mine);
  await assert.rejects(decide(t, t.treasurer, false, 'Not this way'), mine);
  assert.equal((await decide(t, t.secretary, true))[0].decide_books_import.status, 'approved');
});

test("a one-day bill on the day after the cut-off is a problem until it is cancelled", async () => {
  // charge_flat (042) bills on a one-day cycle of its day: one on 1 October would take the opening dues cycle's period
  const s = await society();
  const bill = await db.transaction(async (tx) => {
    const cycle = (await tx.query(`INSERT INTO billing_cycles (society_id, cycle_name, period_start, period_end, due_date, status)
      VALUES ($1,'Flat charges 01 Oct 2026','2026-10-01','2026-10-01','2026-10-08','published') RETURNING id`, [s.societyId])).rows[0].id;
    const id = (await tx.query(`INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
        subtotal_amount, total_amount, amount_paid, balance_due, status)
      VALUES ($1,$2,$3,$4,'C2610-0001','2026-10-01','2026-10-08',500,500,0,500,'issued') RETURNING id`,
    [s.societyId, cycle, s.u103, s.r101])).rows[0].id;
    await tx.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
      VALUES ($1,'Move-in charge',1,500,500,500)`, [id]);
    return id;
  });
  await uploadImport(db, s.ca, s.societyId);
  assert.deepEqual((await show(s)).problems, [{ sheet: 'File', row: null,
    message: 'A one-day bill already exists on 01-Oct-2026 (the day after the cut-off): choose another cut-off date or cancel that bill' }]);

  await q(s.secretary, `SELECT public.cancel_bill($1,'Billed by mistake')`, [bill]);
  assert.deepEqual((await show(s)).problems, []);
  await q(s.ca, 'SELECT public.submit_books_import($1)', [s.societyId]);
  assert.equal((await decide(s, s.secretary, true))[0].decide_books_import.status, 'approved');
  // the opening dues bills went into that day's cycle, now the import's
  const cycles = (await db.query(`SELECT c.book_import_id, array_agg(b.bill_number ORDER BY b.bill_number) AS bills
    FROM billing_cycles c JOIN bills b ON b.cycle_id = c.id WHERE c.society_id = $1 GROUP BY c.id`, [s.societyId])).rows;
  assert.deepEqual(cycles, [{ book_import_id: await importId(s), bills: ['C2610-0001', 'OB-0001', 'OB-0002'] }]);
});

test("the imported mark on an expense is the import's alone", async () => {
  // the committee writes expenses directly (011): it may not take a payable out of the import, or put one in
  const s = await society();
  await approve(s);
  const id = await importId(s);
  const payable = (await db.query('SELECT id FROM expenses WHERE vendor_id = $1 AND is_opening_balance', [s.vendor])).rows[0].id;
  const mark = { message: 'The imported mark is set only by the books import' };
  await assert.rejects(q(s.secretary, 'UPDATE expenses SET book_import_id = NULL WHERE id = $1', [payable]), mark);
  await assert.rejects(q(s.secretary, `INSERT INTO expenses (society_id, expense_number, category, title, subtotal, net_payable, book_import_id)
    VALUES ($1,'EXP-9001','other','Not imported',100,100,$2)`, [s.societyId, id]), mark);
  const other = (await q(s.secretary, `INSERT INTO expenses (society_id, expense_number, category, title, subtotal, net_payable)
    VALUES ($1,'EXP-9002','other','Garden',100,100) RETURNING id`, [s.societyId]))[0].id;
  await assert.rejects(q(s.secretary, 'UPDATE expenses SET book_import_id = $2 WHERE id = $1', [other, id]), mark);
  assert.equal((await db.query('SELECT book_import_id FROM expenses WHERE id = $1', [payable])).rows[0].book_import_id, id);
});

test("the cut-off is a soft lock once the import is approved (R20)", async () => {
  const s = await society();
  await approve(s);
  // dated around the sample's fixed cut-off, so written as the old form did (submit_payment takes only the last 365 days)
  const pay = async (t, no, date) => {
    const id = (await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, transaction_reference_utr, status, payment_date)
      VALUES ($1,$2,$3,$4,500,$5,'pending_verification',$6) RETURNING id`, [t.societyId, t.u101, t.r101, no, `UTR${no}`, date])).rows[0].id;
    await val(t.treasurer, 'SELECT public.verify_payment($1,true,NULL)', [id]);
    return (await db.query(`SELECT j.entry_date::text AS date, j.narration, array_agg(DISTINCT l.date::text) AS line_dates
      FROM journal_entries j JOIN ledger_entries l ON l.journal_entry_id = j.id WHERE j.reference_event_id = $1
      GROUP BY j.id`, [id])).rows[0];
  };
  // an app payment dated five days before the cut-off posts on go-live, its own date in the narration
  const late = await pay(s, 'PAY-SOFT-1', '2026-09-25');
  assert.deepEqual([late.date, late.line_dates], ['2026-10-01', ['2026-10-01']]);
  assert.match(late.narration, /\[dated 25-Sep-2026; before the import's cut-off\]$/);
  assert.equal((await pay(s, 'PAY-SOFT-2', '2026-10-02')).date, '2026-10-02');

  // a CA adjustment dated inside the imported period is refused; dated after the cut-off it goes through
  const codeOf = async (name) => (await db.query('SELECT code FROM accounts WHERE society_id = $1 AND name = $2', [s.societyId, name])).rows[0].code;
  const lines = JSON.stringify([{ code: await codeOf('Security Charges'), amount: 100 }, { code: await codeOf('Lift AMC'), amount: -100 }]);
  const adjust = async (date) => {
    const p = await val(s.ca, 'SELECT public.propose_adjustment($1,$2,$3,$4)', [s.societyId, date, 'Reclass part of the AMC', lines]);
    return val(s.treasurer, 'SELECT public.decide_adjustment($1,true)', [p.id]);
  };
  await assert.rejects(adjust('2026-09-25'),
    { message: 'The books up to 30 Sep 2026 came from the import: date this entry after 30 Sep 2026, or correct the imported voucher' });
  await adjust('2026-10-01');

  // a society without an approved import keeps its dates
  const t = await society();
  assert.equal((await pay(t, 'PAY-SOFT-3', '2026-09-25')).date, '2026-09-25');
});

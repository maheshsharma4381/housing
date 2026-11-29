// 046 part 5: undoing an approved books import. The committee, with a reason, while nothing in the app depends on
// it: every journal of the import (its corrections, round-off and go-live included) is reversed on its own date, the
// opening dues bills are cancelled, held advances removed, opening payables and register assets voided, and the
// import is marked undone so a new one can start. Created ledgers and vendors stay.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, asUser } from './harness.mjs';
import { makeImportSociety, SAMPLE, copyOf, uploadImport, submitImport, approveImport, shiftYear, lockProbe } from './books-import-helpers.mjs';

let db;
let tags = 0;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const society = async () => {
  const tag = `un${++tags}`;
  return { ...(await makeImportSociety(db, tag)), name: `Import Heights ${tag}` };
};
const approve = (s, data = SAMPLE) => approveImport(db, s.ca, s.secretary, s.societyId, data);
const undo = (s, reason = 'Wrong file', user = s.secretary) => val(user, 'SELECT public.undo_books_import($1,$2)', [s.societyId, reason]);
const show = (s) => val(s.ca, 'SELECT public.books_import($1)', [s.societyId]);
const importId = async (s) => (await db.query(`SELECT id FROM book_imports WHERE society_id = $1 AND status <> 'undone'`, [s.societyId])).rows[0].id;
const tbRow = (d, name) => d.tb.find((r) => r.name === name);
const ledgerRow = (d, name) => d.ledgers.find((l) => l.name === name);

/** The trial balance on a date: [name, debit positive] */
const trialBalance = async (s, asOf) =>
  (await q(s.secretary, 'SELECT name, debit - credit AS amount FROM public.trial_balance($1,$2)', [s.societyId, asOf]))
    .map((r) => [r.name, Number(r.amount)]);

const parties = (s, kind, asOf = '2999-12-31') => val(s.secretary, 'SELECT public.party_balances($1,$2,$3)', [s.societyId, kind, asOf]);
const balances = async (s, kind, asOf) => (await parties(s, kind, asOf)).parties.map((p) => [p.name, Number(p.balance)]);

/** A flat's dues in the app: its open bills less its unused advances */
async function appDues(unitId) {
  const r = await db.query(`SELECT
      coalesce((SELECT sum(balance_due) FROM bills WHERE unit_id = $1 AND status IN ('issued', 'partially_paid', 'overdue')), 0)
    - coalesce((SELECT sum(remaining) FROM opening_advances WHERE unit_id = $1), 0) AS dues`, [unitId]);
  return Number(r.rows[0].dues);
}
async function assertInStep(s) {
  const flats = await parties(s, 'flat');
  for (const [unit, name] of [[s.u101, 'Flat 101'], [s.u102, 'Flat 102'], [s.u103, 'Flat 103']]) {
    assert.equal(await appDues(unit), Number(flats.parties.find((p) => p.name === name).balance), `${name}: dues in the app equal its ledger`);
  }
}

const openingBills = async (s) => (await db.query(`SELECT bill_number, total_amount, balance_due, status FROM bills
  WHERE society_id = $1 AND is_opening_balance ORDER BY bill_number`, [s.societyId])).rows
  .map((b) => [b.bill_number, Number(b.total_amount), Number(b.balance_due), b.status]);
const payables = async (s) => (await db.query(`SELECT v.name, e.status, e.subtotal FROM expenses e JOIN vendors v ON v.id = e.vendor_id
  WHERE e.society_id = $1 AND e.is_opening_balance ORDER BY e.invoice_number`, [s.societyId])).rows
  .map((e) => [e.name, e.status, Number(e.subtotal)]);

// The import's own journals; every one is reversed by an import.undone keyed by its id
const IMPORT_TYPES = ['import.opening', 'import.voucher', 'import.round_off', 'import.asset_netting', 'import.advance_moved',
  'import.voucher_reversed', 'import.voucher_corrected'];

/** Last year's balance sheet column for 31-Mar-2026, by code */
const priorYear = async (s) => Object.fromEntries((await db.query(`SELECT account_code, amount FROM prior_year_balances
  WHERE society_id = $1 AND fy_end = '2026-03-31'`, [s.societyId])).rows.map((r) => [r.account_code, Number(r.amount)]));

/** Every journal of the society in number order, each with its lines as sorted [code, amount, party] */
async function journals(s) {
  const js = (await db.query(`SELECT id, entry_number AS number, reference_event_type AS type, reference_event_id AS event,
      entry_date::text AS date, narration FROM journal_entries WHERE society_id = $1 ORDER BY entry_number`, [s.societyId])).rows;
  const lines = (await db.query(`SELECT l.journal_entry_id AS journal, a.code, l.amount::numeric AS amount, l.party_key AS party
      FROM ledger_entries l JOIN accounts a ON a.id = l.account_id WHERE l.society_id = $1`, [s.societyId])).rows;
  for (const j of js) {
    j.lines = lines.filter((l) => l.journal === j.id).map((l) => [l.code, Number(l.amount), l.party])
      .sort((a, b) => `${a[0]}|${a[2]}|${a[1]}`.localeCompare(`${b[0]}|${b[2]}|${b[1]}`));
  }
  return js;
}

const numberOf = (n) => `JV-${String(n).padStart(6, '0')}`;

/** Each import journal has one reversal: import.undone, on its date, its lines negated with their parties, numbered in order */
async function assertAllReversed(s, reason, countBefore) {
  const js = await journals(s);
  const originals = js.filter((j) => IMPORT_TYPES.includes(j.type));
  const reversals = js.filter((j) => j.type === 'import.undone');
  assert.ok(originals.length > 0);
  assert.deepEqual(reversals.map((r) => r.event), originals.map((o) => o.id), 'one reversal each, in the originals\' order');
  assert.deepEqual(reversals.map((r) => r.number), reversals.map((_, i) => numberOf(countBefore + i + 1)));
  originals.forEach((o, i) => {
    const r = reversals[i];
    assert.deepEqual([r.date, r.narration], [o.date, `Import undone: ${reason}`]);
    const negated = o.lines.map(([code, amount, party]) => [code, -amount, party])
      .sort((a, b) => `${a[0]}|${a[2]}|${a[1]}`.localeCompare(`${b[0]}|${b[2]}|${b[1]}`));
    assert.deepEqual(r.lines, negated, `${o.type} of ${o.date}`);
  });
  return { originals, reversals };
}

/** post_journal's running balance: each line's balance_after is its ledger's total up to it, journals in number order */
async function assertRunningBalances(s) {
  const rows = (await db.query(`SELECT l.account_id, j.entry_number, l.amount::numeric AS amount, l.balance_after::numeric AS after
    FROM ledger_entries l JOIN journal_entries j ON j.id = l.journal_entry_id
    WHERE l.society_id = $1 ORDER BY l.account_id, j.entry_number`, [s.societyId])).rows;
  const cents = (x) => Math.round(Number(x) * 100);
  const byAccount = new Map();
  for (const r of rows) {
    if (!byAccount.has(r.account_id)) byAccount.set(r.account_id, new Map());
    const journalsOf = byAccount.get(r.account_id);
    if (!journalsOf.has(r.entry_number)) journalsOf.set(r.entry_number, []);
    journalsOf.get(r.entry_number).push({ amount: cents(r.amount), after: cents(r.after) });
  }
  for (const [account, journalsOf] of byAccount) {
    let balance = 0;
    for (const [number, lines] of journalsOf) {
      const left = [...lines];
      while (left.length) {
        const i = left.findIndex((l) => l.after - l.amount === balance);
        assert.ok(i >= 0, `account ${account}, ${number}: a line follows the balance ${balance / 100}`);
        balance = left[i].after;
        left.splice(i, 1);
      }
    }
  }
}

const undoneCount = async (s) => (await db.query(`SELECT count(*)::int AS n FROM journal_entries
  WHERE society_id = $1 AND reference_event_type = 'import.undone'`, [s.societyId])).rows[0].n;

/** Undo is refused with this blocker, books_import() says so, and nothing was reversed */
async function assertBlocked(s, message) {
  await assert.rejects(undo(s), { message });
  const b = await show(s);
  assert.deepEqual([b.status, b.can_undo, b.undo_blocker], ['approved', false, message]);
  assert.equal(await undoneCount(s), 0);
}

const lockYear = async (s, fyEnd) => {
  const proposal = await val(s.secretary, `SELECT public.lock_financial_year($1,$2,'Audited by the CA')`, [s.societyId, fyEnd]);
  await val(s.treasurer, 'SELECT public.decide_adjustment($1,true)', [proposal.id]);
};

/** The imported voucher with this number */
async function voucher(s, no) {
  return (await val(s.ca, 'SELECT public.books_import_vouchers($1)', [s.societyId])).find((v) => v.voucher_no === no);
}
const propose = (user, voucherId, lines, reason) =>
  val(user, 'SELECT public.propose_import_correction($1,$2,$3)', [voucherId, JSON.stringify(lines), reason]);
const decide = (user, id, yes, note = null) => val(user, 'SELECT public.decide_import_correction($1,$2,$3)', [id, yes, note]);

before(async () => {
  db = await createDb();
});

test('undo brings the books back to before the import', async () => {
  const s = await society();
  await approve(s);
  const id = await importId(s);
  const ready = await show(s);
  assert.deepEqual([ready.can_undo, ready.undo_blocker], [true, null]);
  const countBefore = (await journals(s)).length;
  const notesBefore = new Set((await db.query('SELECT id FROM notifications')).rows.map((r) => r.id));

  const after = await undo(s, 'Wrong file');
  assert.deepEqual([after.status, after.id, after.can_undo, after.undo_blocker], ['none', null, false, null]);

  // nothing is left on any ledger, on the cut-off date, on go-live or later
  assert.deepEqual(await trialBalance(s, '2026-09-30'), []);
  assert.deepEqual(await trialBalance(s, '2026-10-01'), []);
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
  // nor in last year's balance sheet column, which the approval filled
  assert.deepEqual(await priorYear(s), {});
  assert.deepEqual(await balances(s, 'flat', '2026-09-30'), [['Flat 101', 0], ['Flat 102', 0], ['Flat 103', 0]]);
  assert.deepEqual(await balances(s, 'flat'), [['Flat 101', 0], ['Flat 102', 0], ['Flat 103', 0]]);
  assert.deepEqual(await balances(s, 'vendor'), [['Om Electricals', 0], ['Shiv Lifts', 0]]);

  // the app's own items go with it
  assert.deepEqual(await openingBills(s), [['OB-0001', 4000, 0, 'cancelled'], ['OB-0002', 1000, 0, 'cancelled']]);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'voided', 8000]]);
  const assets = (await db.query('SELECT name, status FROM fixed_assets WHERE book_import_id = $1 ORDER BY name', [id])).rows;
  assert.deepEqual(assets.map((a) => [a.name, a.status]), [['Lift', 'voided'], ['Lift (Journal J-2)', 'voided']]);
  await assertInStep(s);

  // every import journal reversed on its own date; the journals stay numbered and the running balances add up
  const { originals } = await assertAllReversed(s, 'Wrong file', countBefore);
  assert.deepEqual(originals.map((o) => o.type), ['import.opening', ...Array(7).fill('import.voucher'), 'import.asset_netting']);
  await assertRunningBalances(s);

  // the import is marked undone, by whom and why; the preparer hears of it, no resident does
  const row = (await db.query('SELECT status, undone_by, undo_reason, undone_at FROM book_imports WHERE id = $1', [id])).rows[0];
  assert.deepEqual([row.status, row.undone_by, row.undo_reason, row.undone_at !== null], ['undone', s.secretary, 'Wrong file', true]);
  const audit = (await db.query(`SELECT user_id, reason FROM audit_logs WHERE entity_type = 'books_import' AND entity_id = $1
    AND action = 'books_import.undone'`, [id])).rows;
  assert.deepEqual(audit, [{ user_id: s.secretary, reason: 'Wrong file' }]);
  const created = (await db.query('SELECT id, user_id, kind, title, body FROM notifications')).rows.filter((n) => !notesBefore.has(n.id));
  assert.deepEqual(created.map((n) => [n.user_id, n.kind, n.title, n.body]), [[s.ca, 'books_import', 'Books import undone: Wrong file', s.name]]);

  // the ledgers and vendors it created stay
  const kept = (await db.query(`SELECT name FROM accounts WHERE society_id = $1 AND name IN ('HDFC Bank', 'Lift AMC') ORDER BY name`,
    [s.societyId])).rows;
  assert.deepEqual(kept.map((a) => a.name), ['HDFC Bank', 'Lift AMC']);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM vendors WHERE society_id = $1 AND name = 'Om Electricals'`, [s.societyId])).rows[0].n, 1);

  // a new import can start
  const next = await uploadImport(db, s.ca, s.societyId);
  assert.notEqual(next, id);
  const draft = await show(s);
  assert.deepEqual([draft.status, draft.id, draft.problems, draft.match.can_submit], ['draft', next, [], true]);
});

test('the same file can be imported again, and undone again', async () => {
  const s = await society();
  await approve(s);
  const first = await importId(s);
  await undo(s, 'Wrong file');

  assert.deepEqual(await priorYear(s), {});
  const b = await approve(s);
  assert.equal(b.status, 'approved');
  // last year's balance sheet column is filled again
  assert.deepEqual([(await priorYear(s))['1500'], (await priorYear(s))['3000']], [200000, -60000]);
  const tb = Object.fromEntries((await q(s.secretary, 'SELECT code, debit - credit AS amount FROM public.trial_balance($1,$2)',
    [s.societyId, '2026-09-30'])).map((r) => [r.code, Number(r.amount)]));
  assert.deepEqual([tb['1200'], tb['2000'], tb['1500'], tb['1590'], tb['3000']], [5000, -8000, 350000, -100000, -60400]);
  assert.deepEqual(await openingBills(s), [['OB-0001', 4000, 0, 'cancelled'], ['OB-0002', 1000, 0, 'cancelled'],
    ['OB-0003', 4000, 4000, 'issued'], ['OB-0004', 1000, 1000, 'issued']]);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'voided', 8000], ['Shiv Lifts', 'approved', 8000]]);
  await assertInStep(s);
  // the go-live day's opening dues cycle is the new import's now (a cycle's period is unique)
  const second = await importId(s);
  assert.notEqual(second, first);
  const cycles = (await db.query(`SELECT book_import_id FROM billing_cycles WHERE society_id = $1`, [s.societyId])).rows;
  assert.deepEqual(cycles, [{ book_import_id: second }]);

  await undo(s, 'Still the wrong year');
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
  assert.deepEqual(await priorYear(s), {});
  assert.deepEqual((await openingBills(s)).map((r) => r[3]), ['cancelled', 'cancelled', 'cancelled', 'cancelled']);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'voided', 8000], ['Shiv Lifts', 'voided', 8000]]);
  await assertInStep(s);
  await assertRunningBalances(s);
});

test('figures the committee saved stay, and the summary opening is shut after an undo', async () => {
  // the committee saved last year's column before the import: the approval kept it, and so does the undo
  const s = await society();
  await q(s.secretary, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`,
    [s.societyId, JSON.stringify([{ code: '1100', amount: 5 }, { code: '3000', amount: -5 }])]);
  await approve(s);
  await undo(s);
  assert.deepEqual(await priorYear(s), { 1100: 5, 3000: -5 });

  // the 026 summary path is refused (its dues cycle and OB- numbers would clash): the corrected file comes in as an import
  await q(s.ca, 'SELECT public.save_opening_balance($1,$2,$3,$4,$5,$6,$7)', [s.societyId, '2026-03-31', '2026-03-31',
    JSON.stringify([{ code: '1100', amount: 1000, side: 'assets' }, { code: '3000', amount: -1000, side: 'liabilities' }]), '[]', '[]', '[]']);
  await assert.rejects(q(s.ca, 'SELECT public.submit_opening_balance($1)', [s.societyId]),
    { message: 'A books import was undone for this society: import the corrected file instead' });
  await uploadImport(db, s.ca, s.societyId);
  assert.equal((await show(s)).status, 'draft');
});

test('undo reverses corrections, the round-off and held advances too', async () => {
  const s = await society();
  const d = copyOf();
  // flat 102 ends in credit: its advance of 1,000 is held for it (and unused); a rounding difference posts a round-off
  ledgerRow(d, 'Patil 102').opening = -3000;
  ledgerRow(d, 'Income & Expenditure Account').opening = -215000;
  tbRow(d, 'Income & Expenditure Account').amount = -215000;
  tbRow(d, 'Patil 102').amount = -1000;
  tbRow(d, 'Maintenance Charges').amount = -3600.40;
  await approve(s, d);
  const id = await importId(s);
  const amc = (await db.query(`SELECT code FROM accounts WHERE society_id = $1 AND name = 'Lift AMC'`, [s.societyId])).rows[0].code;
  const om = (await db.query(`SELECT id FROM vendors WHERE society_id = $1 AND name = 'Om Electricals'`, [s.societyId])).rows[0].id;
  // one voucher removed, one corrected (Om Electricals is then owed 2,000: a second imported payable)
  await decide(s.secretary, await propose(s.ca, (await voucher(s, 'P-3')).id, [], 'Entered twice'), true);
  await decide(s.secretary, await propose(s.ca, (await voucher(s, 'J-1')).id,
    [{ code: amc, amount: 12000 }, { vendor_id: om, amount: -12000 }], 'The AMC was 12,000'), true);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'approved', 8000], ['Om Electricals', 'approved', 2000]]);
  const advances = (await db.query('SELECT unit_id, amount, remaining FROM opening_advances WHERE book_import_id = $1', [id])).rows;
  assert.deepEqual(advances.map((a) => [a.unit_id, Number(a.amount), Number(a.remaining)]), [[s.u102, 1000, 1000]]);

  const snapshot = async () => ({
    journals: (await db.query(`SELECT id, entry_number, entry_date::text, reference_event_type, reference_event_id, narration
      FROM journal_entries WHERE society_id = $1 ORDER BY id`, [s.societyId])).rows,
    lines: (await db.query(`SELECT id, account_id, journal_entry_id, date::text, amount::text, balance_after::text, narration, party_key
      FROM ledger_entries WHERE society_id = $1 ORDER BY id`, [s.societyId])).rows,
  });
  const before = await snapshot();
  await undo(s, 'Wrong year');

  assert.deepEqual(await trialBalance(s, '2026-09-30'), []);
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
  assert.deepEqual(await balances(s, 'flat'), [['Flat 101', 0], ['Flat 102', 0], ['Flat 103', 0]]);
  assert.deepEqual(await balances(s, 'vendor'), [['Om Electricals', 0], ['Shiv Lifts', 0]]);
  assert.deepEqual((await db.query('SELECT count(*)::int AS n FROM opening_advances WHERE society_id = $1', [s.societyId])).rows[0].n, 0);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'voided', 8000], ['Om Electricals', 'voided', 2000]]);
  await assertInStep(s);

  const { originals } = await assertAllReversed(s, 'Wrong year', before.journals.length);
  assert.deepEqual([...new Set(originals.map((o) => o.type))].sort(), [...IMPORT_TYPES].sort());
  const moved = originals.find((o) => o.type === 'import.advance_moved');
  assert.equal(moved.date, '2026-10-01');
  await assertRunningBalances(s);

  // undo only adds: every journal and line that existed is unchanged
  const after = await snapshot();
  const keep = (rows, ids) => rows.filter((r) => ids.has(r.id));
  assert.deepEqual(keep(after.journals, new Set(before.journals.map((j) => j.id))), before.journals);
  assert.deepEqual(keep(after.lines, new Set(before.lines.map((l) => l.id))), before.lines);
});

test('undo is blocked once something depends on the import', async () => {
  // a verified payment allocated to flat 101's opening dues bill
  const s = await society();
  await approve(s);
  const ob = (await db.query('SELECT id FROM bills WHERE unit_id = $1 AND is_opening_balance', [s.u101])).rows[0].id;
  const pay = (await q(s.r101, `INSERT INTO payments (society_id, unit_id, user_id, bill_id, payment_number, amount, transaction_reference_utr, status)
    VALUES ($1,$2,$3,$4,'PAY-UNDO-1',1500,'222233334444','pending_verification') RETURNING id`, [s.societyId, s.u101, s.r101, ob]))[0].id;
  await val(s.treasurer, 'SELECT public.verify_payment($1,true,NULL)', [pay]);
  await assertBlocked(s, 'An opening dues bill has changed since go-live');
  // the blockers are checked in order: a waiting correction comes first
  const waiting = await propose(s.ca, (await voucher(s, 'P-3')).id, [], 'Entered twice');
  await assertBlocked(s, 'A correction is waiting for the committee');
  await val(s.ca, 'SELECT public.withdraw_import_correction($1)', [waiting]);
  await assertBlocked(s, 'An opening dues bill has changed since go-live');

  // a waiting correction
  const t = await society();
  await approve(t);
  await propose(t.ca, (await voucher(t, 'P-3')).id, [], 'Entered twice');
  await assertBlocked(t, 'A correction is waiting for the committee');

  // a locked year
  const u = await society();
  await approve(u, shiftYear(SAMPLE, -1));
  await lockYear(u, '2026-03-31');
  await assertBlocked(u, 'The books are locked for this year');
});

test('a used advance, a paid payable, depreciation and a disposal block undo too', async () => {
  // flat 102's imported advance meets its October bill, already in the app before approval
  const s = await society();
  const d = copyOf();
  ledgerRow(d, 'Patil 102').opening = -3000;
  ledgerRow(d, 'Income & Expenditure Account').opening = -215000;
  tbRow(d, 'Income & Expenditure Account').amount = -215000;
  tbRow(d, 'Patil 102').amount = -1000;
  await db.transaction(async (tx) => {
    const cycle = (await tx.query(`INSERT INTO billing_cycles (society_id, cycle_name, period_start, period_end, due_date, status)
      VALUES ($1,'October 2026','2026-10-01','2026-10-31','2026-10-15','published') RETURNING id`, [s.societyId])).rows[0].id;
    const bill = (await tx.query(`INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
        subtotal_amount, total_amount, amount_paid, balance_due, status)
      VALUES ($1,$2,$3,$4,'MB-0001','2026-10-05','2026-10-15',1000,1000,0,1000,'issued') RETURNING id`,
    [s.societyId, cycle, s.u102, s.r102])).rows[0].id;
    await tx.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
      VALUES ($1,'Maintenance',1,1000,1000,1000)`, [bill]);
  });
  await approve(s, d);
  await assertBlocked(s, 'An opening advance has been used on a bill');

  // part of Shiv Lifts' opening payable is paid
  const t = await society();
  await approve(t);
  const payable = (await db.query(`SELECT id FROM expenses WHERE vendor_id = $1 AND is_opening_balance`, [t.vendor])).rows[0].id;
  await q(t.treasurer, `SELECT public.record_vendor_payment($1,3000,0,'neft','UTR-SL','2026-11-01')`, [payable]);
  await assertBlocked(t, 'An opening payable has been paid');

  // depreciation for the imported year; a lock on it comes first
  const u = await society();
  await approve(u, shiftYear(SAMPLE, -1));
  assert.ok(Number((await val(u.secretary, `SELECT public.post_depreciation($1,'2026-03-31')`, [u.societyId])).total) > 0);
  await assertBlocked(u, 'Depreciation has been posted since this import');
  await lockYear(u, '2026-03-31');
  await assertBlocked(u, 'The books are locked for this year');

  // the year before the import is its openings (the soft lock of R20): its depreciation cannot be posted after approval
  const v = await society();
  await approve(v);
  await assert.rejects(val(v.secretary, `SELECT public.post_depreciation($1,'2026-03-31')`, [v.societyId]),
    { message: 'The books up to 30 Sep 2026 came from the import: date this entry after 30 Sep 2026, or correct the imported voucher' });
  assert.deepEqual([(await show(v)).can_undo, (await show(v)).undo_blocker], [true, null]);

  // an imported asset disposed of in the app
  const w = await society();
  await approve(w);
  const lift = (await db.query(`SELECT id FROM fixed_assets WHERE society_id = $1 AND name = 'Lift'`, [w.societyId])).rows[0].id;
  await q(w.secretary, `SELECT public.dispose_asset($1,current_date,0,'bank','Scrapped')`, [lift]);
  await assertBlocked(w, 'An imported asset has been disposed of');
});

test('a ledger made inactive since stops the undo, as post_journal would', async () => {
  // a Suspense ledger the import parks 500 on and clears, so it ends at nil and may be made inactive
  const s = await society();
  const d = copyOf();
  d.ledgers.push({ row: d.ledgers.length + 2, name: 'Suspense', head: 'other_liability', flat: null, asset_type: null, put_to_use: null,
    acc_dep: 0, opening: 0 });
  let row = d.lines.length + 2;
  for (const [date, no, amount] of [['2026-07-15', 'J-9', 500], ['2026-07-20', 'J-10', -500]]) {
    d.lines.push({ row: row++, date, voucher_type: 'Journal', voucher_no: no, ledger: 'HDFC Bank', amount, narration: 'Parked', reference: null });
    d.lines.push({ row: row++, date, voucher_type: 'Journal', voucher_no: no, ledger: 'Suspense', amount: -amount, narration: 'Parked', reference: null });
  }
  await approve(s, d);
  const code = (await db.query(`SELECT code FROM accounts WHERE society_id = $1 AND name = 'Suspense'`, [s.societyId])).rows[0].code;
  await q(s.ca, 'SELECT public.set_ledger_active($1,$2,false)', [s.societyId, code]);
  await assert.rejects(undo(s), { message: `Ledger ${code} is inactive` });
  assert.equal(await undoneCount(s), 0);
  await q(s.ca, 'SELECT public.set_ledger_active($1,$2,true)', [s.societyId, code]);
  await undo(s);
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
});

test('only the committee undoes, with a reason', async () => {
  const s = await society();
  await submitImport(db, s.ca, s.societyId);
  await assert.rejects(undo(s), { message: 'There is no approved import to undo' });
  await val(s.secretary, 'SELECT public.decide_books_import($1,true)', [s.societyId]);

  await assert.rejects(undo(s, 'Wrong file', s.ca), { message: 'Only the society committee can undo the import' });
  await assert.rejects(undo(s, 'Wrong file', s.r101), { message: 'Only the society committee can undo the import' });
  await assert.rejects(undo(s, ''), { message: 'Give a reason for undoing the import' });
  await assert.rejects(undo(s, '   '), { message: 'Give a reason for undoing the import' });
  await assert.rejects(undo(s, null), { message: 'Give a reason for undoing the import' });
  assert.equal((await show(s)).status, 'approved');
  assert.equal(await undoneCount(s), 0);

  // any committee member may undo; there is nothing left to undo after
  await undo(s, ' Wrong file ', s.treasurer);
  assert.equal((await db.query(`SELECT undo_reason FROM book_imports WHERE society_id = $1`, [s.societyId])).rows[0].undo_reason, 'Wrong file');
  await assert.rejects(undo(s), { message: 'There is no approved import to undo' });

  const t = await society();
  await assert.rejects(undo(t), { message: 'There is no approved import to undo' });
});

test('a correction cannot be proposed or decided after undo', async () => {
  const s = await society();
  await approve(s);
  const hdfc = (await db.query(`SELECT code FROM accounts WHERE society_id = $1 AND name = 'HDFC Bank'`, [s.societyId])).rows[0].code;
  const r1 = await voucher(s, 'R-1');
  const toFlat102 = [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }];
  const id = await propose(s.ca, r1.id, toFlat102, 'Paid by 102');
  await decide(s.secretary, id, false, '101 paid it');
  await undo(s);

  await assert.rejects(propose(s.ca, r1.id, toFlat102, 'Paid by 102'), { message: 'This import is no longer approved' });
  await assert.rejects(decide(s.secretary, id, true), { message: 'This import is no longer approved' });
  // a correction caught waiting by the undo (as if decided at the same moment) cannot post a second reversal
  await db.query(`UPDATE book_import_corrections SET status = 'submitted', decided_by = NULL, decided_at = NULL WHERE id = $1`, [id]);
  await assert.rejects(decide(s.treasurer, id, true), { message: 'This import is no longer approved' });
  const posted = (await db.query('SELECT count(*)::int AS n FROM journal_entries WHERE reference_event_id = $1', [id])).rows[0].n;
  assert.equal(posted, 0);
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
});

// ---------------------------------------------------------------- final review fixes

/** The sample with flat 102 ending in credit: its advance of 1,000 is held for it at go-live */
function withAdvance() {
  const d = copyOf();
  ledgerRow(d, 'Patil 102').opening = -3000;
  ledgerRow(d, 'Income & Expenditure Account').opening = -215000;
  tbRow(d, 'Income & Expenditure Account').amount = -215000;
  tbRow(d, 'Patil 102').amount = -1000;
  return d;
}

/** Nothing of the import is left: the trial balance on the cut-off date, on go-live and later, and every flat */
async function assertNothingLeft(s) {
  assert.deepEqual(await trialBalance(s, '2026-09-30'), []);
  assert.deepEqual(await trialBalance(s, '2026-10-01'), []);
  assert.deepEqual(await trialBalance(s, '2999-12-31'), []);
  assert.deepEqual(await balances(s, 'flat'), [['Flat 101', 0], ['Flat 102', 0], ['Flat 103', 0]]);
  assert.deepEqual(await balances(s, 'vendor'), [['Om Electricals', 0], ['Shiv Lifts', 0]]);
  assert.ok((await openingBills(s)).every((b) => b[3] === 'cancelled'), 'every opening dues bill is cancelled');
  // what the import's own advances paid on them went with the advances
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM bills WHERE society_id = $1 AND is_opening_balance AND amount_paid <> 0`,
    [s.societyId])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM opening_advances WHERE society_id = $1', [s.societyId])).rows[0].n, 0);
  await assertInStep(s);
  await assertRunningBalances(s);
}

test('undo locks the society and what the import made before it checks what depends on it', async () => {
  // verify_payment locks the society, then the bill it pays: undo must hold both before its checks, or a payment
  // made in between would be cancelled with the bill
  const s = await society();
  await approve(s, withAdvance());
  const id = await importId(s);
  const held = await lockProbe(db, 'book_import_undo_blocker', 'UUID', 'TEXT', {
    society: `SELECT xmax FROM societies WHERE id = '${s.societyId}'`,
    bills: `SELECT xmax FROM bills WHERE society_id = '${s.societyId}' AND is_opening_balance`,
    advances: `SELECT xmax FROM opening_advances WHERE book_import_id = '${id}'`,
    payables: `SELECT xmax FROM expenses WHERE book_import_id = '${id}' AND status <> 'voided'`,
  }, () => undo(s));
  assert.deepEqual(held, { advances: true, bills: true, payables: true, society: true });
  assert.equal((await db.query('SELECT status FROM book_imports WHERE id = $1', [id])).rows[0].status, 'undone');
});

test("undo works after the import's own corrections (R19)", async () => {
  // R-1 moved from flat 101 to 102: flat 101 gets a second opening dues bill; flat 102's change is held as an advance
  // that pays its opening dues bill. That is the import's own doing, so the undo may still go ahead.
  const s = await society();
  await approve(s);
  const hdfc = (await db.query(`SELECT code FROM accounts WHERE society_id = $1 AND name = 'HDFC Bank'`, [s.societyId])).rows[0].code;
  await decide(s.secretary, await propose(s.ca, (await voucher(s, 'R-1')).id,
    [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }], 'Paid by 102'), true);
  assert.deepEqual(await openingBills(s), [['OB-0001', 4000, 4000, 'issued'], ['OB-0002', 1000, 0, 'paid'], ['OB-0003', 2000, 2000, 'issued']]);
  const ready = await show(s);
  assert.deepEqual([ready.can_undo, ready.undo_blocker], [true, null]);

  await undo(s, 'Wrong file');
  await assertNothingLeft(s);
  assert.deepEqual(await payables(s), [['Shiv Lifts', 'voided', 8000]]);
});

test('undo takes back an advance a corrected flat used on its new opening dues bill', async () => {
  // flat 102 holds an advance of 1,000; its bill B-2 corrected from 2,000 to 2,500 makes a new opening dues bill of
  // 500, which takes 500 of the advance (advance.applied, keyed by the bill)
  const s = await society();
  await approve(s, withAdvance());
  const codeOf = async (name) => (await db.query('SELECT code FROM accounts WHERE society_id = $1 AND name = $2', [s.societyId, name])).rows[0].code;
  await decide(s.secretary, await propose(s.ca, (await voucher(s, 'B-2')).id,
    [{ unit_id: s.u102, amount: 2500 }, { code: await codeOf('Maintenance Charges'), amount: -2300 },
      { code: await codeOf('Sinking Fund'), amount: -200 }], 'The bill was 2,500'), true);
  const adv = (await db.query('SELECT amount, remaining FROM opening_advances WHERE unit_id = $1', [s.u102])).rows;
  assert.deepEqual(adv.map((a) => [Number(a.amount), Number(a.remaining)]), [[1000, 500]]);
  assert.deepEqual((await openingBills(s)).filter((b) => b[1] === 500), [['OB-0002', 500, 0, 'paid']]);
  await assertInStep(s);
  const ready = await show(s);
  assert.deepEqual([ready.can_undo, ready.undo_blocker], [true, null]);

  await undo(s);
  await assertNothingLeft(s);
});

test("an advance go-live put on the app's bill blocks undo, even once that bill gives it back", async () => {
  // flat 102's transfer fee bill is in the app before approval and go-live's advance pays it. A withdrawn transfer
  // cancels the fee bill and puts the money back on the advance (043), but the import's use of it cannot be undone:
  // undo would leave the fee bill's 1200 +600 / 2300 -600 on the books.
  const s = await society();
  const asSecretary = (sql, params) => db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [s.secretary]);
    return (await tx.query(sql, params)).rows[0];
  });
  const fee = (await asSecretary(`SELECT public.charge_flat($1,$2,current_date + 7) AS id`,
    [s.u102, JSON.stringify([{ rule_key: 'transfer_fee', description: 'Transfer fee', amount: 600 }])])).id;
  await approve(s, withAdvance());
  const blocked = 'An opening advance has been used on a bill';
  await assertBlocked(s, blocked);

  await asSecretary(`SELECT public.cancel_flat_charge($1,'Transfer withdrawn')`, [fee]);
  const adv = (await db.query('SELECT amount, remaining FROM opening_advances WHERE unit_id = $1', [s.u102])).rows;
  assert.deepEqual(adv.map((a) => [Number(a.amount), Number(a.remaining)]), [[1000, 1000]]);
  await assertBlocked(s, blocked);
});

test("a bill of the app in the import's one-day cycle is not the import's", async () => {
  // charge_flat (042) bills on a one-day cycle of today: on go-live day that is the import's opening dues cycle
  const s = await society();
  await approve(s);
  const cycle = (await db.query('SELECT id FROM billing_cycles WHERE society_id = $1 AND book_import_id IS NOT NULL', [s.societyId])).rows[0].id;
  const appBill = await db.transaction(async (tx) => {
    const id = (await tx.query(`INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
        subtotal_amount, total_amount, amount_paid, balance_due, status)
      VALUES ($1,$2,$3,$4,'C2610-0001','2026-10-01','2026-10-08',500,500,200,300,'partially_paid') RETURNING id`,
    [s.societyId, cycle, s.u103, s.r101])).rows[0].id;
    await tx.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
      VALUES ($1,'Move-in charge',1,500,500,500)`, [id]);
    return id;
  });
  // part paid, it is still no opening dues bill that changed
  const ready = await show(s);
  assert.deepEqual([ready.can_undo, ready.undo_blocker], [true, null]);
  await undo(s);
  const b = (await db.query('SELECT status, balance_due FROM bills WHERE id = $1', [appBill])).rows[0];
  assert.deepEqual([b.status, Number(b.balance_due)], ['partially_paid', 300]);
  assert.deepEqual((await openingBills(s)).map((r) => r[3]), ['cancelled', 'cancelled']);
});

test('books_import() says when an import was undone, so the summary path stays shut', async () => {
  const s = await society();
  await approve(s);
  assert.equal((await show(s)).has_undone, false);
  await undo(s);
  const after = await show(s);
  assert.deepEqual([after.status, after.has_undone], ['none', true]);
});

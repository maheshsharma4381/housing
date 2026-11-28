// 046 part 4: correcting an imported voucher after approval. The preparer proposes new lines (or none, to remove
// it) with a reason; a committee member other than the preparer approves. Sahvaas reverses the voucher's current
// journal (party lines kept) and posts the new lines, on the voucher's date or the first open day of a locked
// year, and keeps each flat's dues and each vendor's opening payable in step with its ledger.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, asUser } from './harness.mjs';
import { makeImportSociety, SAMPLE, approveImport, shiftYear } from './books-import-helpers.mjs';

let db;
let tags = 0;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const society = async () => {
  const tag = `co${++tags}`;
  return { ...(await makeImportSociety(db, tag)), name: `Import Heights ${tag}` };
};
const approve = (s, data = SAMPLE) => approveImport(db, s.ca, s.secretary, s.societyId, data);
const importId = async (s) => (await db.query(`SELECT id FROM book_imports WHERE society_id = $1 AND status <> 'undone'`, [s.societyId])).rows[0].id;
const codeOf = async (s, name) => (await db.query('SELECT code FROM accounts WHERE society_id = $1 AND name = $2', [s.societyId, name])).rows[0].code;
const vendorOf = async (s, name) => (await db.query('SELECT id FROM vendors WHERE society_id = $1 AND name = $2', [s.societyId, name])).rows[0].id;

const vouchers = (s, search = null, user = s.ca) => val(user, 'SELECT public.books_import_vouchers($1,$2)', [s.societyId, search]);
/** The imported voucher with this number ('opening' for the opening) */
async function voucher(s, no) {
  const list = await vouchers(s);
  return list.find((v) => (no === 'opening' ? v.voucher_type === 'Opening' : v.voucher_no === no));
}
/** A voucher's lines as a correction takes them: a ledger, a flat or a vendor, and the amount */
const asInput = (lines) => lines.map((l) => (l.unit_id ? { unit_id: l.unit_id, amount: l.amount }
  : l.vendor_id ? { vendor_id: l.vendor_id, amount: l.amount } : { code: l.code, amount: l.amount }));

const propose = (user, voucherId, lines, reason) =>
  val(user, 'SELECT public.propose_import_correction($1,$2,$3)', [voucherId, JSON.stringify(lines), reason]);
const decide = (user, id, yes, note = null) => val(user, 'SELECT public.decide_import_correction($1,$2,$3)', [id, yes, note]);
/** The CA proposes; the secretary approves. Returns the correction id. */
async function correct(s, voucherId, lines, reason) {
  const id = await propose(s.ca, voucherId, lines, reason);
  await decide(s.secretary, id, true);
  return id;
}

/** The trial balance on a date, debit positive, by ledger name */
async function trialBalance(s, asOf = '2026-09-30') {
  const rows = await q(s.secretary, 'SELECT name, debit - credit AS amount FROM public.trial_balance($1,$2)', [s.societyId, asOf]);
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.amount)]));
}

const parties = (s, kind, asOf = '2999-12-31') => val(s.secretary, 'SELECT public.party_balances($1,$2,$3)', [s.societyId, kind, asOf]);
const partyBalance = (p, name) => Number(p.parties.find((x) => x.name === name).balance);

/** A flat's dues in the app: its open bills less its unused advances */
async function appDues(unitId) {
  const r = await db.query(`SELECT
      coalesce((SELECT sum(balance_due) FROM bills WHERE unit_id = $1 AND status IN ('issued', 'partially_paid', 'overdue')), 0)
    - coalesce((SELECT sum(remaining) FROM opening_advances WHERE unit_id = $1), 0) AS dues`, [unitId]);
  return Number(r.rows[0].dues);
}

/** Invariant 2: every flat's dues in the app equal its ledger */
async function assertInStep(s) {
  const flats = await parties(s, 'flat');
  for (const [unit, name] of [[s.u101, 'Flat 101'], [s.u102, 'Flat 102'], [s.u103, 'Flat 103']]) {
    assert.equal(await appDues(unit), partyBalance(flats, name), `${name}: dues in the app equal its ledger`);
  }
}

/** The journals a correction posted, with their lines */
async function journalsOf(correctionId) {
  const journals = (await db.query(`SELECT id, reference_event_type AS type, entry_date::text AS date, narration FROM journal_entries
    WHERE reference_event_id = $1 ORDER BY entry_number`, [correctionId])).rows;
  for (const j of journals) {
    j.lines = (await db.query(`SELECT a.code, l.amount::numeric AS amount, l.party_key FROM ledger_entries l
      JOIN accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1 ORDER BY a.code, l.amount`, [j.id])).rows
      .map((l) => ({ code: l.code, amount: Number(l.amount), party: l.party_key }));
  }
  return journals;
}

const openingBills = async (unitId) => (await db.query(`SELECT bill_number, total_amount, balance_due, status FROM bills
  WHERE unit_id = $1 AND is_opening_balance ORDER BY bill_number`, [unitId])).rows
  .map((b) => [b.bill_number, Number(b.total_amount), Number(b.balance_due), b.status]);
const vendorPayables = async (vendorId) => (await db.query(`SELECT status, subtotal FROM expenses
  WHERE vendor_id = $1 AND is_opening_balance ORDER BY created_at, invoice_number`, [vendorId])).rows
  .map((e) => [e.status, Number(e.subtotal)]);

before(async () => {
  db = await createDb();
});

test('a receipt moved to another flat keeps both flats in step', async () => {
  const s = await society();
  await approve(s);
  const hdfc = await codeOf(s, 'HDFC Bank');
  const r1 = await voucher(s, 'R-1');
  assert.deepEqual([r1.date, r1.voucher_type, r1.narration, r1.status, r1.pending_correction_id],
    ['2026-05-08', 'Receipt', 'Imported Receipt R-1: Maintenance received', 'posted', null]);
  assert.deepEqual(r1.lines.map((l) => [l.code, l.ledger_name, l.unit_id, l.vendor_id, l.party_name, l.amount]), [
    [hdfc, 'HDFC Bank', null, null, null, 2000],
    ['1200', (await db.query(`SELECT name FROM accounts WHERE society_id = $1 AND code = '1200'`, [s.societyId])).rows[0].name,
      s.u101, null, 'Flat 101', -2000],
  ]);
  const notesBefore = new Set((await db.query('SELECT id FROM notifications')).rows.map((r) => r.id));

  const id = await propose(s.ca, r1.id, [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }], 'Paid by 102');
  assert.equal((await voucher(s, 'R-1')).pending_correction_id, id);
  const waiting = (await val(s.ca, 'SELECT public.books_import($1)', [s.societyId])).corrections;
  const caName = (await db.query('SELECT full_name FROM profiles WHERE id = $1', [s.ca])).rows[0].full_name;
  assert.deepEqual(waiting.map((c) => [c.id, c.voucher_id, c.label, c.date, c.reason, c.prepared_by_name]),
    [[id, r1.id, 'Receipt R-1', '2026-05-08', 'Paid by 102', caName]]);
  assert.deepEqual(waiting[0].old_lines.map((l) => [l.code, l.party_name, l.amount]), [[hdfc, null, 2000], ['1200', 'Flat 101', -2000]]);
  assert.deepEqual(waiting[0].lines.map((l) => [l.code, l.unit_id, l.party_name, l.amount]), [[hdfc, null, null, 2000], ['1200', s.u102, 'Flat 102', -2000]]);

  const after = await decide(s.treasurer, id, true);
  assert.deepEqual(after.corrections, []);

  // flat 101: its ledger and its dues are both 6,000 (a second opening dues bill of 2,000)
  const flats = await parties(s, 'flat');
  assert.equal(partyBalance(flats, 'Flat 101'), 6000);
  assert.equal(await appDues(s.u101), 6000);
  assert.deepEqual(await openingBills(s.u101), [['OB-0001', 4000, 4000, 'issued'], ['OB-0003', 2000, 2000, 'issued']]);
  // flat 102: −1,000; its opening dues bill of 1,000 is paid by a held advance of 2,000, 1,000 of it left
  assert.equal(partyBalance(flats, 'Flat 102'), -1000);
  assert.equal(await appDues(s.u102), -1000);
  assert.deepEqual(await openingBills(s.u102), [['OB-0002', 1000, 0, 'paid']]);
  const adv = (await db.query('SELECT amount, remaining, book_import_id FROM opening_advances WHERE unit_id = $1', [s.u102])).rows;
  assert.deepEqual(adv.map((a) => [Number(a.amount), Number(a.remaining), a.book_import_id]), [[2000, 1000, await importId(s)]]);
  await assertInStep(s);

  // two journals on the receipt's date that cancel out; the reversal keeps the party lines
  const journals = await journalsOf(id);
  assert.deepEqual(journals.map((j) => [j.type, j.date, j.narration]), [
    ['import.voucher_reversed', '2026-05-08', 'Reversal of imported Receipt R-1: Paid by 102'],
    ['import.voucher_corrected', '2026-05-08', 'Correction of imported Receipt R-1: Paid by 102'],
  ]);
  assert.deepEqual(journals[0].lines, [{ code: '1200', amount: 2000, party: s.u101 }, { code: hdfc, amount: -2000, party: null }]);
  assert.deepEqual(journals[1].lines, [{ code: '1200', amount: -2000, party: s.u102 }, { code: hdfc, amount: 2000, party: null }]);
  assert.equal(journals.flatMap((j) => j.lines).reduce((t, l) => t + l.amount, 0), 0);

  // the voucher now shows its corrected lines
  const now = await voucher(s, 'R-1');
  assert.deepEqual([now.status, now.pending_correction_id, now.narration], ['corrected', null, 'Imported Receipt R-1: Maintenance received']);
  assert.deepEqual(now.lines.map((l) => [l.code, l.party_name, l.amount]), [[hdfc, null, 2000], ['1200', 'Flat 102', -2000]]);
  const row = (await db.query('SELECT journal_entry_id, status FROM book_import_vouchers WHERE id = $1', [r1.id])).rows[0];
  assert.deepEqual(row, { journal_entry_id: journals[1].id, status: 'corrected' });

  // the audit trail is the import's; only the preparer hears of it, no resident does
  const audit = (await db.query(`SELECT action, reason, new_value FROM audit_logs WHERE entity_type = 'books_import' AND entity_id = $1
    AND action LIKE 'books_import.correction%' ORDER BY "timestamp", action DESC`, [await importId(s)])).rows;
  assert.deepEqual(audit.map((a) => [a.action, a.new_value.correction]), [['books_import.correction_proposed', id], ['books_import.correction_approved', id]]);
  assert.equal(audit[0].reason, 'Paid by 102');
  const created = (await db.query('SELECT id, user_id, kind, title FROM notifications')).rows.filter((n) => !notesBefore.has(n.id));
  assert.deepEqual(created.map((n) => [n.user_id, n.kind, n.title]), [[s.ca, 'books_import', 'Correction approved: Receipt R-1']]);
});

test('removing a duplicate voucher', async () => {
  const s = await society();
  await approve(s);
  const p3 = await voucher(s, 'P-3');
  const id = await correct(s, p3.id, [], 'Entered twice');
  assert.equal((await trialBalance(s))['HDFC Bank'], 23000);
  const now = await voucher(s, 'P-3');
  assert.deepEqual([now.status, now.lines], ['removed', []]);
  const journals = await journalsOf(id);
  assert.deepEqual(journals.map((j) => [j.type, j.date]), [['import.voucher_reversed', '2026-07-01']]);
  await assert.rejects(propose(s.ca, p3.id, [], 'Again'), { message: 'This voucher was removed' });
  await assertInStep(s);
});

test('a voucher corrected twice reverses the latest version', async () => {
  const s = await society();
  await approve(s);
  const amc = await codeOf(s, 'Lift AMC');
  const om = await vendorOf(s, 'Om Electricals');
  const j1 = await voucher(s, 'J-1');
  await correct(s, j1.id, [{ code: amc, amount: 12000 }, { vendor_id: om, amount: -12000 }], 'The AMC was 12,000');
  const second = await correct(s, j1.id, [{ code: amc, amount: 11000 }, { vendor_id: om, amount: -11000 }], 'It was 11,000 after all');
  assert.equal((await trialBalance(s))['Lift AMC'], 11000);
  const [reversal] = await journalsOf(second);
  assert.deepEqual(reversal.lines, [{ code: '2000', amount: 12000, party: om }, { code: amc, amount: -12000, party: null }]);

  // Om Electricals now ends on 1,000 owed: its opening payable follows (the 2,000 one is voided)
  assert.equal(partyBalance(await parties(s, 'vendor'), 'Om Electricals'), 1000);
  assert.deepEqual(await vendorPayables(om), [['voided', 2000], ['approved', 1000]]);
  await assertInStep(s);
});

test("correcting the opening changes a flat's dues", async () => {
  const s = await society();
  await approve(s);
  const iae = await codeOf(s, 'Income & Expenditure Account');
  const opening = await voucher(s, 'opening');
  assert.deepEqual([opening.date, opening.voucher_no, opening.narration], ['2026-03-31', null, 'Imported opening balances as on 31-Mar-2026']);
  const lines = asInput(opening.lines).map((l) => (l.unit_id === s.u101 ? { ...l, amount: 4500 } : l.code === iae ? { ...l, amount: -217500 } : l));
  // the fixed-asset and accumulated depreciation lines are copied unchanged, so the opening can be corrected
  assert.ok(lines.some((l) => l.code === '1590'));
  const id = await correct(s, opening.id, lines, 'Sharma owed 4,500');

  assert.deepEqual(await openingBills(s.u101), [['OB-0001', 4000, 4000, 'issued'], ['OB-0003', 500, 500, 'issued']]);
  assert.equal(partyBalance(await parties(s, 'flat'), 'Flat 101'), 4500);
  const journals = await journalsOf(id);
  assert.deepEqual(journals.map((j) => [j.type, j.date, j.narration]), [
    ['import.voucher_reversed', '2026-03-31', 'Reversal of imported opening balances: Sharma owed 4,500'],
    ['import.voucher_corrected', '2026-03-31', 'Correction of imported opening balances: Sharma owed 4,500'],
  ]);
  await assertInStep(s);
});

test('vendor payables follow while unpaid', async () => {
  const s = await society();
  await approve(s);
  const iae = await codeOf(s, 'Income & Expenditure Account');
  const reopen = async (shiv, iaeAmount, reason) => {
    const opening = await voucher(s, 'opening');
    const lines = asInput(opening.lines).map((l) => (l.vendor_id === s.vendor ? { ...l, amount: shiv } : l.code === iae ? { ...l, amount: iaeAmount } : l));
    return propose(s.ca, opening.id, lines, reason);
  };
  await decide(s.secretary, await reopen(-9000, -216000, 'Shiv Lifts was owed 9,000'), true);
  assert.deepEqual(await vendorPayables(s.vendor), [['voided', 8000], ['approved', 9000]]);
  assert.equal(partyBalance(await parties(s, 'vendor'), 'Shiv Lifts'), 9000);

  // once the payable is paid in the app, a correction cannot change the vendor's balance
  const payable = (await db.query(`SELECT id FROM expenses WHERE vendor_id = $1 AND is_opening_balance AND status = 'approved'`, [s.vendor])).rows[0].id;
  await q(s.treasurer, `SELECT public.record_vendor_payment($1,3000,0,'neft','UTR-SL','2026-11-01')`, [payable]);
  const late = await reopen(-10000, -215000, 'Shiv Lifts was owed 10,000');
  await assert.rejects(decide(s.secretary, late, true), { message: 'The opening payable of Shiv Lifts is already paid: record the difference in the app' });
  assert.equal((await db.query('SELECT status FROM book_import_corrections WHERE id = $1', [late])).rows[0].status, 'submitted');
  assert.deepEqual(await vendorPayables(s.vendor), [['voided', 8000], ['approved', 9000]]);

  // a correction that leaves the vendor's balance as it is does not touch its paid payable
  await val(s.ca, 'SELECT public.withdraw_import_correction($1)', [late]);
  const opening = await voucher(s, 'opening');
  const lines = asInput(opening.lines).map((l) => (l.unit_id === s.u101 ? { ...l, amount: 4200 } : l.code === iae ? { ...l, amount: -216200 } : l));
  await decide(s.secretary, await propose(s.ca, opening.id, lines, 'Sharma owed 4,200'), true);
  assert.deepEqual(await vendorPayables(s.vendor), [['voided', 8000], ['approved', 9000]]);
  assert.deepEqual((await openingBills(s.u101)).map((b) => b[1]), [4000, 200]);
  await assertInStep(s);
});

test('rules', async () => {
  const s = await society();
  await q(s.secretary, 'SELECT public.set_accountant($1,$2,true)', [s.societyId, s.treasurer]);
  await approve(s);
  const hdfc = await codeOf(s, 'HDFC Bank');
  const r1 = await voucher(s, 'R-1');
  const toFlat102 = [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }];

  // only the preparer role proposes; the proposer cannot approve; only the committee decides
  await assert.rejects(propose(s.r101, r1.id, toFlat102, 'Paid by 102'), { message: "Only the society's CA or accountant can correct an imported voucher" });
  const mine = await propose(s.treasurer, r1.id, toFlat102, 'Paid by 102');
  await assert.rejects(decide(s.treasurer, mine, true), { message: 'You submitted this; another committee member must approve it' });
  await assert.rejects(decide(s.ca, mine, true), { message: 'Only the society committee can approve a correction' });

  // one waiting correction per voucher; withdrawing it makes way for another
  await assert.rejects(propose(s.ca, r1.id, toFlat102, 'Paid by 102'), { message: 'A correction for this voucher is already waiting' });
  await val(s.treasurer, 'SELECT public.withdraw_import_correction($1)', [mine]);
  await assert.rejects(val(s.treasurer, 'SELECT public.withdraw_import_correction($1)', [mine]), { message: 'Only a waiting correction can be withdrawn' });
  await assert.rejects(decide(s.secretary, mine, true), { message: 'This correction is not waiting for approval' });

  // a rejection needs a reason, and the preparer is told it
  const again = await propose(s.ca, r1.id, toFlat102, 'Paid by 102');
  await assert.rejects(decide(s.secretary, again, false), { message: 'Give a reason for rejecting' });
  await decide(s.secretary, again, false, '101 paid it');
  const told = (await db.query(`SELECT title FROM notifications WHERE user_id = $1 AND kind = 'books_import' AND title LIKE 'Correction%'`, [s.ca])).rows;
  assert.deepEqual(told, [{ title: 'Correction to Receipt R-1 sent back: 101 paid it' }]);
  const states = (await db.query('SELECT status FROM book_import_corrections WHERE voucher_id = $1 ORDER BY created_at', [r1.id])).rows;
  assert.deepEqual(states.map((c) => c.status), ['withdrawn', 'rejected']);
  const actions = (await db.query(`SELECT action FROM audit_logs WHERE entity_type = 'books_import' AND entity_id = $1
    AND action LIKE 'books_import.correction%' ORDER BY "timestamp"`, [await importId(s)])).rows.map((a) => a.action);
  assert.deepEqual(actions, ['books_import.correction_proposed', 'books_import.correction_withdrawn', 'books_import.correction_proposed',
    'books_import.correction_rejected']);

  // the lines
  const rejects = (lines, message, reason = 'Fix', v = r1) => assert.rejects(propose(s.ca, v.id, lines, reason), { message });
  await rejects(toFlat102, 'Give a reason for the correction', '');
  await rejects(toFlat102, 'Give a reason for the correction', '   ');
  await rejects([{ code: hdfc, amount: 2000 }, { code: '1200', amount: -2000 }], "Use a flat or vendor for members' and vendors' balances");
  await rejects([{ code: hdfc, amount: 2000 }, { code: '2300', amount: -2000 }], "Use a flat or vendor for members' and vendors' balances");
  await rejects([{ code: hdfc, amount: 2000 }, { amount: -2000 }], 'Each line needs one of a ledger, a flat or a vendor');
  await rejects([{ code: hdfc, amount: 2000 }, { code: '1100', unit_id: s.u102, amount: -2000 }], 'Each line needs one of a ledger, a flat or a vendor');
  await rejects([{ code: hdfc, amount: 2000 }, { unit_id: crypto.randomUUID(), amount: -2000 }], 'Each line needs one of a ledger, a flat or a vendor');
  await rejects([{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -1990 }], 'Debits and credits must be equal (difference ₹10.00)');

  // lines on fixed-asset ledgers belong to the asset register
  const j2 = await voucher(s, 'J-2');
  const fixedAsset = 'This voucher has fixed-asset lines: correct it in the asset register';
  await rejects([{ code: '1500', amount: 40000 }, { code: hdfc, amount: -40000 }], fixedAsset, 'Motor was 40,000', j2);
  await rejects([], fixedAsset, 'Entered twice', j2);
  await rejects([{ code: '1510', amount: 2000 }, { unit_id: s.u101, amount: -2000 }], fixedAsset);
  assert.deepEqual((await voucher(s, 'J-2')).status, 'posted');
});

test('the voucher list searches numbers, narrations, ledgers and parties', async () => {
  const s = await society();
  await approve(s);
  const nos = async (search) => (await vouchers(s, search)).map((v) => v.voucher_no ?? v.voucher_type);
  assert.deepEqual(await nos(null), ['Opening', 'B-1', 'B-2', 'R-1', 'J-1', 'P-2', 'P-3', 'J-2']);
  assert.deepEqual(await nos('r-1'), ['R-1']);
  assert.deepEqual(await nos('SECURITY'), ['P-3']);
  assert.deepEqual(await nos('lift amc'), ['J-1']);
  assert.deepEqual(await nos('om electricals'), ['J-1', 'P-2']);
  assert.deepEqual(await nos('flat 102'), ['Opening', 'B-2']);
  assert.deepEqual((await val(s.ca, 'SELECT public.books_import_vouchers($1,NULL,2)', [s.societyId])).length, 2);
  const outsider = await society();
  await assert.rejects(vouchers(s, null, outsider.ca), { message: "You do not have access to this society's accounts" });
  assert.deepEqual(await vouchers(outsider), []);
});

test('a correction for a locked year lands on the first open day', async () => {
  const s = await society();
  await approve(s, shiftYear(SAMPLE, -1));
  const proposal = await val(s.secretary, `SELECT public.lock_financial_year($1,'2026-03-31','Audited by the CA')`, [s.societyId]);
  await val(s.treasurer, 'SELECT public.decide_adjustment($1,true)', [proposal.id]);
  const hdfc = await codeOf(s, 'HDFC Bank');
  const r1 = await voucher(s, 'R-1');
  assert.equal(r1.date, '2025-05-08');
  const id = await correct(s, r1.id, [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }], 'Paid by 102');
  const journals = await journalsOf(id);
  assert.deepEqual(journals.map((j) => [j.type, j.date, j.narration]), [
    ['import.voucher_reversed', '2026-04-01', 'Reversal of imported Receipt R-1: Paid by 102 [for 08-May-2025]'],
    ['import.voucher_corrected', '2026-04-01', 'Correction of imported Receipt R-1: Paid by 102 [for 08-May-2025]'],
  ]);
  await assertInStep(s);
});

test('imported entries are never edited in place', async () => {
  const s = await society();
  await approve(s);
  const snapshot = async () => ({
    journals: (await db.query(`SELECT id, entry_number, entry_date::text, reference_event_type, reference_event_id, narration
      FROM journal_entries WHERE society_id = $1 ORDER BY id`, [s.societyId])).rows,
    lines: (await db.query(`SELECT id, account_id, journal_entry_id, date::text, amount::text, balance_after::text, narration, party_key
      FROM ledger_entries WHERE society_id = $1 ORDER BY id`, [s.societyId])).rows,
  });
  const before = await snapshot();
  const hdfc = await codeOf(s, 'HDFC Bank');
  const r1 = await voucher(s, 'R-1');
  const original = before.journals.find((j) => j.reference_event_id === r1.id);
  assert.equal(original.reference_event_type, 'import.voucher');

  await correct(s, r1.id, [{ code: hdfc, amount: 2000 }, { unit_id: s.u102, amount: -2000 }], 'Paid by 102');
  await correct(s, r1.id, [{ code: hdfc, amount: 2000 }, { unit_id: s.u103, amount: -2000 }], 'Paid by 103, in fact');
  await correct(s, (await voucher(s, 'P-3')).id, [], 'Entered twice');

  // every journal and line that existed is still there, unchanged; the original R-1 among them
  const after = await snapshot();
  const keep = (rows, ids) => rows.filter((r) => ids.has(r.id));
  assert.deepEqual(keep(after.journals, new Set(before.journals.map((j) => j.id))), before.journals);
  assert.deepEqual(keep(after.lines, new Set(before.lines.map((l) => l.id))), before.lines);
  assert.deepEqual(after.lines.filter((l) => l.journal_entry_id === original.id).map((l) => [l.amount, l.party_key]).sort(),
    [['-2000.00', s.u101], ['2000.00', null]]);
  // and every journal still balances
  const unbalanced = (await db.query(`SELECT journal_entry_id FROM ledger_entries WHERE society_id = $1
    GROUP BY journal_entry_id HAVING sum(amount) <> 0`, [s.societyId])).rows;
  assert.deepEqual(unbalanced, []);
  await assertInStep(s);
});

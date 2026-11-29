// 047: the bank statement match finds cheques by number and amount (from the payment date to 15 days after), and the
// paths without a dialog (verify all matched, record a credit for a flat) verify for whoever keeps the books, the
// Accountant included. A matched cheque counts as Cleared; the late fee waiver follows the bank line's date.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment, utr12 } from './payment-helpers.mjs';

let db;
const ids = {};
let today; // the society's today (India), as YYYY-MM-DD
let D; // the bills' due date: 10 days ago
let files = 0;

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const payment = async (id) => (await db.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
const bill = async (unit) => (await db.query('SELECT * FROM bills WHERE unit_id = $1', [unit])).rows[0];
const line = async (text) => (await db.query(
  'SELECT * FROM bank_transactions WHERE bank_account_id = $1 AND description LIKE $2', [ids.bank, `%${text}%`])).rows[0];
const statement = (user, lines) => {
  files += 1;
  return val(user, `SELECT public.import_bank_statement($1,$2,'hdfc',$3)`,
    [ids.bank, `stmt-${files}.csv`, JSON.stringify(lines.map((l) => ({ debit: 0, ...l })))]);
};
const verifyMatched = (user) => val(user, 'SELECT public.verify_matched_payments($1)', [ids.societyId]);
const cheque = (owner, unit, no, amount, date) => submitPayment(db, owner, {
  unitId: unit, method: 'cheque', amount, date,
  details: { cheque_number: no, cheque_bank: 'HDFC Bank', cheque_date: date },
});
const upi = (owner, unit, n, amount, date) => submitPayment(db, owner, { unitId: unit, amount, date, details: { reference: utr12(n) } });
const waiverJournal = async (paymentId) => Object.fromEntries((await db.query(
  `SELECT a.code, sum(l.amount)::numeric AS amount FROM journal_entries j
   JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
   WHERE j.reference_event_type = 'bill.late_fee_waived' AND j.reference_event_id = $1 GROUP BY a.code`, [paymentId]))
  .rows.map((r) => [r.code, Number(r.amount)]));

const FLATS = ['101', '102', '103', '104', '105', '106', '107', '108', '109'];

before(async () => {
  db = await createDb();
  today = (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
  D = addDays(today, -10);
  ids.secretary = await createUser(db, 'sec@chqmatch.test');
  ids.societyId = await asUser(db, ids.secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Cheque Heights','Road','Pune','Maharashtra','411001','sec@chqmatch.test','9876500001') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify(
      FLATS.map((n) => ({ unit_number: n, unit_type: '2BHK', carpet_area_sqft: 650 })))]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate, tax_rate_percent) VALUES
                      ($1,'Maintenance charges','flat_per_unit',2000,18), ($1,'Sinking fund','per_sqft',0.5,0)`, [id]);
    for (const n of FLATS) {
      await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
                        SELECT $1,$2,'resident_owner',id,$3 FROM units WHERE society_id=$1 AND unit_number=$4`,
      [id, `o${n}@chqmatch.test`, ids.secretary, n]);
    }
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'cm@chqmatch.test','committee_member',$2)`,
      [id, ids.secretary]);
    return id;
  });
  for (const n of FLATS) {
    ids[`o${n}`] = await createUser(db, `o${n}@chqmatch.test`);
    await asUser(db, ids[`o${n}`], (tx) => tx.query('SELECT public.claim_my_invites()'));
    ids[`u${n}`] = (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [ids.societyId, n])).rows[0].id;
  }
  ids.cm = await createUser(db, 'cm@chqmatch.test');
  await asUser(db, ids.cm, (tx) => tx.query('SELECT public.claim_my_invites()'));

  await db.query(`UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = 'pro'), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
   WHERE society_id = $1`, [ids.societyId]);
  await db.query(`UPDATE society_settings SET late_fee_type = 'percentage', late_fee_amount = 10 WHERE society_id = $1`, [ids.societyId]);
  ids.bank = await val(ids.secretary, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary)
    VALUES ($1,'HDFC Bank','50100077770000','HDFC0000123','Baner',true) RETURNING id`, [ids.societyId]);

  // Every flat: one bill of 2,685 due 10 days ago, charged the 10% late fee (268.50) the day after
  await q(ids.secretary, 'SELECT public.generate_bills($1,$2::date,$3::date,$4::date)',
    [ids.societyId, addDays(D, -20), addDays(D, -1), D]);
  await db.query('SELECT public.run_late_fees($1, $2::date)', [ids.societyId, addDays(D, 1)]);
  assert.equal(Number((await bill(ids.u101)).balance_due), 2953.5);
});

test('a statement credit with the cheque number and amount matches the cheque', async () => {
  ids.chq = await cheque(ids.o101, ids.u101, '004512', 5000, addDays(today, -2));
  const r = await statement(ids.secretary, [{ date: today, description: 'CHQ DEP 004512 RAVI', credit: 5000 }]);
  assert.equal(r.matched, 1);
  const l = await line('004512');
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id, l.is_reconciled], ['payment', 'cheque', ids.chq, true]);
  assert.equal((await payment(ids.chq)).status, 'pending_verification', 'matched, not yet verified');
});

test('the number without the amount does not match', async () => {
  const id = await cheque(ids.o102, ids.u102, '004513', 5100, addDays(today, -2));
  await statement(ids.secretary, [{ date: today, description: 'CHQ DEP 004513 SHAH', credit: 5099 }]);
  const l = await line('004513');
  assert.deepEqual([l.match_kind, l.reconciled_payment_id, l.suggested_kind], [null, null, null]);
  // nor a longer number that only contains it
  await statement(ids.secretary, [{ date: today, description: 'NEFT 90045130 SHAH', credit: 5100 }]);
  assert.equal((await line('90045130')).match_kind, null);
  assert.equal((await payment(id)).status, 'pending_verification');
});

test('a cheque credit 20 days later is not matched or suggested', async () => {
  await cheque(ids.o103, ids.u103, '004514', 5200, addDays(today, -20));
  await statement(ids.secretary, [{ date: today, description: 'CHQ DEP 004514 IYER', credit: 5200 }]);
  const l = await line('004514');
  assert.deepEqual([l.match_kind, l.reconciled_payment_id, l.suggested_kind, l.suggested_id], [null, null, null, null]);
});

test('a cheque credit of the same amount within 15 days, without the number, is suggested', async () => {
  const id = await cheque(ids.o104, ids.u104, '004515', 5300, addDays(today, -12));
  await statement(ids.secretary, [{ date: today, description: 'CLEARING CREDIT KAPOOR', credit: 5300 }]);
  const l = await line('KAPOOR');
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, 'payment', id]);
});

test('verify all matched clears the cheque', async () => {
  const r = await verifyMatched(ids.secretary);
  assert.deepEqual([r.verified, r.payment_ids, Number(r.late_fee_waived)], [1, [ids.chq], 0]);
  const p = await payment(ids.chq);
  assert.equal(p.status, 'verified');
  assert.match(p.receipt_number, /^RCPT-/);
  assert.ok(p.cleared_at instanceof Date);
  assert.equal(p.cleared_by, ids.secretary);
  assert.equal(p.verified_by, ids.secretary);
  assert.match(p.verification_notes, /^Found in bank statement of /);
  assert.equal((await bill(ids.u101)).status, 'paid');
});

test('verify all matched waives a late fee by the bank date', async () => {
  // The member dated the UPI payment 2 days after the due date, but the bank shows it on the due date: on time.
  // The verify dialog (the member's date) offers nothing; the bank line's date waives the whole 268.50.
  const id = await upi(ids.o105, ids.u105, 105, 2685, addDays(D, 2));
  assert.deepEqual(await val(ids.secretary, 'SELECT public.payment_late_fee_waiver($1)', [id]), []);
  await statement(ids.secretary, [{ date: D, description: `UPI/${utr12(105)}/Flat 105`, credit: 2685 }]);
  assert.equal((await line(utr12(105))).reconciled_payment_id, id);

  // A cheque dated before the due date but credited 3 days after it: the bank date is late, so no waiver
  const late = await cheque(ids.o106, ids.u106, '004516', 2685, addDays(D, -1));
  assert.equal((await val(ids.secretary, 'SELECT public.payment_late_fee_waiver($1)', [late]))[0].amount, 268.5);
  await statement(ids.secretary, [{ date: addDays(D, 3), description: 'CHQ 004516 CLG', credit: 2685 }]);
  assert.equal((await line('004516')).reconciled_payment_id, late);

  const r = await verifyMatched(ids.secretary);
  assert.deepEqual([r.verified, [...r.payment_ids].sort(), Number(r.late_fee_waived)], [2, [id, late].sort(), 268.5]);

  const p = await payment(id);
  assert.deepEqual([p.status, Number(p.late_fee_waived)], ['verified', 268.5]);
  const b = await bill(ids.u105);
  assert.deepEqual([b.status, Number(b.interest_or_late_fee), Number(b.balance_due)], ['paid', 0, 0]);
  assert.deepEqual(await waiverJournal(id), { 1200: -268.5, 4100: 268.5 });

  const pl = await payment(late);
  assert.deepEqual([pl.status, Number(pl.late_fee_waived)], ['verified', 0]);
  assert.ok(pl.cleared_at instanceof Date);
  const bl = await bill(ids.u106);
  assert.deepEqual([Number(bl.interest_or_late_fee), Number(bl.balance_due)], [268.5, 268.5]);
  assert.deepEqual(await waiverJournal(late), {});
});

test('the Accountant (committee member) verifies all matched', async () => {
  const id = await upi(ids.o107, ids.u107, 107, 1000, today);
  await assert.rejects(statement(ids.cm, [{ date: today, description: `UPI/${utr12(107)}/Flat 107`, credit: 1000 }]),
    /Bank account not found/);
  await assert.rejects(verifyMatched(ids.cm), /Only the committee or the Accountant can verify payments/);

  await q(ids.secretary, 'SELECT public.set_accountant($1,$2,true)', [ids.societyId, ids.cm]);
  await statement(ids.cm, [{ date: today, description: `UPI/${utr12(107)}/Flat 107`, credit: 1000 }]);
  const r = await verifyMatched(ids.cm);
  assert.deepEqual([r.verified, r.payment_ids], [1, [id]]);
  const p = await payment(id);
  assert.deepEqual([p.status, p.verified_by, p.cleared_at], ['verified', ids.cm, null]);
});

test('the Accountant records an unknown credit for a flat and it is verified at once', async () => {
  await statement(ids.cm, [{ date: today, description: 'NEFT-UNKNOWN DEPOSITOR', credit: 2953.5 }]);
  const l = await line('UNKNOWN DEPOSITOR');
  const r = await val(ids.cm, 'SELECT public.record_bank_receipt($1,$2)', [l.id, ids.u108]);
  assert.equal(r.status, 'verified');
  assert.match(r.receipt_number, /^RCPT-/);
  const p = await payment(r.payment_id);
  assert.deepEqual([p.status, p.verified_by, p.entered_as, p.entered_by, p.user_id, p.verification_notes],
    ['verified', ids.cm, 'committee', ids.cm, ids.o108, 'Received in bank; recorded by the committee from the statement']);
  assert.equal(p.payment_date.toISOString().slice(0, 10), today);
  const after = await line('UNKNOWN DEPOSITOR');
  assert.deepEqual([after.match_kind, after.match_method, after.reconciled_payment_id, after.match_note],
    ['payment', 'recorded', r.payment_id, 'Recorded for flat 108']);
  assert.equal((await bill(ids.u108)).status, 'paid');
  // the owner cannot withdraw what the books recorded from the statement
  await assert.rejects(q(ids.o108, 'SELECT public.withdraw_payment($1)', [r.payment_id]), /You can withdraw only your own payment/);
});


// ---------------------------------------------------------------- I3: cash never comes through the bank
test('a pending cash entry is neither suggested for nor linked to a bank credit (I3)', async () => {
  const cash = await submitPayment(db, ids.o109, { unitId: ids.u109, method: 'cash', amount: 777, date: today,
    details: { received_by_name: 'Ravi Watchman' } });
  await statement(ids.secretary, [{ date: today, description: 'CASH DEPOSIT BRANCH', credit: 777 }]);
  const l = await line('CASH DEPOSIT BRANCH');
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, null, null]);
  await assert.rejects(q(ids.secretary, 'SELECT public.link_bank_line($1,$2,$3)', [l.id, 'payment', cash]),
    (e) => e.message === 'Cash does not come through the bank');
  assert.equal((await line('CASH DEPOSIT BRANCH')).match_kind, null);
  // the same credit links to a UPI payment of that amount
  const upiId = await upi(ids.o109, ids.u109, 109, 777, today);
  await q(ids.secretary, 'SELECT public.link_bank_line($1,$2,$3)', [l.id, 'payment', upiId]);
  assert.equal((await line('CASH DEPOSIT BRANCH')).reconciled_payment_id, upiId);
});

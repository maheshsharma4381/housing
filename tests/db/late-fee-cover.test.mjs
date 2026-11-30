// 047: late fees follow the date a member paid. A pending payment dated on or before a bill's due date stops that
// bill's late fee (in full or in part); a fee charged before such a payment was reported can be waived when the
// payment is verified (Dr 4100 / Cr 1200 with the flat as party, bill.late_fee_waived).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment } from './payment-helpers.mjs';

let db;
let today; // the society's today (India), as YYYY-MM-DD
let D; // the due date of the bills: 10 days ago, so payments dated around it are allowed
let n = 0;

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const lateFees = (soc, asOf) => db.query('SELECT public.run_late_fees($1, $2::date)', [soc, asOf]);
const bills = async (unit) => (await db.query(
  'SELECT * FROM bills WHERE unit_id = $1 ORDER BY due_date, bill_number', [unit])).rows;
const payment = async (id) => (await db.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
const money = (x) => Number(x);
const ledger = async (soc, code) => money((await db.query(
  `SELECT coalesce(sum(l.amount), 0) AS s FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
   WHERE l.society_id = $1 AND a.code = $2`, [soc, code])).rows[0].s);

/** A society with one flat (2,685 a bill: 2,000 + 18% GST + 0.5 x 650 sq.ft), its secretary and the flat's owner. */
async function society({ feeType = 'percentage', fee = 10 } = {}) {
  n += 1;
  const tag = `lf${n}`;
  const sec = await createUser(db, `sec@${tag}.test`);
  const soc = await asUser(db, sec, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
      [`Late Fee ${n} CHS`, `sec@${tag}.test`])).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101', unit_type: '2BHK', carpet_area_sqft: 650 }])]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate, tax_rate_percent) VALUES
                      ($1,'Maintenance charges','flat_per_unit',2000,18), ($1,'Sinking fund','per_sqft',0.5,0)`, [id]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
                      SELECT $1,$2,'resident_owner',id,$3 FROM units WHERE society_id=$1 AND unit_number='101'`, [id, `o101@${tag}.test`, sec]);
    return id;
  });
  await db.query('UPDATE society_settings SET late_fee_type = $2, late_fee_amount = $3 WHERE society_id = $1', [soc, feeType, fee]);
  const owner = await createUser(db, `o101@${tag}.test`);
  await asUser(db, owner, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const unit = (await db.query(`SELECT id FROM units WHERE society_id = $1 AND unit_number = '101'`, [soc])).rows[0].id;
  return { soc, sec, owner, unit };
}

/** One bill for the flat, due on `due`. */
const bill = (s, due, start = addDays(due, -20)) =>
  q(s.sec, 'SELECT public.generate_bills($1,$2::date,$3::date,$4::date)', [s.soc, start, addDays(due, -1), due]);
const pay = (s, amount, date) => submitPayment(db, s.owner, { unitId: s.unit, amount, date });
const waiver = (s, id) => val(s.sec, 'SELECT public.payment_late_fee_waiver($1)', [id]);

before(async () => {
  db = await createDb();
  today = (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
  D = addDays(today, -10);
});

test('a pending payment dated on or before the due date stops the late fee', async () => {
  const s = await society();
  await bill(s, D);
  await pay(s, 2685, D);
  await lateFees(s.soc, addDays(D, 1));
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due), b.late_fee_applied_at], ['overdue', 0, 2685, null]);
});

test('a payment dated after the due date does not', async () => {
  const s = await society();
  await bill(s, D);
  await pay(s, 2685, addDays(D, 1));
  await lateFees(s.soc, addDays(D, 1));
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due)], ['overdue', 268.5, 2953.5]);
  assert.notEqual(b.late_fee_applied_at, null);
});

test('part of the bill covered: the percentage fee is on the rest', async () => {
  const s = await society();
  await bill(s, D);
  await pay(s, 1000, addDays(D, -1));
  await lateFees(s.soc, addDays(D, 1));
  const [b] = await bills(s.unit);
  assert.equal(money(b.interest_or_late_fee), 168.5);
  assert.equal(await ledger(s.soc, '4100'), -168.5);
});

test('a flat fee is charged in full when anything is uncovered', async () => {
  const s = await society({ feeType: 'flat', fee: 100 });
  await bill(s, D);
  await pay(s, 1000, D);
  await lateFees(s.soc, addDays(D, 1));
  const [b] = await bills(s.unit);
  assert.equal(money(b.interest_or_late_fee), 100);
});

test('one payment is not counted twice across two bills', async () => {
  const s = await society();
  await bill(s, D);
  await bill(s, addDays(D, 5), addDays(D, -15));
  await pay(s, 2685, addDays(D, -1)); // on time for both bills, but it pays only one of them
  await lateFees(s.soc, addDays(D, 1));
  let [b1, b2] = await bills(s.unit);
  assert.deepEqual([b1.status, money(b1.interest_or_late_fee)], ['overdue', 0]);
  assert.deepEqual([b2.status, money(b2.interest_or_late_fee)], ['issued', 0], 'the second bill is not due yet');
  await lateFees(s.soc, addDays(D, 6));
  [b1, b2] = await bills(s.unit);
  assert.deepEqual([money(b1.interest_or_late_fee), b1.late_fee_applied_at], [0, null], 'the first bill stays covered');
  assert.deepEqual([b2.status, money(b2.interest_or_late_fee)], ['overdue', 268.5]);
});

test('a late payment fills its bill, so an on-time one reaches the next bill', async () => {
  // As verify_payment allocates them: the first payment (late for bill 1) pays bill 1; the run charges bill 1
  // 268.50 first, so the second (on time for bill 2) pays that fee, then 2,416.50 of bill 2. Without the first
  // filling bill 1, the second would be spent there and bill 2 would carry the full 268.50.
  const s = await society();
  await bill(s, D);
  await bill(s, addDays(D, 5), addDays(D, -15));
  await pay(s, 2685, addDays(D, 1));
  await pay(s, 2685, addDays(D, 2));
  await lateFees(s.soc, addDays(D, 6));
  const [b1, b2] = await bills(s.unit);
  assert.equal(money(b1.interest_or_late_fee), 268.5);
  assert.deepEqual([b2.status, money(b2.interest_or_late_fee)], ['overdue', 26.85]); // 10% of the 268.50 uncovered
});

test('the older bill is charged first, whatever order the bills were made in (P13)', async () => {
  // The later bill (due D+5) is made first, so it comes first in the table. A pending 5,370 dated D+3 is late for
  // bill 1 (due D) and on time for bill 2. Bill 1 must take its 268.50 fee before the cover walk reaches bill 2:
  // then bill 1 takes 2,953.50 and bill 2 is covered 2,416.50, so its fee is 10% of the 268.50 left. Charging bill 2
  // first would see bill 1 without its fee and cover bill 2 in full.
  const s = await society();
  await bill(s, addDays(D, 5), addDays(D, -15));
  await bill(s, D);
  await pay(s, 5370, addDays(D, 3));
  await lateFees(s.soc, addDays(D, 6));
  const [b1, b2] = await bills(s.unit);
  assert.equal(b1.due_date.toISOString().slice(0, 10), D);
  assert.equal(money(b1.interest_or_late_fee), 268.5);
  assert.deepEqual([b2.status, money(b2.interest_or_late_fee)], ['overdue', 26.85]);
});

test('a payment late for a bill pays its fee too before it reaches the next bill', async () => {
  // Bill 1 (due D) was charged 268.50; a pending 3,953.50 dated D+3 is late for bill 1 and on time for bill 2 (due D+5).
  // Allocation pays bill 1 in full, fee included (2,953.50), so only 1,000 reaches bill 2: the fee is 10% of 1,685.
  const s = await society();
  await bill(s, D);
  await bill(s, addDays(D, 5), addDays(D, -15));
  await lateFees(s.soc, addDays(D, 1));
  await pay(s, 3953.5, addDays(D, 3));
  await lateFees(s.soc, addDays(D, 6));
  const [b1, b2] = await bills(s.unit);
  assert.equal(money(b1.interest_or_late_fee), 268.5);
  assert.equal(money(b2.interest_or_late_fee), 168.5);
});

test('the waiver counts the fee a late bill takes first', async () => {
  // Both bills charged 268.50; a 5,370 payment dated D+3 is late for bill 1 (2,953.50 with its fee) and on time for
  // bill 2, which it covers 2,416.50 of: 268.50 less 10% of the 268.50 left is waived.
  const s = await society();
  await bill(s, D);
  await bill(s, addDays(D, 5), addDays(D, -15));
  await lateFees(s.soc, addDays(D, 1));
  await lateFees(s.soc, addDays(D, 6));
  const [, b2] = await bills(s.unit);
  assert.equal(money(b2.interest_or_late_fee), 268.5);
  const id = await pay(s, 5370, addDays(D, 3));
  assert.deepEqual((await waiver(s, id)).map((w) => [w.bill_id, money(w.amount)]), [[b2.id, 241.65]]);
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [id])).late_fee_waived), 241.65);
});

test('a rejected on-time payment lets the next night charge the fee', async () => {
  const s = await society();
  await bill(s, D);
  const id = await pay(s, 2685, D);
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 0);
  await q(s.sec, 'SELECT public.verify_payment($1, false, $2)', [id, 'Not in the bank statement']);
  await lateFees(s.soc, addDays(D, 2));
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [268.5, 2953.5]);
  assert.notEqual(b.late_fee_applied_at, null);
});

test('verifying a late-reported on-time payment offers and applies the waiver', async () => {
  const s = await society();
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1)); // charged: nobody had reported a payment yet
  let [b] = await bills(s.unit);
  assert.equal(money(b.interest_or_late_fee), 268.5);

  const id = await pay(s, 2685, addDays(D, -1));
  const offer = await waiver(s, id);
  assert.deepEqual(offer.map((w) => [w.bill_id, w.bill_number, money(w.amount)]), [[b.id, b.bill_number, 268.5]]);
  await assert.rejects(q(s.owner, 'SELECT public.payment_late_fee_waiver($1)', [id]), /committee or the Accountant/);

  const r = await val(s.sec, 'SELECT public.verify_payment($1, true)', [id]);
  assert.deepEqual([r.status, money(r.late_fee_waived), money(r.allocated), money(r.unallocated)], ['verified', 268.5, 2685, 0]);
  [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.total_amount), money(b.balance_due), money(b.amount_paid)],
    ['paid', 0, 2685, 0, 2685]);
  assert.equal(money((await payment(id)).late_fee_waived), 268.5);

  // Books: the fee and its waiver cancel out; the flat owes nothing
  assert.equal(await ledger(s.soc, '4100'), 0);
  assert.equal(await ledger(s.soc, '1200'), 0);
  const lines = (await db.query(
    `SELECT a.code, l.amount, l.party_key FROM journal_entries j JOIN ledger_entries l ON l.journal_entry_id = j.id
     JOIN accounts a ON a.id = l.account_id
     WHERE j.society_id = $1 AND j.reference_event_type = 'bill.late_fee_waived' ORDER BY a.code`, [s.soc])).rows;
  assert.deepEqual(lines.map((l) => [l.code, money(l.amount), l.party_key]), [['1200', -268.5, s.unit], ['4100', 268.5, null]]);
  const party = (await db.query(
    `SELECT coalesce(sum(amount), 0) AS s FROM public.party_entries($1) WHERE kind = 'flat' AND party_key = $2`, [s.soc, s.unit])).rows[0].s;
  assert.equal(money(party), 0);
  const log = (await db.query(`SELECT new_value FROM audit_logs WHERE action = 'payment.verified' AND entity_id = $1`, [id])).rows[0];
  assert.equal(money(log.new_value.late_fee_waived), 268.5);
  assert.equal(log.new_value.waived_on[0].bill_number, b.bill_number);
});

test('part payments on time: each waives its share of a percentage fee', async () => {
  const s = await society();
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1));
  const first = await pay(s, 1000, addDays(D, -2));
  const second = await pay(s, 1685, addDays(D, -1));
  assert.deepEqual((await waiver(s, first)).map((w) => money(w.amount)), [100]); // 268.50 less 10% of the 1,685 still uncovered
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [first])).late_fee_waived), 100);
  assert.deepEqual((await waiver(s, second)).map((w) => money(w.amount)), [168.5]);
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [second])).late_fee_waived), 168.5);
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due)], ['paid', 0, 0]);
  assert.equal(await ledger(s.soc, '4100'), 0);
  assert.equal(await ledger(s.soc, '1200'), 0);
  const journals = (await db.query(
    `SELECT reference_event_id FROM journal_entries WHERE society_id = $1 AND reference_event_type = 'bill.late_fee_waived'
     ORDER BY entry_number`, [s.soc])).rows.map((j) => j.reference_event_id);
  assert.deepEqual(journals, [first, second], 'one waiver journal per payment');
});

test('a flat fee is not waived for a part payment', async () => {
  const s = await society({ feeType: 'flat', fee: 100 });
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1));
  const id = await pay(s, 1000, D);
  assert.deepEqual(await waiver(s, id), []);
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [id])).late_fee_waived), 0);
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 100);
});

test('the waiver can be refused', async () => {
  const s = await society();
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1));
  const id = await pay(s, 2685, addDays(D, -1));
  const r = await val(s.sec, 'SELECT public.verify_payment($1, true, NULL, false)', [id]);
  assert.deepEqual([r.status, money(r.late_fee_waived)], ['verified', 0]);
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due)], ['overdue', 268.5, 268.5]);
  assert.equal(money((await payment(id)).late_fee_waived), 0);
  assert.equal(await ledger(s.soc, '4100'), -268.5);
  const n = (await db.query(`SELECT count(*)::int AS n FROM journal_entries WHERE society_id = $1 AND reference_event_type = 'bill.late_fee_waived'`, [s.soc])).rows[0].n;
  assert.equal(n, 0);
});

test('a payment dated after the due date gets no waiver', async () => {
  const s = await society();
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1));
  const id = await pay(s, 2685, addDays(D, 1));
  assert.deepEqual(await waiver(s, id), []);
  const r = await val(s.sec, 'SELECT public.verify_payment($1, true)', [id]);
  assert.equal(money(r.late_fee_waived), 0);
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 268.5);
});

// ---------------------------------------------------------------- I1: a part cover that falls away is charged
const lateFeeJournals = async (soc) => (await db.query(
  `SELECT j.reference_event_type AS t, sum(l.amount)::numeric AS a FROM journal_entries j
   JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
   WHERE j.society_id = $1 AND a.code = '4100' GROUP BY j.reference_event_type ORDER BY 1`, [soc])).rows
  .map((r) => [r.t, money(r.a)]);
const flatParty = async (s) => money((await db.query(
  `SELECT coalesce(sum(amount), 0) AS s FROM public.party_entries($1) WHERE kind = 'flat' AND party_key = $2`, [s.soc, s.unit])).rows[0].s);

test('a part cover that is rejected: the next night charges the rest of the fee, posted once (I1)', async () => {
  const s = await society();
  await bill(s, D);
  const fake = await pay(s, 2684, D);
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 0.1, '10% of the 1 rupee not covered');
  await q(s.sec, 'SELECT public.verify_payment($1, false, $2)', [fake, 'Not in the bank statement']);
  await lateFees(s.soc, addDays(D, 2));
  await lateFees(s.soc, addDays(D, 3)); // a second night adds nothing
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.total_amount), money(b.balance_due)],
    ['overdue', 268.5, 2953.5, 2953.5]);
  const items = (await db.query(`SELECT sum(amount)::numeric AS s FROM bill_items WHERE bill_id = $1 AND description = 'Late payment charge'`, [b.id])).rows[0].s;
  assert.equal(money(items), 268.5);
  assert.equal(await ledger(s.soc, '4100'), -268.5);
  assert.equal(await ledger(s.soc, '1200'), 2953.5);
  assert.equal(await flatParty(s), 2953.5);
  assert.deepEqual(await lateFeeJournals(s.soc), [['bill.late_fee', -0.1], ['bill.late_fee_added', -268.4]]);
});

test('a part cover verified keeps its share; a withdrawn one is charged (I1)', async () => {
  const s = await society();
  await bill(s, D);
  const first = await pay(s, 1000, addDays(D, -1));
  const second = await pay(s, 1000, addDays(D, -1));
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 68.5);
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [first])).late_fee_waived), 0);
  await q(s.owner, 'SELECT public.withdraw_payment($1)', [second]);
  await lateFees(s.soc, addDays(D, 2));
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [168.5, 1853.5], '10% of the 1,685 not paid on time');
  assert.equal(await ledger(s.soc, '4100'), -168.5);
  assert.equal(await ledger(s.soc, '1200'), 1853.5);
});

test('a bounced part cheque is charged too, and a waiver since then counts the cover already (I1)', async () => {
  const s = await society();
  await bill(s, D);
  const chq = await submitPayment(db, s.owner, { unitId: s.unit, method: 'cheque', amount: 1000, date: addDays(D, -1),
    details: { cheque_number: '300301', cheque_bank: 'HDFC Bank', cheque_date: addDays(D, -1) } });
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 168.5);
  // an on-time UPI for the rest, reported late: its waiver leaves 10% of the cheque's 1,000 charged
  const upi = await pay(s, 1685, addDays(D, -1));
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [upi])).late_fee_waived), 68.5);
  await q(s.sec, 'SELECT public.verify_payment($1, false, $2)', [chq, 'Insufficient funds']);
  await lateFees(s.soc, addDays(D, 2));
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [100, 1100]);
  assert.equal(await ledger(s.soc, '4100'), -100);
  assert.equal(await ledger(s.soc, '1200'), 1100);
});

test('an on-time payment verified after the charge with no waiver lowers what a bounced held cheque adds (N1)', async () => {
  // The cheque's 2,000 is held; the fee is 68.50 on the 685 left. A 600 UPI dated before the due date is verified
  // later: its waiver is 0 (68.50 less 10% of the 2,085 it leaves), so the hold stays. When the cheque bounces, what
  // was not paid on time is 2,085: the fee becomes 208.50, not 10% of 2,685.
  const s = await society();
  await bill(s, D);
  const chq = await submitPayment(db, s.owner, { unitId: s.unit, method: 'cheque', amount: 2000, date: addDays(D, -1),
    details: { cheque_number: '300303', cheque_bank: 'HDFC Bank', cheque_date: addDays(D, -1) } });
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 68.5);
  const upi = await pay(s, 600, addDays(D, -1));
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [upi])).late_fee_waived), 0);
  await q(s.sec, 'SELECT public.verify_payment($1, false, $2)', [chq, 'Insufficient funds']);
  await lateFees(s.soc, addDays(D, 2));
  await lateFees(s.soc, addDays(D, 3)); // a second night adds nothing
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [208.5, 2293.5], '10% of the 2,085 not paid on time');
  assert.equal(await ledger(s.soc, '4100'), -208.5);
  assert.equal(await ledger(s.soc, '1200'), 2293.5);
  assert.deepEqual(await lateFeeJournals(s.soc), [['bill.late_fee', -68.5], ['bill.late_fee_added', -140]]);
});

test('cancelling a bill whose fee was topped up reverses the whole fee (I1)', async () => {
  const s = await society();
  await bill(s, D);
  const fake = await pay(s, 2684, D);
  await lateFees(s.soc, addDays(D, 1));
  await q(s.sec, 'SELECT public.verify_payment($1, false, $2)', [fake, 'Not in the bank statement']);
  await lateFees(s.soc, addDays(D, 2));
  const [b] = await bills(s.unit);
  await q(s.sec, `SELECT public.cancel_bill($1, 'Raised in error')`, [b.id]);
  assert.equal(await ledger(s.soc, '4100'), 0);
  assert.equal(await ledger(s.soc, '1200'), 0);
  assert.equal(await flatParty(s), 0);
});

// ---------------------------------------------------------------- I4: the bank's date charges a fee the typed date skipped
let banks = 0;
async function withBank(s) {
  await db.query(`UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = 'pro'), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
   WHERE society_id = $1`, [s.soc]);
  banks += 1;
  s.bank = await val(s.sec, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary)
    VALUES ($1,'HDFC Bank',$2,'HDFC0000123','Baner',true) RETURNING id`, [s.soc, String(50100088880000 + banks)]);
  return s;
}
let files = 0;
const statement = (s, lines) => {
  files += 1;
  return val(s.sec, `SELECT public.import_bank_statement($1,$2,'hdfc',$3)`,
    [s.bank, `stmt-${files}.csv`, JSON.stringify(lines.map((l) => ({ debit: 0, ...l })))]);
};
const upiRef = (s, ref, amount, date) => submitPayment(db, s.owner, { unitId: s.unit, amount, date, details: { reference: ref } });

test('a placeholder dated the due date, credited in the bank 5 days later, is charged the fee (I4)', async () => {
  const s = await withBank(await society());
  await bill(s, D);
  const id = await upiRef(s, '411100000001', 2685, D);
  await lateFees(s.soc, addDays(D, 1));
  assert.equal((await bills(s.unit))[0].late_fee_applied_at, null, 'the typed date skipped the fee');
  await statement(s, [{ date: addDays(D, 5), description: 'UPI/411100000001/Flat 101', credit: 2685 }]);
  const r = await val(s.sec, 'SELECT public.verify_matched_payments($1)', [s.soc]);
  assert.deepEqual([r.verified, Number(r.late_fee_waived)], [1, 0]);
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.amount_paid), money(b.balance_due)], [268.5, 2685, 268.5]);
  assert.notEqual(b.late_fee_applied_at, null);
  assert.equal((await payment(id)).status, 'verified');
  assert.deepEqual(await lateFeeJournals(s.soc), [['bill.late_fee', -268.5]]);
  assert.equal(await ledger(s.soc, '1200'), 268.5);
  await lateFees(s.soc, addDays(D, 6));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 268.5, 'charged once');
});

test('a bank credit the day after the due date charges no fee (I4)', async () => {
  const s = await withBank(await society());
  await bill(s, D);
  await upiRef(s, '411100000002', 2685, D);
  await lateFees(s.soc, addDays(D, 1));
  await statement(s, [{ date: addDays(D, 1), description: 'UPI/411100000002/Flat 101', credit: 2685 }]);
  assert.equal((await val(s.sec, 'SELECT public.verify_matched_payments($1)', [s.soc])).verified, 1);
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due)], ['paid', 0, 0]);
});

test('a cheque credited 5 days after the due date charges no fee (I4)', async () => {
  const s = await withBank(await society());
  await bill(s, D);
  await submitPayment(db, s.owner, { unitId: s.unit, method: 'cheque', amount: 2685, date: D,
    details: { cheque_number: '300302', cheque_bank: 'HDFC Bank', cheque_date: D } });
  await lateFees(s.soc, addDays(D, 1));
  await statement(s, [{ date: addDays(D, 5), description: 'CHQ DEP 300302', credit: 2685 }]);
  assert.equal((await val(s.sec, 'SELECT public.verify_matched_payments($1)', [s.soc])).verified, 1);
  const [b] = await bills(s.unit);
  assert.deepEqual([b.status, money(b.interest_or_late_fee), money(b.balance_due)], ['paid', 0, 0]);
});

test('a credit recorded for the flat from the statement is charged the fee its placeholder skipped (I4)', async () => {
  const s = await withBank(await society());
  await bill(s, D);
  await upiRef(s, '411100000003', 2685, D); // the member typed a UTR the bank does not show
  await lateFees(s.soc, addDays(D, 1));
  await statement(s, [{ date: addDays(D, 5), description: 'NEFT-RAVI KUMAR', credit: 2685 }]);
  const l = (await db.query(`SELECT id FROM bank_transactions WHERE bank_account_id = $1 AND description LIKE '%RAVI KUMAR%'`, [s.bank])).rows[0];
  const r = await val(s.sec, 'SELECT public.record_bank_receipt($1,$2)', [l.id, s.unit]);
  assert.equal(r.status, 'verified');
  const [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [268.5, 268.5]);
  assert.equal(await ledger(s.soc, '4100'), -268.5);
});

test('an on-time pending cheque is cover when the bank date charges the fee (N2)', async () => {
  // A 1,000 cheque handed over before the due date and a 1,685 UPI typed as on time: no fee that night. The
  // statement shows the UPI on D+3 (late), then the cheque on D+5. Cheques go by their handover date (P21), so the
  // fee is on the UPI's 1,685 only.
  const s = await withBank(await society());
  await bill(s, D);
  const chq = await submitPayment(db, s.owner, { unitId: s.unit, method: 'cheque', amount: 1000, date: addDays(D, -1),
    details: { cheque_number: '300304', cheque_bank: 'HDFC Bank', cheque_date: addDays(D, -1) } });
  const upi = await upiRef(s, '411100000004', 1685, D);
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await bills(s.unit))[0].interest_or_late_fee), 0);
  await statement(s, [{ date: addDays(D, 3), description: 'UPI/411100000004/Flat 101', credit: 1685 },
                      { date: addDays(D, 5), description: 'CHQ DEP 300304', credit: 1000 }]);
  const r = await val(s.sec, 'SELECT public.verify_matched_payments($1)', [s.soc]);
  assert.deepEqual([r.verified, money(r.late_fee_waived)], [2, 0]);
  assert.deepEqual([(await payment(upi)).status, (await payment(chq)).status], ['verified', 'verified']);
  let [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.amount_paid), money(b.balance_due)], [168.5, 2685, 168.5],
    '10% of the UPI\'s 1,685');
  await lateFees(s.soc, addDays(D, 6)); // the verified cheque's hold is settled; nothing is added
  [b] = await bills(s.unit);
  assert.deepEqual([money(b.interest_or_late_fee), money(b.balance_due)], [168.5, 168.5]);
  assert.equal(await ledger(s.soc, '4100'), -168.5);
  assert.equal(await ledger(s.soc, '1200'), 168.5);
  assert.deepEqual(await lateFeeJournals(s.soc), [['bill.late_fee', -168.5]]);
});

// ---------------------------------------------------------------- M1: cancelling a flat charge after a waiver
test('a flat charge cancelled after its late fee was waived leaves the books at zero (M1)', async () => {
  const s = await society();
  const chargeId = (await db.query('SELECT public.charge_flat($1,$2,$3::date) AS id', [s.unit, JSON.stringify([
    { rule_key: 'transfer_fee', description: 'Transfer fee', amount: 500 }]), D])).rows[0].id;
  // charge_flat keeps the late-fee run off its bills; cleared here so this one carries a fee
  await db.query('UPDATE bills SET late_fee_applied_at = NULL WHERE id = $1', [chargeId]);
  await lateFees(s.soc, addDays(D, 1));
  assert.equal(money((await db.query('SELECT interest_or_late_fee FROM bills WHERE id = $1', [chargeId])).rows[0].interest_or_late_fee), 50);
  const id = await pay(s, 500, addDays(D, -1));
  assert.equal(money((await val(s.sec, 'SELECT public.verify_payment($1, true)', [id])).late_fee_waived), 50);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [s.sec]);
    await tx.query(`SELECT public.cancel_flat_charge($1, 'Transfer request withdrawn')`, [chargeId]);
  });
  assert.equal((await db.query('SELECT status FROM bills WHERE id = $1', [chargeId])).rows[0].status, 'cancelled');
  assert.equal(await ledger(s.soc, '4100'), 0);
  assert.equal(await ledger(s.soc, '1200'), 0);
  assert.equal(await ledger(s.soc, '2300'), -500, 'what was paid is the flat\'s advance');
  assert.equal(await flatParty(s), -500);
});

// ---------------------------------------------------------------- M2: committee cash says what it waived
test('committee cash for an on-time payment returns the late fee it removed (M2)', async () => {
  const s = await society();
  await bill(s, D);
  await lateFees(s.soc, addDays(D, 1));
  const r = await val(s.sec, 'SELECT public.record_payment($1,$2,$3,$4::date,$5::jsonb)', [s.unit, 'cash', 2685, addDays(D, -1), '{}']);
  assert.deepEqual([r.status, money(r.late_fee_waived)], ['verified', 268.5]);
  const late = await val(s.sec, 'SELECT public.record_payment($1,$2,$3,$4::date,$5::jsonb)', [s.unit, 'cash', 10, today, '{}']);
  assert.equal(money(late.late_fee_waived), 0);
});

test('a payment dated inside a locked year still verifies', async () => {
  // The latest 31 March before today: the audited year
  const y = Number(today.slice(0, 4));
  const lockEnd = today > `${y}-03-31` ? `${y}-03-31` : `${y - 1}-03-31`;
  const s = await society();
  await bill(s, lockEnd, addDays(lockEnd, -29));
  await lateFees(s.soc, addDays(lockEnd, 1));
  // dated on the year's last day, which is the due date (on time)
  let id;
  if (lockEnd >= addDays(today, -365)) {
    id = await pay(s, 2685, lockEnd);
  } else { // 31 March of a leap year: last year's 31 March is 366 days back, so written as the old form did
    id = (await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, transaction_reference_utr,
                            payment_method, payment_date, status)
                          VALUES ($1,$2,$3,'PAY-LOCKED',2685,'412345678999','upi',$4,'pending_verification') RETURNING id`,
    [s.soc, s.unit, s.owner, lockEnd])).rows[0].id;
  }
  await db.query(`INSERT INTO financial_year_locks (society_id, fy_end, locked_by, note) VALUES ($1, $2, $3, 'Audited')`,
    [s.soc, lockEnd, s.sec]);

  const r = await val(s.sec, 'SELECT public.verify_payment($1, true)', [id]);
  assert.deepEqual([r.status, money(r.late_fee_waived)], ['verified', 268.5]);
  const j = (await db.query(
    `SELECT entry_date::text AS d, narration FROM journal_entries WHERE reference_event_type = 'payment.verified' AND reference_event_id = $1`,
    [id])).rows[0];
  assert.equal(j.d, addDays(lockEnd, 1), 'posted on the first day of the open year');
  assert.match(j.narration, /that year is locked\]$/);
  assert.equal(await ledger(s.soc, '4100'), 0);
  assert.equal(await ledger(s.soc, '1200'), 0);
});

// 047: the committee records cash or a cheque for a flat; whoever keeps the books (the committee, the Accountant,
// a CA with manage_accounts) verifies; a cheque is Cleared (verified) or Bounced (rejected with the reason).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment, utr12 } from './payment-helpers.mjs';

let db;
const ids = {};
let today; // the society's today (India), as YYYY-MM-DD

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const record = (user, { unit, method = 'cash', amount, date = today, details = {} }) =>
  val(user, 'SELECT public.record_payment($1,$2,$3,$4,$5::jsonb)', [unit, method, amount, date, JSON.stringify(details)]);
const verify = (user, id, approve, notes = null) => val(user, 'SELECT public.verify_payment($1,$2,$3)', [id, approve, notes]);
const payment = async (id) => (await db.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
const bill = async (unit) => (await db.query('SELECT * FROM bills WHERE unit_id = $1', [unit])).rows[0];
const posting = async (paymentId) => Object.fromEntries((await db.query(
  `SELECT a.code, sum(l.amount)::numeric AS amount FROM journal_entries j
   JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
   WHERE j.reference_event_type = 'payment.verified' AND j.reference_event_id = $1 GROUP BY a.code`, [paymentId]))
  .rows.map((r) => [r.code, Number(r.amount)]));
const cheque = (no, over = {}) => ({ cheque_number: no, cheque_bank: 'HDFC Bank', cheque_date: today, ...over });

before(async () => {
  db = await createDb();
  today = (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
  ids.secretary = await createUser(db, 'sec@verify.test');
  ids.societyId = await asUser(db, ids.secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Verify Heights','Road','Pune','Maharashtra','411001','sec@verify.test','9876500000') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify(
      ['101', '102', '103', '104', '105', '106', '107'].map((n) => ({ unit_number: n, unit_type: '2BHK', carpet_area_sqft: 650 })))]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate, tax_rate_percent) VALUES
                      ($1,'Maintenance charges','flat_per_unit',2000,18), ($1,'Sinking fund','per_sqft',0.5,0)`, [id]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
                      SELECT $1,'o101@verify.test','resident_owner',id,$2 FROM units WHERE society_id=$1 AND unit_number='101'`, [id, ids.secretary]);
    for (const [email, role] of [['tre@verify.test', 'treasurer'], ['cm@verify.test', 'committee_member']]) {
      await tx.query('INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,$2,$3,$4)', [id, email, role, ids.secretary]);
    }
    return id;
  });
  ids.owner = await createUser(db, 'o101@verify.test');
  ids.treasurer = await createUser(db, 'tre@verify.test');
  ids.cm = await createUser(db, 'cm@verify.test');
  for (const u of [ids.owner, ids.treasurer, ids.cm]) await asUser(db, u, (tx) => tx.query('SELECT public.claim_my_invites()'));
  for (const n of ['101', '102', '103', '104', '105', '106', '107']) {
    ids[`u${n}`] = (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [ids.societyId, n])).rows[0].id;
  }
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [ids.societyId]);

  // A CA with the accounts permission
  ids.ca = await createUser(db, 'ca@verify.test');
  const inv = (await q(ids.secretary, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
    VALUES ($1,'ca@verify.test','ca',$2,$3, now() + interval '7 days') RETURNING id`,
  [ids.societyId, JSON.stringify(['view_reports', 'manage_accounts']), ids.secretary]))[0].id;
  await q(ids.ca, `SELECT public.respond_to_invite('professional',$1,true)`, [inv]);
});

test('the treasurer records cash for a flat: verified at once, receipt, Cash in Hand', async () => {
  assert.equal(Number((await bill(ids.u101)).balance_due), 2685);
  const r = await record(ids.treasurer, { unit: ids.u101, amount: 2685, details: {} });
  assert.equal(r.status, 'verified');
  assert.match(r.receipt_number, /^RCPT-/);
  const p = await payment(r.payment_id);
  assert.deepEqual([p.status, p.receipt_number, p.payment_method, p.entered_as, p.entered_by, p.received_by_user_id, p.received_by_name],
    ['verified', r.receipt_number, 'cash', 'committee', ids.treasurer, ids.treasurer, 'tre']);
  assert.equal(p.user_id, ids.owner, 'the payment belongs to the flat owner');
  assert.equal(p.verified_by, ids.treasurer);
  assert.match(p.transaction_reference_utr, new RegExp(`^CASH-${today.replaceAll('-', '')}-[A-Z0-9]{6}$`));
  assert.equal(p.payment_date.toISOString().slice(0, 10), today);
  assert.equal(p.cleared_at, null, 'cash is not a cheque');
  const b = await bill(ids.u101);
  assert.deepEqual([b.status, Number(b.balance_due)], ['paid', 0]);
  assert.deepEqual(await posting(r.payment_id), { 1100: 2685, 1200: -2685 });
  const log = await db.query(`SELECT user_id FROM audit_logs WHERE action = 'payment.recorded' AND entity_id = $1`, [r.payment_id]);
  assert.deepEqual(log.rows.map((x) => x.user_id), [ids.treasurer]);
});

test('cash above the dues goes to Advance', async () => {
  const r = await record(ids.secretary, { unit: ids.u102, amount: 3000 });
  assert.equal(r.status, 'verified');
  const p = await payment(r.payment_id);
  assert.equal(p.user_id, null, 'a flat nobody has joined: the owner who joins takes the payment');
  assert.equal(p.received_by_user_id, ids.secretary);
  assert.deepEqual(await posting(r.payment_id), { 1100: 3000, 1200: -2685, 2300: -315 });
});

test('the committee records a cheque: waiting until Cleared', async () => {
  const r = await record(ids.treasurer, { unit: ids.u103, method: 'cheque', amount: 2685, details: cheque('100103') });
  assert.deepEqual(Object.keys(r).sort(), ['payment_id', 'status']);
  assert.equal(r.status, 'pending_verification');
  let p = await payment(r.payment_id);
  assert.deepEqual([p.status, p.entered_as, p.entered_by, p.received_by_user_id, p.cheque_number, p.cheque_bank, p.receipt_number],
    ['pending_verification', 'committee', ids.treasurer, null, '100103', 'HDFC Bank', null]);
  assert.equal(p.transaction_reference_utr, `CHQ 100103 ${today.replaceAll('-', '')} 2685.00`);
  assert.equal(Number((await bill(ids.u103)).balance_due), 2685, 'the bill stays unpaid until the cheque clears');

  const v = await verify(ids.secretary, r.payment_id, true);
  assert.equal(v.status, 'verified');
  p = await payment(r.payment_id);
  assert.equal(p.status, 'verified');
  assert.ok(p.cleared_at instanceof Date);
  assert.equal(p.cleared_by, ids.secretary);
  assert.equal((await bill(ids.u103)).status, 'paid');
  assert.deepEqual(await posting(r.payment_id), { 1000: 2685, 1200: -2685 });
});

test('a bounced cheque closes with the reason and leaves the bill unpaid', async () => {
  const r = await record(ids.treasurer, { unit: ids.u104, method: 'cheque', amount: 2685, details: cheque('100104') });
  await assert.rejects(verify(ids.secretary, r.payment_id, false, '  '), /A reason is required/);
  const v = await verify(ids.secretary, r.payment_id, false, 'Insufficient funds');
  assert.equal(v.status, 'rejected');
  const p = await payment(r.payment_id);
  assert.deepEqual([p.status, p.verification_notes, p.cleared_at, p.receipt_number],
    ['rejected', 'Cheque bounced: Insufficient funds', null, null]);
  const b = await bill(ids.u104);
  assert.deepEqual([b.status, Number(b.balance_due)], ['issued', 2685]);
  assert.deepEqual(await posting(r.payment_id), {});
  // the reference is free again: the same cheque can be entered once more
  const again = await record(ids.treasurer, { unit: ids.u104, method: 'cheque', amount: 2685, details: cheque('100104') });
  assert.equal(again.status, 'pending_verification');
});

test('one cheque entered by the member and again by the committee is refused', async () => {
  await submitPayment(db, ids.owner, { unitId: ids.u101, method: 'cheque', amount: 5000, date: today,
    details: cheque('004512', { cheque_bank: 'HDFC' }) });
  await assert.rejects(record(ids.treasurer, { unit: ids.u101, method: 'cheque', amount: 5000, details: cheque('004512') }),
    /This reference has already been submitted/);
  // the same number for another amount or date is another cheque
  await record(ids.treasurer, { unit: ids.u101, method: 'cheque', amount: 4000, details: cheque('004512') });
});

test('UPI and net banking cannot be recorded by the committee', async () => {
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, method: 'upi', amount: 100, details: { reference: utr12(1) } }),
    /The committee records cash or cheques; UPI and net banking come from the member or the bank statement/);
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, method: 'neft_rtgs', amount: 100, details: { reference: 'HDFCN1234567' } }),
    /The committee records cash or cheques/);
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, method: null, amount: 100 }), /The committee records cash or cheques/);
  // the method rules still apply
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, method: 'cheque', amount: 100, details: cheque('12') }),
    /Cheque number must be 6 digits/);
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, amount: 0 }), /more than 0/);
  const tomorrow = (await db.query(`SELECT ($1::date + 1)::text AS d`, [today])).rows[0].d;
  await assert.rejects(record(ids.treasurer, { unit: ids.u105, amount: 100, date: tomorrow }), /cannot be in the future/);
});

test('a resident cannot record or verify payments', async () => {
  await assert.rejects(record(ids.owner, { unit: ids.u101, amount: 100 }), /Only the committee or the Accountant can record payments/);
  await assert.rejects(record(ids.owner, { unit: ids.u101, method: 'cheque', amount: 100, details: cheque('200101') }),
    /Only the committee or the Accountant can record payments/);
  const id = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 100 });
  await assert.rejects(verify(ids.owner, id, true), /Only the committee or the Accountant can verify payments/);
  await assert.rejects(verify(ids.owner, id, false, 'no'), /Only the committee or the Accountant can verify payments/);
  await assert.rejects(q(ids.owner, 'SELECT public.verify_matched_payments($1)', [ids.societyId]),
    /Only the committee or the Accountant can verify payments/);
  assert.equal((await payment(id)).status, 'pending_verification');
});

test('a read-only committee member who is the Accountant sees and verifies payments', async () => {
  const id = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 200 });
  const sees = async () => (await q(ids.cm, 'SELECT id FROM payments WHERE id = $1', [id])).length;
  // a committee member reads payments already (payments_committee_read) but does not verify or record them
  await assert.rejects(verify(ids.cm, id, true), /Only the committee or the Accountant can verify payments/);
  await assert.rejects(record(ids.cm, { unit: ids.u105, amount: 100 }), /Only the committee or the Accountant can record payments/);

  await q(ids.secretary, 'SELECT public.set_accountant($1,$2,true)', [ids.societyId, ids.cm]);
  assert.equal(await sees(), 1);
  assert.equal((await verify(ids.cm, id, true)).status, 'verified');
  assert.equal((await payment(id)).verified_by, ids.cm);
  // the Accountant took the cash, so records it as received by them
  const r = await record(ids.cm, { unit: ids.u105, amount: 500 });
  assert.equal(r.status, 'verified');
  assert.equal((await payment(r.payment_id)).received_by_user_id, ids.cm);
  assert.deepEqual(await val(ids.cm, 'SELECT public.verify_matched_payments($1)', [ids.societyId]),
    { verified: 0, payment_ids: [], late_fee_waived: 0 });
});

test('a CA with manage_accounts verifies payments', async () => {
  const id = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 300 });
  assert.equal((await q(ids.ca, 'SELECT id FROM payments WHERE id = $1', [id])).length, 1);
  assert.equal((await verify(ids.ca, id, true)).status, 'verified');
  assert.equal((await payment(id)).verified_by, ids.ca);
});

test('a CA with manage_accounts but not view_units can read the society flats (the flat picker)', async () => {
  assert.equal((await q(ids.ca, 'SELECT id FROM units WHERE society_id = $1', [ids.societyId])).length, 7);
});

test('with two bank accounts the Accountant picks the bank, then verifies', async () => {
  await q(ids.secretary, 'SELECT public.set_accountant($1,$2,true)', [ids.societyId, ids.cm]);
  const group = (await db.query(`SELECT id FROM account_groups WHERE society_id=$1 AND system_key='bank_accounts'`, [ids.societyId])).rows[0].id;
  const code = await val(ids.cm, 'SELECT public.create_ledger($1,$2,$3)', [ids.societyId, group, 'ICICI Current']);
  const icici = (await db.query('SELECT id FROM accounts WHERE society_id=$1 AND code=$2', [ids.societyId, code])).rows[0].id;
  const id = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 600 });
  await assert.rejects(q(ids.owner, 'SELECT public.set_payment_bank($1,$2)', [id, icici]),
    /Only the committee or the Accountant can verify payments/);
  await q(ids.cm, 'SELECT public.set_payment_bank($1,$2)', [id, icici]);
  assert.equal((await verify(ids.cm, id, true)).status, 'verified');
  assert.equal((await payment(id)).bank_ledger_id, icici);
  assert.deepEqual(await posting(id), { [code]: 600, 2300: -600 });
});

test('a CA records a cheque but not cash: cash is recorded by the committee member who received it', async () => {
  await assert.rejects(record(ids.ca, { unit: ids.u106, amount: 100 }),
    (e) => e.message === 'Cash is recorded by the committee member who received it');
  assert.equal((await db.query(`SELECT count(*)::int n FROM payments WHERE unit_id = $1`, [ids.u106])).rows[0].n, 0);
  const c = await record(ids.ca, { unit: ids.u106, method: 'cheque', amount: 2685, details: cheque('100106') });
  assert.equal(c.status, 'pending_verification');
  const p = await payment(c.payment_id);
  assert.deepEqual([p.entered_by, p.entered_as, p.received_by_user_id], [ids.ca, 'committee', null]);
});

test('the 3-argument verify_payment call still works', async () => {
  const fns = await db.query(`SELECT pg_get_function_identity_arguments(oid) AS args FROM pg_proc WHERE proname = 'verify_payment'`);
  assert.deepEqual(fns.rows.map((r) => r.args), ['p_payment_id uuid, p_approve boolean, p_notes text, p_waive_late_fee boolean']);
  const id = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 400 });
  const r = await val(ids.secretary, 'SELECT public.verify_payment($1, true, NULL)', [id]);
  assert.equal(r.status, 'verified');
  const id2 = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 401 });
  assert.equal((await val(ids.treasurer, 'SELECT public.verify_payment($1, true)', [id2])).status, 'verified');
  // a non-cheque rejection keeps the reason as typed
  const id3 = await submitPayment(db, ids.owner, { unitId: ids.u101, amount: 402 });
  await verify(ids.secretary, id3, false, 'UTR not in the bank');
  const p = await payment(id3);
  assert.deepEqual([p.status, p.verification_notes], ['rejected', 'UTR not in the bank']);
});

test('only the committee or the Accountant can record for a flat of another society', async () => {
  const other = await createUser(db, 'sec@other.test');
  await asUser(db, other, (tx) => tx.query(
    `SELECT public.create_society('Other Heights','Road','Pune','Maharashtra','411001','sec@other.test','9876500001')`));
  await assert.rejects(record(other, { unit: ids.u107, amount: 100 }), /Only the committee or the Accountant can record payments/);
});

test('cash for a flat whose owner change waits belongs to nobody yet, never the seller (M3)', async () => {
  // units.current_owner_id names the seller while a change waits; nobody holds the resident_owner membership
  await db.query('UPDATE units SET current_owner_id = $2 WHERE id = $1', [ids.u107, ids.owner]);
  const r = await record(ids.secretary, { unit: ids.u107, amount: 100 });
  assert.equal(r.status, 'verified');
  assert.equal((await payment(r.payment_id)).user_id, null);
  const n = (await db.query(`SELECT count(*)::int AS n FROM notifications WHERE ref_id = $1 AND user_id = $2`, [r.payment_id, ids.owner])).rows[0].n;
  assert.equal(n, 0, 'the seller is not told');
});

// 047: a member records how they paid (UPI, net banking, cheque or cash) through submit_payment, and may withdraw it.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { utr12 } from './payment-helpers.mjs';

let db;
const ids = {};
let today; // the society's today (India), as YYYY-MM-DD

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const day = async (offset) => (await db.query(`SELECT ($1::date + $2::int)::text AS d`, [today, offset])).rows[0].d;
const yyyymmdd = (d) => d.replaceAll('-', '');
const submit = (user, { unit = ids.u101, method = 'upi', amount = 1000, date = today, details, bill = null }) =>
  val(user, 'SELECT public.submit_payment($1,$2,$3,$4,$5::jsonb,$6)', [unit, method, amount, date, JSON.stringify(details), bill]);
const payment = async (id) => (await db.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];

before(async () => {
  db = await createDb();
  today = (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
  ids.secretary = await createUser(db, 'sec@entry.test');
  ids.societyId = await asUser(db, ids.secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Entry Heights','Road','Pune','Maharashtra','411001','sec@entry.test','9876500000') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([
      { unit_number: '101', unit_type: '2BHK', carpet_area_sqft: 650 },
      { unit_number: '102', unit_type: '2BHK', carpet_area_sqft: 650 },
    ])]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate, tax_rate_percent) VALUES
                      ($1,'Maintenance charges','flat_per_unit',2000,18), ($1,'Sinking fund','per_sqft',0.5,0)`, [id]);
    return id;
  });
  const unit = async (n) => (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [ids.societyId, n])).rows[0].id;
  ids.u101 = await unit('101');
  ids.u102 = await unit('102');
  await q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by) VALUES ($1,'o101@entry.test','resident_owner',$2,$3)`,
    [ids.societyId, ids.u101, ids.secretary]);
  ids.owner = await createUser(db, 'o101@entry.test');
  await asUser(db, ids.owner, (tx) => tx.query('SELECT public.claim_my_invites()'));
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [ids.societyId]);
  ids.bill101 = (await db.query('SELECT id FROM bills WHERE unit_id = $1', [ids.u101])).rows[0].id;
});

test('a member records UPI, net banking, cheque and cash for their flat', async () => {
  const upi = await submit(ids.owner, { details: { reference: '123456789012' } });
  assert.equal(upi.reference, '123456789012');
  assert.match(upi.payment_number, /^PAY-[0-9A-F]{8}$/);
  const p = await payment(upi.payment_id);
  assert.equal(p.transaction_reference_utr, '123456789012');
  assert.equal(p.payment_method, 'upi');
  assert.equal(p.status, 'pending_verification');
  assert.equal(p.entered_as, 'member');
  assert.equal(p.entered_by, ids.owner);
  assert.equal(p.user_id, ids.owner);
  assert.equal(p.payment_number, upi.payment_number);

  const neft = await submit(ids.owner, { method: 'neft_rtgs', details: { reference: 'HDFCN52026112900001' } });
  assert.equal(neft.reference, 'HDFCN52026112900001');
  assert.equal((await payment(neft.payment_id)).transaction_reference_utr, 'HDFCN52026112900001');

  const chq = await submit(ids.owner, { method: 'cheque', amount: 5000,
    details: { cheque_number: '004512', cheque_bank: 'HDFC Bank', cheque_date: today } });
  assert.equal(chq.reference, `CHQ 004512 ${yyyymmdd(today)} 5000.00`);
  const c = await payment(chq.payment_id);
  assert.deepEqual([c.cheque_number, c.cheque_bank, c.cheque_date.toISOString().slice(0, 10), c.transaction_reference_utr, c.status],
    ['004512', 'HDFC Bank', today, `CHQ 004512 ${yyyymmdd(today)} 5000.00`, 'pending_verification']);

  const cash = await submit(ids.owner, { method: 'cash', amount: 2685, details: { received_by_user_id: ids.secretary } });
  assert.match(cash.reference, /^CASH-\d{8}-[A-Z0-9]{6}$/);
  assert.ok(cash.reference.startsWith(`CASH-${yyyymmdd(today)}-`));
  const k = await payment(cash.payment_id);
  assert.equal(k.received_by_user_id, ids.secretary);
  assert.equal(k.transaction_reference_utr, cash.reference);
  assert.equal(k.cheque_number, null);

  // "Someone else" with a name
  const other = await submit(ids.owner, { method: 'cash', amount: 100, details: { received_by_name: 'Ramesh (watchman)' } });
  const o = await payment(other.payment_id);
  assert.deepEqual([o.received_by_user_id, o.received_by_name], [null, 'Ramesh (watchman)']);
});

test('the member may change the amount and pick an earlier date', async () => {
  const tenDaysAgo = await day(-10);
  const r = await submit(ids.owner, { amount: 750, date: tenDaysAgo, bill: ids.bill101, details: { reference: utr12(750) } });
  const p = await payment(r.payment_id);
  assert.equal(Number(p.amount), 750);
  assert.equal(p.payment_date.toISOString().slice(0, 10), tenDaysAgo);
  assert.equal(p.bill_id, ids.bill101);
});

test('wrong details are refused with the spec messages', async () => {
  const cheque = (over) => ({ cheque_number: '004513', cheque_bank: 'HDFC Bank', cheque_date: today, ...over });
  await assert.rejects(submit(ids.owner, { details: { reference: 'ABC' } }), /UTR must be exactly 12 digits/);
  await assert.rejects(submit(ids.owner, { method: 'neft_rtgs', details: { reference: 'X1' } }), /6 to 22 letters or digits/);
  await assert.rejects(submit(ids.owner, { method: 'cheque', details: cheque({ cheque_number: '12' }) }), /Cheque number must be 6 digits/);
  await assert.rejects(submit(ids.owner, { method: 'cheque', details: cheque({ cheque_bank: 'H' }) }), /bank/i);
  await assert.rejects(submit(ids.owner, { method: 'cheque', details: cheque({ cheque_date: null }) }), /cheque date/i);
  const fourMonthsBack = (await db.query(`SELECT ($1::date - interval '4 months')::date::text AS d`, [today])).rows[0].d;
  await assert.rejects(submit(ids.owner, { method: 'cheque', details: cheque({ cheque_date: fourMonthsBack }) }),
    /cannot be more than 3 months before the date paid/);
  await assert.rejects(submit(ids.owner, { method: 'cash', details: {} }), /Choose who received the cash/);
  await assert.rejects(submit(ids.owner, { method: 'cash', details: { received_by_user_id: ids.owner } }), /committee/);
  await assert.rejects(submit(ids.owner, { amount: 0, details: { reference: utr12(1) } }), /more than 0/);
  await assert.rejects(submit(ids.owner, { amount: 0.004, details: { reference: utr12(1) } }), /more than 0/);
  await assert.rejects(submit(ids.owner, { date: await day(1), details: { reference: utr12(2) } }), /cannot be in the future/);
  await assert.rejects(submit(ids.owner, { date: await day(-366), details: { reference: utr12(3) } }), /more than 365 days ago/);
  await assert.rejects(submit(ids.owner, { method: 'bitcoin', details: { reference: utr12(4) } }), /Choose UPI, Net banking, Cheque or Cash/);
  // the edges are allowed: a year back, and a post-dated cheque
  await submit(ids.owner, { date: await day(-365), details: { reference: utr12(5) } });
  const threeMonthsBack = (await db.query(`SELECT ($1::date - interval '3 months')::date::text AS d`, [today])).rows[0].d;
  await submit(ids.owner, { method: 'cheque', details: cheque({ cheque_number: '004514', cheque_date: threeMonthsBack }) });
  await submit(ids.owner, { method: 'cheque', details: cheque({ cheque_number: '004515', cheque_date: await day(20) }) });
});

test('a member cannot record a payment for a flat that is not theirs', async () => {
  await assert.rejects(submit(ids.owner, { unit: ids.u102, details: { reference: utr12(102) } }), /your own flat/);
  // nor point it at another flat's bill
  const bill102 = (await db.query('SELECT id FROM bills WHERE unit_id = $1', [ids.u102])).rows[0].id;
  await assert.rejects(submit(ids.owner, { bill: bill102, details: { reference: utr12(103) } }), /bill/);
});

test('the same UTR twice is refused while the first is pending', async () => {
  await submit(ids.owner, { details: { reference: utr12(200) } });
  await assert.rejects(submit(ids.owner, { details: { reference: utr12(200) } }), /already been submitted/);
  // the same cheque (number, date and amount) too
  const details = { cheque_number: '100200', cheque_bank: 'SBI', cheque_date: today };
  await submit(ids.owner, { method: 'cheque', amount: 1200, details });
  await assert.rejects(submit(ids.owner, { method: 'cheque', amount: 1200, details: { ...details, cheque_bank: 'State Bank of India' } }),
    /already been submitted/);
});

test('direct inserts into payments are refused for members', async () => {
  await assert.rejects(q(ids.owner,
    `INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, transaction_reference_utr, status)
     VALUES ($1,$2,$3,'PAY-DIRECT',1000,$4,'pending_verification')`, [ids.societyId, ids.u101, ids.owner, utr12(300)]),
    /row-level security/);
});

test('a member withdraws their own pending payment, and only that', async () => {
  const r = await submit(ids.owner, { details: { reference: utr12(400) } });
  await assert.rejects(q(ids.secretary, 'SELECT public.withdraw_payment($1)', [r.payment_id]), /only your own payment/);
  await q(ids.owner, 'SELECT public.withdraw_payment($1)', [r.payment_id]);
  const p = await payment(r.payment_id);
  assert.deepEqual([p.status, p.verification_notes, p.receipt_number], ['rejected', 'Withdrawn by member', null]);
  await assert.rejects(q(ids.owner, 'SELECT public.withdraw_payment($1)', [r.payment_id]), /Only a pending payment/);
  // the UTR is free again
  await submit(ids.owner, { details: { reference: utr12(400) } });
  // a verified payment cannot be withdrawn
  const v = await submit(ids.owner, { details: { reference: utr12(401) } });
  await q(ids.secretary, 'SELECT public.verify_payment($1, true)', [v.payment_id]);
  await assert.rejects(q(ids.owner, 'SELECT public.withdraw_payment($1)', [v.payment_id]), /Only a pending payment/);
});

test('a member cannot withdraw a payment the bank statement already shows', async () => {
  await db.query(`UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = 'pro'), status = 'active',
      trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
    WHERE society_id = $1`, [ids.societyId]);
  const ca = await createUser(db, 'ca.bank@entry.test');
  const inv = await val(ids.secretary, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
    VALUES ($1,'ca.bank@entry.test','ca',$2,$3, now() + interval '7 days') RETURNING id`,
  [ids.societyId, JSON.stringify(['view_reports', 'manage_accounts']), ids.secretary]);
  await q(ca, `SELECT public.respond_to_invite('professional',$1,true)`, [inv]);
  const bank = await val(ids.secretary, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary)
    VALUES ($1,'HDFC Bank','50100099990000','HDFC0000123','Baner',true) RETURNING id`, [ids.societyId]);

  // the member's own UPI payment, matched by its UTR when the statement is imported
  const own = await submit(ids.owner, { amount: 1234, details: { reference: utr12(600) } });
  await val(ca, `SELECT public.import_bank_statement($1,'nov.csv','hdfc',$2)`, [bank, JSON.stringify([
    { date: today, description: `UPI/${utr12(600)}/Flat 101`, credit: 1234, debit: 0 },
    { date: today, description: 'NEFT-SHARMA NOV', credit: 4321, debit: 0 },
  ])]);
  const line = async (text) => (await db.query(`SELECT * FROM bank_transactions WHERE bank_account_id = $1 AND description LIKE $2`,
    [bank, `%${text}%`])).rows[0];
  assert.equal((await line(utr12(600))).reconciled_payment_id, own.payment_id);
  await assert.rejects(q(ids.owner, 'SELECT public.withdraw_payment($1)', [own.payment_id]),
    { message: 'The bank statement already shows this payment; ask the committee' });
  assert.equal((await payment(own.payment_id)).status, 'pending_verification');

  // a credit the CA points at flat 101: in the owner's name, entered by the CA as the committee (verified at once,
  // since the CA keeps the books), so it is not the member's to withdraw
  const rec = await val(ca, 'SELECT public.record_bank_receipt($1,$2)', [(await line('NEFT-SHARMA')).id, ids.u101]);
  const recorded = await payment(rec.payment_id);
  assert.deepEqual([recorded.status, recorded.user_id, recorded.entered_as, recorded.entered_by], ['verified', ids.owner, 'committee', ca]);
  await assert.rejects(q(ids.owner, 'SELECT public.withdraw_payment($1)', [rec.payment_id]),
    { message: 'You can withdraw only your own payment' });
});

test('a pending payment made before 047 still verifies and reads as a member entry', async () => {
  // as the old UPI form wrote it: no 047 columns
  const id = (await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, transaction_reference_utr, status)
    VALUES ($1,$2,$3,'PAY-OLD00001',500,$4,'pending_verification') RETURNING id`, [ids.societyId, ids.u101, ids.owner, utr12(500)])).rows[0].id;
  const p = await payment(id);
  assert.equal(p.entered_as, 'member');
  assert.equal(Number(p.late_fee_waived), 0);
  const r = await val(ids.secretary, 'SELECT public.verify_payment($1, true)', [id]);
  assert.equal(r.status, 'verified');
  assert.equal((await payment(id)).status, 'verified');
  // the member still sees it
  assert.equal((await q(ids.owner, 'SELECT id FROM payments WHERE id = $1', [id])).length, 1);
});

test("whoever keeps the books sees the society's payments; another member does not", async () => {
  const accountant = await createUser(db, 'acc@entry.test');
  await db.query(`INSERT INTO society_memberships (society_id, user_id, role, is_accountant) VALUES ($1,$2,'committee_member',true)`,
    [ids.societyId, accountant]);
  const plain = await createUser(db, 'o102@entry.test');
  await db.query(`INSERT INTO society_memberships (society_id, user_id, role, unit_id) VALUES ($1,$2,'resident_owner',$3)`,
    [ids.societyId, plain, ids.u102]);
  // a CA with the accounts permission but not "view payments": seen only through can_keep_books
  const ca = await createUser(db, 'ca@entry.test');
  const inv = await val(ids.secretary, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
    VALUES ($1,'ca@entry.test','ca',$2,$3, now() + interval '7 days') RETURNING id`,
  [ids.societyId, JSON.stringify(['view_reports', 'manage_accounts']), ids.secretary]);
  await q(ca, `SELECT public.respond_to_invite('professional',$1,true)`, [inv]);
  const all = Number((await db.query('SELECT count(*) FROM payments WHERE society_id = $1', [ids.societyId])).rows[0].count);
  assert.ok(all > 0);
  assert.equal((await q(accountant, 'SELECT id FROM payments')).length, all);
  assert.equal((await q(ca, 'SELECT id FROM payments')).length, all);
  assert.equal((await q(plain, 'SELECT id FROM payments')).length, 0);
});

test('payment_receivers: a resident sees the committee; an outsider is refused', async () => {
  const list = await val(ids.owner, 'SELECT public.payment_receivers($1)', [ids.societyId]);
  assert.ok(Array.isArray(list) && list.length >= 1);
  const sec = list.find((r) => r.user_id === ids.secretary);
  assert.ok(sec, 'the secretary is listed');
  assert.equal(sec.name, 'sec');
  assert.ok(['secretary', 'society_admin'].includes(sec.role));
  assert.ok(!list.some((r) => r.user_id === ids.owner), 'a resident owner is not listed');

  const outsider = await createUser(db, 'outsider@entry.test');
  await assert.rejects(() => val(outsider, 'SELECT public.payment_receivers($1)', [ids.societyId]),
    /Only members of this society can see its committee/);
});

test('cash handed to a listed committee member stores that person\'s name', async () => {
  const cash = await submit(ids.owner, { method: 'cash', amount: 300, details: { received_by_user_id: ids.secretary } });
  assert.equal((await payment(cash.payment_id)).received_by_name, 'sec');
  const rec = await val(ids.secretary, 'SELECT public.record_payment($1,$2,$3,$4,$5::jsonb)',
    [ids.u101, 'cash', 400, today, JSON.stringify({})]);
  assert.equal((await payment(rec.payment_id)).received_by_name, 'sec');
});

test('a committee member with no name shows as Committee member; their email never leaves the RPC', async () => {
  const nameless = await createUser(db, 'nameless@entry.test');
  await db.query(`UPDATE profiles SET full_name = '' WHERE id = $1`, [nameless]);
  await db.query(`INSERT INTO society_memberships (society_id, user_id, role) VALUES ($1,$2,'committee_member')`, [ids.societyId, nameless]);
  const list = await val(ids.owner, 'SELECT public.payment_receivers($1)', [ids.societyId]);
  assert.equal(list.find((r) => r.user_id === nameless).name, 'Committee member');
  assert.ok(!JSON.stringify(list).includes('@'), 'no email in the list');
  const cash = await submit(ids.owner, { method: 'cash', amount: 50, details: { received_by_user_id: nameless } });
  assert.equal((await payment(cash.payment_id)).received_by_name, 'Committee member');
});

// 030: an in-app inbox fed by bills, notices, complaints, payments and approvals; dues reminders; push subscriptions.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment } from './payment-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const inbox = async (user, kind) => (await q(user, `SELECT id, kind, title, link FROM notifications ${kind ? 'WHERE kind = $1' : ''} ORDER BY created_at`,
  kind ? [kind] : []));

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@notify.test');
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Notify Heights','Road','Pune','Maharashtra','411001','sec@notify.test','9876543210') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
    await tx.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [id]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate) VALUES ($1,'Maintenance','flat_per_unit',1000)`, [id]);
    for (const [email, role, flat] of [['r1@notify.test', 'resident_owner', '101'], ['t1@notify.test', 'resident_tenant', '101'], ['r2@notify.test', 'resident_owner', '102']]) {
      await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
        SELECT $1,$2,$3,id,$4 FROM units WHERE society_id=$1 AND unit_number=$5`, [id, email, role, secretary, flat]);
    }
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@notify.test','treasurer',$2)`, [id, secretary]);
    return id;
  });
  const r1 = await createUser(db, 'r1@notify.test');
  const t1 = await createUser(db, 't1@notify.test');
  const r2 = await createUser(db, 'r2@notify.test');
  const treasurer = await createUser(db, 'tre@notify.test');
  for (const u of [r1, t1, r2, treasurer]) await asUser(db, u, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const unit = async (n) => (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [societyId, n])).rows[0].id;
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Ram Electricals','9000000000','ABCPR1234K') RETURNING id`,
    [societyId])).rows[0].id;
  ids = { societyId, secretary, treasurer, r1, t1, r2, u101: await unit('101'), u102: await unit('102'), vendor };
});

const notice = (audience, title) => q(ids.secretary, `INSERT INTO notices (society_id, title, content, published_by, target_audience)
  VALUES ($1,$2,'Details inside',$3,$4)`, [ids.societyId, title, ids.secretary, audience]);

test('a new bill notifies its owner only', async () => {
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-11-01','2026-11-30','2026-11-10')`, [ids.societyId]);
  for (const owner of [ids.r1, ids.r2]) {
    const rows = await inbox(owner, 'bill');
    assert.equal(rows.length, 1);
    assert.match(rows[0].title, /^New bill /);
    assert.equal(rows[0].link, 'bills');
  }
  assert.equal((await inbox(ids.t1, 'bill')).length, 0, 'tenants see no dues');
});

test('a notice reaches its audience, not its publisher', async () => {
  await notice('all', 'Water cut on Sunday');
  for (const u of [ids.r1, ids.r2, ids.t1, ids.treasurer]) assert.equal((await inbox(u, 'notice')).length, 1);
  assert.equal((await inbox(ids.secretary, 'notice')).length, 0);
  await notice('tenants_only', 'Tenant verification forms');
  assert.equal((await inbox(ids.t1, 'notice')).length, 2);
  assert.equal((await inbox(ids.r1, 'notice')).length, 1);
});

test('a payment to verify reaches the committee; its result reaches the payer', async () => {
  const pay = await submitPayment(db, ids.r1, { unitId: ids.u101, amount: 1000, details: { reference: '412345678901' } });
  for (const u of [ids.secretary, ids.treasurer]) {
    const rows = await inbox(u, 'payment_to_verify');
    assert.equal(rows.length, 1);
    assert.match(rows[0].title, /^Payment to verify: Flat 101/);
  }
  await q(ids.treasurer, 'SELECT public.verify_payment($1, true)', [pay]);
  const mine = await inbox(ids.r1, 'payment_result');
  assert.deepEqual(mine.map((r) => r.title), ['Payment verified']);
});

test('a vendor bill waiting for approval reaches the other committee admins', async () => {
  await q(ids.treasurer, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, tds_amount, invoice_number, invoice_date)
    VALUES ($1,$2,'repairs','Pump repair',4000,0,'PR-1',current_date)`, [ids.societyId, ids.vendor]);
  assert.equal((await inbox(ids.secretary, 'bill_to_approve')).length, 1);
  assert.equal((await inbox(ids.treasurer, 'bill_to_approve')).length, 0);
});

test('users read and mark only their own notifications', async () => {
  const mine = (await inbox(ids.r1))[0];
  assert.equal((await q(ids.r2, 'SELECT id FROM notifications WHERE id = $1', [mine.id])).length, 0);
  assert.equal(await val(ids.r2, 'SELECT public.mark_notifications_read($1)', [[mine.id]]), 0);
  const before = await val(ids.r1, 'SELECT public.unread_notification_count()');
  assert.equal(await val(ids.r1, 'SELECT public.mark_notifications_read($1)', [[mine.id]]), 1);
  assert.equal(await val(ids.r1, 'SELECT public.unread_notification_count()'), before - 1);
  await assert.rejects(q(ids.r1, `INSERT INTO notifications (user_id, kind, title) VALUES ($1,'x','spoof')`, [ids.r2]), /row-level security/);
});

test('a removed member gets no new notifications', async () => {
  await db.query(`UPDATE society_memberships SET is_active = false WHERE user_id = $1`, [ids.r2]);
  const before = (await inbox(ids.r2)).length;
  await notice('all', 'Lift maintenance');
  assert.equal((await inbox(ids.r2)).length, before);
});

const remind = async (asOf) => (await db.query('SELECT public.send_dues_reminders($1) AS n', [asOf])).rows[0].n;

test('the committee sets the reminder schedule', async () => {
  const s = (await db.query('SELECT reminder_first_days f, reminder_every_days e FROM society_settings WHERE society_id=$1', [ids.societyId])).rows[0];
  assert.deepEqual([s.f, s.e], [3, 7]);
  await assert.rejects(q(ids.r1, 'SELECT public.set_reminder_schedule($1,2,5)', [ids.societyId]), /Only the society committee can set reminders/);
  await assert.rejects(q(ids.secretary, 'SELECT public.set_reminder_schedule($1,0,5)', [ids.societyId]), /between 1 and 60 days/);
  assert.deepEqual(await val(ids.secretary, 'SELECT public.set_reminder_schedule($1,2,5)', [ids.societyId]), { first: 2, every: 5 });
  await assert.rejects(q(ids.r1, `SELECT public.send_dues_reminders('2026-10-12')`), /permission denied/);
});

test('reminders follow the schedule, once a day, never for paid bills', async () => {
  // r1's November bill was paid in full earlier; a December bill for r1 stays unpaid
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-12-01','2026-12-31','2026-12-10')`, [ids.societyId]);
  await db.query(`UPDATE bills SET bill_date = '2026-10-01', due_date = '2026-10-10' WHERE society_id = $1 AND unit_id = $2`, [ids.societyId, ids.u101]);
  const unpaid = (await db.query(`SELECT count(*)::int n FROM bills WHERE unit_id = $1 AND balance_due > 0`, [ids.u101])).rows[0].n;
  assert.equal(unpaid, 1, 'one unpaid bill, one paid bill on flat 101');
  assert.equal(await remind('2026-10-12'), 1);
  assert.equal(await remind('2026-10-12'), 0, 'once a day');
  assert.equal(await remind('2026-10-13'), 0);
  assert.equal(await remind('2026-10-17'), 1);
  const rows = await inbox(ids.r1, 'dues_reminder');
  assert.equal(rows.length, 2);
  assert.match(rows[0].title, /^Reminder: ₹1,000\.00 due for Flat 101$/);
  assert.equal((await inbox(ids.t1, 'dues_reminder')).length, 0);
});

test('a browser push subscription belongs to the user logged in on it', async () => {
  await q(ids.r1, `SELECT public.save_push_subscription('https://fcm.googleapis.com/fcm/send/r1-phone','pk','au')`);
  assert.equal((await q(ids.r1, 'SELECT endpoint FROM push_subscriptions')).length, 1);
  assert.equal((await q(ids.t1, 'SELECT endpoint FROM push_subscriptions')).length, 0, 'nobody sees another user’s subscriptions');
  await assert.rejects(q(ids.r1, `SELECT public.save_push_subscription('http://evil.example/x','pk','au')`), /Not a push endpoint/);
  // the same phone, now logged in as t1
  await q(ids.t1, `SELECT public.save_push_subscription('https://fcm.googleapis.com/fcm/send/r1-phone','pk2','au2')`);
  assert.equal((await q(ids.r1, 'SELECT endpoint FROM push_subscriptions')).length, 0);
  assert.equal((await q(ids.t1, 'SELECT endpoint FROM push_subscriptions')).length, 1);
});

test('the push sender claims each notification once, with its subscriptions', async () => {
  await db.query(`UPDATE notifications SET pushed_at = now()`); // start clean
  await q(ids.secretary, `INSERT INTO notices (society_id, title, content, published_by, target_audience) VALUES ($1,'Gate closed','Tonight',$2,'all')`,
    [ids.societyId, ids.secretary]);
  const first = (await db.query('SELECT * FROM public.claim_push_batch(500)')).rows;
  assert.ok(first.some((r) => r.user_id === ids.t1 && r.endpoint.endsWith('/r1-phone')), 't1 now holds that phone');
  assert.equal((await db.query('SELECT * FROM public.claim_push_batch(500)')).rows.length, 0, 'claimed once');
  await assert.rejects(q(ids.r1, 'SELECT * FROM public.claim_push_batch(500)'), /permission denied/);
});

test('only real push services can be saved as endpoints', async () => {
  await assert.rejects(q(ids.r1, `SELECT public.save_push_subscription('https://slow.example.com/hang','pk','au')`), /Not a push endpoint/);
  await q(ids.r1, `SELECT public.save_push_subscription('https://web.push.apple.com/QWERTY','pk','au')`);
  await q(ids.r1, `SELECT public.save_push_subscription('https://updates.push.services.mozilla.com/wpush/v2/abc','pk','au')`);
});

test('no reminder while a payment for the flat waits to be verified, or to someone who no longer owns the flat', async () => {
  // r1's December bill (due 10 Oct in this test) is unpaid; day 12 is a reminder day for 2 / 5
  const pend = await submitPayment(db, ids.r1, { unitId: ids.u101, amount: 1000, details: { reference: '412345678902' } });
  assert.equal(await remind('2026-10-22'), 0, 'paid, waiting for the committee');
  await db.query(`UPDATE payments SET status = 'rejected' WHERE id = $1`, [pend]);
  // a bill still held by someone who is not the flat's owner (a seller who stays on the committee)
  await db.query(`UPDATE bills SET user_id = $1 WHERE unit_id = $2 AND balance_due > 0`, [ids.treasurer, ids.u101]);
  assert.equal(await remind('2026-10-22'), 0, 'the treasurer does not own flat 101');
  await db.query(`UPDATE bills SET user_id = $1 WHERE unit_id = $2 AND balance_due > 0`, [ids.r1, ids.u101]);
  assert.equal(await remind('2026-10-22'), 1);
});

test('one dues reminder per bill per day is enforced by the database', async () => {
  const idx = (await db.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'notifications' AND indexname = 'uq_notifications_dues_reminder'`)).rows;
  assert.equal(idx.length, 1);
});

// ---- 047: the notifications say how the flat paid --------------------------------------------------------------
const todayIST = async () => (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
const forPayment = async (payId) => (await db.query(
  `SELECT n.user_id, n.kind, n.title, n.body, n.link FROM notifications n WHERE n.ref_id = $1 ORDER BY n.created_at, n.title`, [payId])).rows;
const recipients = (rows) => rows.map((r) => r.user_id).sort();
const sortIds = (...u) => [...u].sort();
const verifyPay = (user, id, approve, notes = null) => q(user, 'SELECT public.verify_payment($1,$2,$3)', [id, approve, notes]);
const recordPay = async (user, unit, method, amount, details = {}) =>
  (await q(user, 'SELECT public.record_payment($1,$2,$3,(now() AT TIME ZONE \'Asia/Kolkata\')::date,$4::jsonb) AS r', [unit, method, amount, JSON.stringify(details)]))[0].r;

test('a member UPI or net banking payment: "Payment to verify" to the committee, not the payer', async () => {
  await db.query(`UPDATE society_memberships SET is_active = true WHERE user_id = $1`, [ids.r2]); // removed by an earlier test
  const pay = await submitPayment(db, ids.r2, { unitId: ids.u102, amount: 700, details: { reference: '512345678901' } });
  const rows = await forPayment(pay);
  assert.deepEqual(recipients(rows), sortIds(ids.secretary, ids.treasurer));
  for (const r of rows) {
    assert.equal(r.title, 'Payment to verify: Flat 102 · ₹700.00');
    assert.equal(r.kind, 'payment_to_verify');
    assert.equal(r.body, null);
    assert.equal(r.link, 'payments');
  }
  const nb = await submitPayment(db, ids.r2, { unitId: ids.u102, method: 'neft_rtgs', amount: 800, details: { reference: 'HDFCR52026113001' } });
  assert.ok((await forPayment(nb)).every((r) => r.title === 'Payment to verify: Flat 102 · ₹800.00'));
});

test('a member cheque: "Cheque to clear"', async () => {
  const d = await todayIST();
  const pay = await submitPayment(db, ids.r2, { unitId: ids.u102, method: 'cheque', amount: 900,
    details: { cheque_number: '555001', cheque_bank: 'HDFC Bank', cheque_date: d } });
  const rows = await forPayment(pay);
  assert.deepEqual(recipients(rows), sortIds(ids.secretary, ids.treasurer));
  assert.ok(rows.every((r) => r.title === 'Cheque to clear: Flat 102 · ₹900.00' && r.body === null && r.kind === 'payment_to_verify'));
});

test('a committee cheque: "Cheque to clear" to the others who verify, not the one who entered it', async () => {
  const d = await todayIST();
  const r = await recordPay(ids.treasurer, ids.u101, 'cheque', 1100, { cheque_number: '555002', cheque_bank: 'SBI', cheque_date: d });
  const rows = await forPayment(r.payment_id);
  assert.deepEqual(recipients(rows), [ids.secretary]);
  assert.equal(rows[0].title, 'Cheque to clear: Flat 101 · ₹1,100.00');
});

test('a member cash payment: "Cash to confirm" to the committee', async () => {
  const pay = await submitPayment(db, ids.r1, { unitId: ids.u101, method: 'cash', amount: 400, details: { received_by_name: 'Ramesh the guard' } });
  const rows = await forPayment(pay);
  assert.deepEqual(recipients(rows), sortIds(ids.secretary, ids.treasurer));
  assert.ok(rows.every((r) => r.title === 'Cash to confirm: Flat 101 · ₹400.00' && r.body === null));
});

test('a member cash payment naming who received it: the named person is asked, the others are told to confirm', async () => {
  const pay = await submitPayment(db, ids.r1, { unitId: ids.u101, method: 'cash', amount: 450, details: { received_by_user_id: ids.treasurer } });
  const rows = await forPayment(pay);
  const byUser = Object.fromEntries(rows.map((r) => [r.user_id, r]));
  assert.deepEqual(recipients(rows), sortIds(ids.secretary, ids.treasurer));
  assert.equal(byUser[ids.treasurer].title, 'Cash from Flat 101: ₹450.00');
  assert.equal(byUser[ids.treasurer].body, 'Did you receive it? Verify it in Payments.');
  assert.equal(byUser[ids.secretary].title, 'Cash to confirm: Flat 101 · ₹450.00');
});

test('committee cash: silent at insert, then "Payment recorded" to the member when verified', async () => {
  const r = await recordPay(ids.treasurer, ids.u101, 'cash', 500);
  assert.equal(r.status, 'verified');
  const rows = await forPayment(r.payment_id);
  assert.deepEqual(rows.map((x) => [x.user_id, x.kind, x.title, x.body]),
    [[ids.r1, 'payment_result', 'Payment recorded', `₹500.00 for Flat 101 · receipt ${r.receipt_number}`]]);
});

test('committee cash for a flat with no owner verifies and notifies nobody', async () => {
  const u = (await db.query(`INSERT INTO units (society_id, building_id, wing_id, unit_number)
    SELECT society_id, building_id, wing_id, '103' FROM units WHERE id = $1 RETURNING id`, [ids.u101])).rows[0].id;
  const r = await recordPay(ids.secretary, u, 'cash', 600);
  assert.equal(r.status, 'verified');
  assert.equal((await db.query('SELECT user_id FROM payments WHERE id = $1', [r.payment_id])).rows[0].user_id, null);
  assert.equal((await forPayment(r.payment_id)).length, 0);
});

test('a cheque cleared tells the member; verified UPI says "Payment verified"', async () => {
  const d = await todayIST();
  const r = await recordPay(ids.treasurer, ids.u102, 'cheque', 1200, { cheque_number: '555003', cheque_bank: 'SBI', cheque_date: d });
  await verifyPay(ids.secretary, r.payment_id, true);
  const rows = (await forPayment(r.payment_id)).filter((x) => x.kind === 'payment_result');
  assert.deepEqual(rows.map((x) => [x.user_id, x.title, x.body]),
    [[ids.r2, 'Cheque cleared', `₹1,200.00 for Flat 102 · receipt ${(await db.query('SELECT receipt_number FROM payments WHERE id=$1', [r.payment_id])).rows[0].receipt_number}`]]);
  const upi = await submitPayment(db, ids.r2, { unitId: ids.u102, amount: 300, details: { reference: '512345678903' } });
  await verifyPay(ids.secretary, upi, true);
  const res = (await forPayment(upi)).filter((x) => x.kind === 'payment_result');
  assert.deepEqual(res.map((x) => [x.user_id, x.title]), [[ids.r2, 'Payment verified']]);
  assert.match(res[0].body, /^₹300.00 for Flat 102 · receipt /);
});

test('a cheque bounced tells the member the reason', async () => {
  const d = await todayIST();
  const r = await recordPay(ids.treasurer, ids.u102, 'cheque', 1300, { cheque_number: '555004', cheque_bank: 'SBI', cheque_date: d });
  await verifyPay(ids.secretary, r.payment_id, false, 'Insufficient funds');
  const rows = (await forPayment(r.payment_id)).filter((x) => x.kind === 'payment_result');
  assert.deepEqual(rows.map((x) => [x.user_id, x.title, x.body]), [[ids.r2, 'Cheque bounced', 'Insufficient funds']]);
});

test('other rejections say "Payment rejected"; a withdrawn payment tells nobody', async () => {
  const a = await submitPayment(db, ids.r2, { unitId: ids.u102, amount: 310, details: { reference: '512345678904' } });
  await verifyPay(ids.secretary, a, false, 'Not in the bank');
  const rows = (await forPayment(a)).filter((x) => x.kind === 'payment_result');
  assert.deepEqual(rows.map((x) => [x.user_id, x.title]), [[ids.r2, 'Payment rejected']]);
  assert.match(rows[0].body, /^₹310.00 for Flat 102/);

  const w = await submitPayment(db, ids.r2, { unitId: ids.u102, amount: 320, details: { reference: '512345678905' } });
  await q(ids.r2, 'SELECT public.withdraw_payment($1)', [w]);
  assert.equal((await db.query('SELECT verification_notes FROM payments WHERE id=$1', [w])).rows[0].verification_notes, 'Withdrawn by member');
  assert.equal((await forPayment(w)).filter((x) => x.kind === 'payment_result').length, 0);
});

test('the Accountant hears about payments to verify', async () => {
  const cm = await createUser(db, 'cm@notify.test');
  await q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'cm@notify.test','committee_member',$2)`, [ids.societyId, ids.secretary]);
  await q(cm, 'SELECT public.claim_my_invites()');
  await q(ids.secretary, 'SELECT public.set_accountant($1,$2,true)', [ids.societyId, cm]);
  const pay = await submitPayment(db, ids.r2, { unitId: ids.u102, amount: 330, details: { reference: '512345678906' } });
  assert.deepEqual(recipients(await forPayment(pay)), sortIds(ids.secretary, ids.treasurer, cm));
});

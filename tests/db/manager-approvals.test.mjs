// 052: every decision, vendor payment and governance step is the committee's (Secretary, Chairman, Treasurer,
// society admin). A Manager does the work but never decides; approvals cannot get stuck when the maker is one of
// too few approvers.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];

const setPlan = (societyId, code) => db.query(
  `UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = $2), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1,
     current_period_end = CASE WHEN $2 = 'free' THEN NULL ELSE current_date + 300 END
   WHERE society_id = $1`, [societyId, code]);

const newSociety = async (secretary, email, name) => asUser(db, secretary, async (tx) => {
  const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
    [name, email])).rows[0].id;
  await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
  return id;
});

// The committee invites someone and they sign up and accept
const join = async (by, societyId, email, role, unitNumber = null) => {
  await q(by, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,$2,$3,(SELECT id FROM units WHERE society_id=$1 AND unit_number=$4),$5)`, [societyId, email, role, unitNumber, by]);
  const user = await createUser(db, email);
  await q(user, 'SELECT public.claim_my_invites()');
  return user;
};

const newBill = async (maker, societyId, title) => val(maker,
  `INSERT INTO expenses (society_id, category, title, subtotal) VALUES ($1,'security',$2,10000) RETURNING id`, [societyId, title]);
const decide = (user, id, approve, notes = null) => val(user, 'SELECT public.decide_expense($1,$2,$3)', [id, approve, notes]);

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@appr.test');
  const societyId = await newSociety(secretary, 'sec@appr.test', 'Approval Heights');
  await setPlan(societyId, 'basic');
  const treasurer = await join(secretary, societyId, 'tre@appr.test', 'treasurer');
  const resident = await join(secretary, societyId, 'res@appr.test', 'resident_owner', '101');
  const manager = await join(secretary, societyId, 'mgr@appr.test', 'manager');
  const unit = async (n) => (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number=$2`, [societyId, n])).rows[0].id;
  ids = { societyId, secretary, treasurer, resident, manager, u101: await unit('101'), u102: await unit('102') };
});

test('a Manager cannot pass any decision, payment or governance function', async () => {
  const s = ids.societyId;
  const bill = await newBill(ids.treasurer, s, 'Lift AMC');
  const joiner = await createUser(db, 'joiner@appr.test');
  const joinRequest = (await db.query(`INSERT INTO join_requests (society_id, user_id, full_name) VALUES ($1,$2,'Joiner') RETURNING id`,
    [s, joiner])).rows[0].id;
  const flatRequest = (await db.query(`INSERT INTO flat_requests (society_id, unit_id, kind) VALUES ($1,$2,'noc') RETURNING id`,
    [s, ids.u101])).rows[0].id;
  const proposal = (await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'ADJ-T001','journal',current_date,'Test reason','[]',$2) RETURNING id`, [s, ids.treasurer])).rows[0].id;
  const imp = (await db.query(`INSERT INTO book_imports (society_id, status, as_of, fy_start)
    VALUES ($1,'approved','2026-03-31','2025-04-01') RETURNING id`, [s])).rows[0].id;
  const voucher = (await db.query(`INSERT INTO book_import_vouchers (import_id, voucher_key, entry_date)
    VALUES ($1,'v1','2025-06-01') RETURNING id`, [imp])).rows[0].id;
  const correction = (await db.query(`INSERT INTO book_import_corrections (import_id, voucher_id, reason, prepared_by)
    VALUES ($1,$2,'Wrong ledger',$3) RETURNING id`, [imp, voucher, ids.treasurer])).rows[0].id;
  const invoice = (await db.query(`INSERT INTO platform_invoices (invoice_number, society_id, plan_id, plan_code, billing_term, kind,
      period_start, period_end, billable_units, rate, months_charged, gross, taxable, gst_rate, gst_amount, total, seller, bill_to, due_on)
    SELECT 'SV-T0001', $1, id, 'pro', 'annual', 'upgrade', current_date, current_date + 300, 2, 10, 12, 240, 240, 18, 43.2, 283.2,
           '{}', '{}', current_date + 15 FROM subscription_plans WHERE tier_code = 'pro' RETURNING id`, [s])).rows[0].id;
  const shifting = (await db.query(`INSERT INTO shiftings (society_id, unit_id, direction, shift_date, shift_time, deposit_amount, deposit_status)
    VALUES ($1,$2,'in',current_date,'10:00',1000,'held') RETURNING id`, [s, ids.u101])).rows[0].id;
  const treasurerRow = (await db.query(`SELECT id FROM society_memberships WHERE society_id=$1 AND user_id=$2`,
    [s, ids.treasurer])).rows[0].id;

  const onlyCommittee = /Only the (society )?committee/i;
  const calls = [
    ['decide_expense', 'SELECT public.decide_expense($1,true)', [bill]],
    ['decide_join_request', `SELECT public.decide_join_request($1,false,NULL,'resident_owner','No')`, [joinRequest]],
    ['decide_request', `SELECT public.decide_request($1,'reject','No')`, [flatRequest]],
    ['decide_adjustment', `SELECT public.decide_adjustment($1,false,'No')`, [proposal]],
    ['decide_opening_balance', `SELECT public.decide_opening_balance($1,false,'No')`, [s]],
    ['decide_books_import', `SELECT public.decide_books_import($1,false,'No')`, [s]],
    ['decide_import_correction', `SELECT public.decide_import_correction($1,false,'No')`, [correction]],
    ['undo_books_import', `SELECT public.undo_books_import($1,'Wrong file')`, [s]],
    ['void_expense', `SELECT public.void_expense($1,'Duplicate')`, [bill]],
    ['record_vendor_payment', 'SELECT public.record_vendor_payment($1,100)', [bill]],
    ['mark_expense_paid', 'SELECT public.mark_expense_paid($1)', [bill]],
    ['record_tds_challan', `SELECT public.record_tds_challan($1,'CH-1',100,current_date,date_trunc('month',current_date)::date)`, [s]],
    ['change_committee_role', `SELECT public.change_committee_role($1,$2,'chairman')`, [s, ids.treasurer], /committee/i],
    ['set_accountant', 'SELECT public.set_accountant($1,$2,true)', [s, ids.treasurer]],
    ['choose_plan', `SELECT public.choose_plan($1,'pro','annual')`, [s]],
    ['attach_gateway_order', `SELECT public.attach_gateway_order($1,'order_T1')`, [invoice]],
    ['remove_member', 'SELECT public.remove_member($1)', [treasurerRow]],
    ['transfer_flat_owner', `SELECT public.transfer_flat_owner($1,'New Owner','new@appr.test',NULL,current_date)`, [ids.u101]],
    ['set_transfer_settings', `SELECT public.set_transfer_settings($1,'{"transfer_fee":100}')`, [s]],
    ['set_shifting_settings', `SELECT public.set_shifting_settings($1,'{"move_in_charge":100}')`, [s]],
    ['refund_shifting_deposit', 'SELECT public.refund_shifting_deposit($1,0,NULL)', [shifting]],
    ['set_reminder_schedule','SELECT public.set_reminder_schedule($1,3,7)', [s]],
    ['new_join_code', 'SELECT public.new_join_code($1)', [s]],
  ];
  const letThrough = [];
  for (const [name, sql, params, expected = onlyCommittee] of calls) {
    try {
      await q(ids.manager, sql, params);
      letThrough.push(`${name}: succeeded`);
    } catch (err) {
      if (!expected.test(err.message)) letThrough.push(`${name}: ${err.message}`);
    }
  }
  assert.deepEqual(letThrough, []);

  // nothing changed
  assert.equal((await db.query('SELECT status FROM expenses WHERE id=$1', [bill])).rows[0].status, 'pending_approval');
  assert.equal((await db.query('SELECT status FROM join_requests WHERE id=$1', [joinRequest])).rows[0].status, 'pending');
  assert.equal((await db.query('SELECT status FROM book_imports WHERE id=$1', [imp])).rows[0].status, 'approved');
  assert.equal((await db.query('SELECT is_active FROM society_memberships WHERE id=$1', [treasurerRow])).rows[0].is_active, true);
});

test('the society\'s settings, bank accounts, CA access and committee invites are committee-only', async () => {
  const s = ids.societyId;
  // societies / society_settings: the update finds no row for the Manager
  await q(ids.manager, `UPDATE societies SET name='Taken Heights' WHERE id=$1`, [s]);
  await q(ids.manager, `UPDATE society_settings SET upi_id='thief@upi' WHERE society_id=$1`, [s]);
  assert.equal((await db.query('SELECT name FROM societies WHERE id=$1', [s])).rows[0].name, 'Approval Heights');
  assert.equal((await db.query('SELECT upi_id FROM society_settings WHERE society_id=$1', [s])).rows[0].upi_id, null);
  // the committee still can
  await q(ids.treasurer, `UPDATE society_settings SET upi_id='society@upi' WHERE society_id=$1`, [s]);
  assert.equal((await db.query('SELECT upi_id FROM society_settings WHERE society_id=$1', [s])).rows[0].upi_id, 'society@upi');

  await assert.rejects(q(ids.manager, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary)
    VALUES ($1,'HDFC','50100999','HDFC0000001','Pune',false)`, [s]), /row-level security/);
  await assert.rejects(q(ids.manager, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
    VALUES ($1,'ca@appr.test','ca','["view_reports"]',$2, now() + interval '7 days')`, [s, ids.manager]), /row-level security/);
  await assert.rejects(q(ids.manager, `INSERT INTO society_professional_access (society_id, professional_user_id, role, granted_by)
    VALUES ($1,$2,'ca',$2)`, [s, ids.manager]), /row-level security/);

  // pending invites: a Manager keeps resident invites, not committee or Manager ones
  const invite = (email, role, unit = null) => val(ids.secretary, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,$2,$3,$4,$5) RETURNING id`, [s, email, role, unit, ids.secretary]);
  const chairInvite = await invite('chair@appr.test', 'chairman');
  const mgrInvite = await invite('mgr2@appr.test', 'manager');
  const resInvite = await invite('owner102@appr.test', 'resident_owner', ids.u102);
  const statusOf = async (id) => (await db.query('SELECT status FROM member_invites WHERE id=$1', [id])).rows[0]?.status;

  for (const id of [chairInvite, mgrInvite]) {
    await q(ids.manager, `UPDATE member_invites SET status='revoked' WHERE id=$1`, [id]);
    await q(ids.manager, `UPDATE member_invites SET email='someone@appr.test' WHERE id=$1`, [id]);
    await q(ids.manager, 'DELETE FROM member_invites WHERE id=$1', [id]);
    assert.equal(await statusOf(id), 'pending');
  }
  // a resident invite cannot be turned into a committee one
  await assert.rejects(q(ids.manager, `UPDATE member_invites SET role='treasurer', unit_id=NULL WHERE id=$1`, [resInvite]),
    /row-level security/);
  await q(ids.manager, `UPDATE member_invites SET status='revoked' WHERE id=$1`, [resInvite]);
  assert.equal(await statusOf(resInvite), 'revoked');
  await q(ids.manager, 'DELETE FROM member_invites WHERE id=$1', [resInvite]);
  assert.equal(await statusOf(resInvite), undefined);
  // the committee revokes the others
  await q(ids.secretary, `UPDATE member_invites SET status='revoked' WHERE id = ANY($1)`, [[chairInvite, mgrInvite]]);
  assert.equal(await statusOf(chairInvite), 'revoked');

  // new_join_code and the other governance steps still work for the committee
  assert.equal(typeof await val(ids.treasurer, 'SELECT public.new_join_code($1)', [s]), 'string');
});

test('a Manager removes residents; a Manager row is removed by the committee only', async () => {
  const s = ids.societyId;
  const tenant = await join(ids.secretary, s, 'tenant@appr.test', 'resident_tenant', '102');
  const other = await join(ids.secretary, s, 'agency@appr.test', 'manager');
  const row = async (user) => (await db.query(`SELECT id FROM society_memberships WHERE society_id=$1 AND user_id=$2`, [s, user])).rows[0].id;

  assert.equal((await val(ids.manager, 'SELECT public.remove_member($1)', [await row(tenant)])).is_active, false);
  await assert.rejects(q(ids.manager, 'SELECT public.remove_member($1)', [await row(other)]), /Only the society committee/);
  assert.equal((await val(ids.treasurer, 'SELECT public.remove_member($1)', [await row(other)])).is_active, false);
  // committee members still leave through "Take off committee"
  await assert.rejects(q(ids.secretary, 'SELECT public.remove_member($1)', [await row(ids.treasurer)]),
    /Take them off the committee first/);
});

test('Secretary + Treasurer, two-step on: a bill the Treasurer made is approved by the Secretary alone', async () => {
  const sec = await createUser(db, 'sec@stuck.test');
  const s = await newSociety(sec, 'sec@stuck.test', 'Stuck Heights');
  const tre = await join(sec, s, 'tre@stuck.test', 'treasurer');
  await q(sec, 'SELECT public.set_accountant($1,$2,true)', [s, tre]);
  await q(sec, 'UPDATE society_settings SET require_two_step_expense_approval = true WHERE society_id=$1', [s]);

  const bill = await newBill(tre, s, 'Pump repair');
  await assert.rejects(decide(tre, bill, true), /another committee member must approve/);
  assert.deepEqual(await decide(sec, bill, true), { status: 'approved', approvals: 1, required: 1 });
  ids.stuck = { s, sec, tre };
});

test('two approvers deciding at once give two rows and one journal', async () => {
  const { s, sec, tre } = ids.stuck;
  const chair = await join(sec, s, 'chair@stuck.test', 'chairman');
  const bill = await newBill(tre, s, 'Painting');

  const [a, b] = await Promise.all([decide(sec, bill, true), decide(chair, bill, true)]);
  assert.deepEqual([a.status, b.status].sort(), ['approved', 'pending_approval']);
  const n = async (sql) => (await db.query(sql, [bill])).rows[0].n;
  assert.equal(await n('SELECT count(*)::int n FROM expense_approvals WHERE expense_id=$1'), 2);
  assert.equal((await db.query('SELECT status FROM expenses WHERE id=$1', [bill])).rows[0].status, 'approved');
  assert.equal(await n('SELECT count(*)::int n FROM journal_entries WHERE reference_event_id=$1'), 1);
});

test('a Manager can fill a missing UTR but not change one', async () => {
  const s = ids.societyId;
  const bill = await newBill(ids.manager, s, 'Security guards');
  await decide(ids.secretary, bill, true);
  assert.equal((await decide(ids.treasurer, bill, true)).status, 'approved');
  const pay = (await val(ids.treasurer, 'SELECT public.record_vendor_payment($1,10000)', [bill])).payment_id;

  await assert.rejects(q(ids.resident, 'SELECT public.set_vendor_payment_reference($1,$2)', [pay, 'UTR1']), /not found/);
  await assert.rejects(q(ids.manager, 'SELECT public.set_vendor_payment_reference($1,$2)', [pay, '  ']), /Enter the UTR/);
  await q(ids.manager, 'SELECT public.set_vendor_payment_reference($1,$2)', [pay, ' HDFC0042 ']);
  assert.equal((await db.query('SELECT reference FROM vendor_payments WHERE id=$1', [pay])).rows[0].reference, 'HDFC0042');
  assert.equal((await db.query('SELECT payment_reference FROM expenses WHERE id=$1', [bill])).rows[0].payment_reference, 'HDFC0042');
  const log = (await db.query(`SELECT user_id, new_value FROM audit_logs WHERE action='vendor_payment.reference_added' AND entity_id=$1`,
    [pay])).rows;
  assert.deepEqual(log, [{ user_id: ids.manager, new_value: { reference: 'HDFC0042', payment_number: 'VP-0001' } }]);

  // once filled, nobody changes it here (the committee included)
  await assert.rejects(q(ids.manager, 'SELECT public.set_vendor_payment_reference($1,$2)', [pay, 'OTHER']), /already has a reference/);
  await assert.rejects(q(ids.secretary, 'SELECT public.set_vendor_payment_reference($1,$2)', [pay, 'OTHER']), /already has a reference/);
});

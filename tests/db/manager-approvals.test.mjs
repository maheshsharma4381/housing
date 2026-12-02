// 052: every decision, vendor payment and governance step is the committee's (Secretary, Chairman, Treasurer,
// society admin). A Manager does the work but never decides; approvals cannot get stuck when the maker is one of
// too few approvers.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment } from './payment-helpers.mjs';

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

// ---------------------------------------------------------------------------- final review: whoever changes a bill is a maker
const editorSociety = async (tag, { twoStep }) => {
  const sec = await createUser(db, `sec@${tag}.test`);
  const s = await newSociety(sec, `sec@${tag}.test`, `${tag} Heights`);
  await setPlan(s, 'basic');
  const tre = await join(sec, s, `tre@${tag}.test`, 'treasurer');
  const mgr = await join(sec, s, `mgr@${tag}.test`, 'manager');
  await q(sec, 'UPDATE society_settings SET require_two_step_expense_approval = $2 WHERE society_id=$1', [s, twoStep]);
  return { s, sec, tre, mgr };
};
const billRow = async (id) => (await db.query('SELECT status, subtotal::float AS subtotal, last_edited_by FROM expenses WHERE id=$1', [id])).rows[0];
const inboxBill = async (user, s, id) => (await val(user, 'SELECT public.committee_inbox($1)', [s])).items.find((i) => i.id === id);

test('whoever changes a rejected bill and sends it again cannot approve it', async () => {
  const { s, sec, tre, mgr } = await editorSociety('Edited', { twoStep: false });
  const bill = await newBill(mgr, s, 'Guards');
  await decide(sec, bill, false, 'Too high');

  // the Treasurer changes the amount and sends it again: they are its last editor
  await q(tre, 'UPDATE expenses SET subtotal = 90000 WHERE id=$1', [bill]);
  assert.equal((await billRow(bill)).last_edited_by, tre);
  await q(tre, 'SELECT public.resubmit_expense($1)', [bill]);
  // nobody writes the editor by hand
  await q(tre, 'UPDATE expenses SET last_edited_by = NULL WHERE id=$1', [bill]);
  await q(tre, 'UPDATE expenses SET last_edited_by = $2 WHERE id=$1', [bill, sec]);
  assert.equal((await billRow(bill)).last_edited_by, tre);

  await assert.rejects(decide(tre, bill, true), /You changed this bill; another committee member must approve it/);
  await assert.rejects(decide(tre, bill, false, 'No'), /You changed this bill/);
  assert.equal(await inboxBill(tre, s, bill), undefined);
  // not asked to approve what they sent again
  const asked = async (user) => (await db.query(`SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND ref_id=$2 AND kind='bill_to_approve'`,
    [user, bill])).rows[0].n;
  assert.equal(await asked(tre), 1); // only the first round
  assert.equal(await asked(sec), 2);

  // the Secretary sees who made it and who changed it, and approves it alone
  const item = await inboxBill(sec, s, bill);
  assert.deepEqual([item.amount, item.made_by, item.required], [90000, 'mgr', 1]);
  assert.match(item.subtitle, /edited by tre$/);
  assert.deepEqual(await decide(sec, bill, true), { status: 'approved', approvals: 1, required: 1 });
  // the maker and the editor both hear it
  for (const user of [mgr, tre]) {
    const n = (await db.query(`SELECT title FROM notifications WHERE user_id=$1 AND ref_id=$2 AND kind='bill_result' ORDER BY created_at DESC`,
      [user, bill])).rows[0];
    assert.equal(n.title, 'Approved: Guards');
  }
});

test('whoever changes a pending bill cannot approve it, and the approvals needed leave them out', async () => {
  const { s, sec, tre, mgr } = await editorSociety('Pending', { twoStep: true });
  const bill = await newBill(mgr, s, 'Lift AMC');
  // two-step on, two approvers: the Manager's bill needs both
  assert.equal((await inboxBill(sec, s, bill)).required, 2);

  await q(tre, 'UPDATE expenses SET subtotal = 12000 WHERE id=$1', [bill]);
  // a later edit by the maker does not free the Treasurer
  await q(mgr, `UPDATE expenses SET invoice_number = 'INV-9' WHERE id=$1`, [bill]);
  assert.equal((await billRow(bill)).last_edited_by, tre);
  // a change that does not touch what the bill pays leaves the editor as it is
  await q(sec, `UPDATE expenses SET title = 'Lift AMC (Nov)' WHERE id=$1`, [bill]);
  assert.equal((await billRow(bill)).last_edited_by, tre);

  await assert.rejects(decide(tre, bill, true), /You changed this bill/);
  assert.equal(await inboxBill(tre, s, bill), undefined);
  // only the Secretary is left to approve: one approval is enough, so it cannot get stuck
  assert.equal((await inboxBill(sec, s, bill)).required, 1);
  assert.deepEqual(await decide(sec, bill, true), { status: 'approved', approvals: 1, required: 1 });
  const log = (await db.query(`SELECT action, new_value ->> 'edited_by' AS edited_by FROM audit_logs
    WHERE entity_id=$1 AND action LIKE 'expense.%approved'`, [bill])).rows;
  assert.deepEqual(log, [{ action: 'expense.approved', edited_by: tre }]);
});

// ---------------------------------------------------------------------------- final review: the Manager hears about their work
test('a payment to verify reaches the Manager (and still the committee)', async () => {
  const s = ids.societyId;
  const pay = await submitPayment(db, ids.resident, { unitId: ids.u101, amount: 1500 });
  const told = (await db.query(`SELECT user_id FROM notifications WHERE ref_id=$1 AND kind='payment_to_verify'`, [pay])).rows
    .map((r) => r.user_id);
  for (const user of [ids.manager, ids.secretary, ids.treasurer]) assert.ok(told.includes(user), user);
  assert.ok(!told.includes(ids.resident));

  // a Manager whose access has ended is not told
  await db.query(`UPDATE society_memberships SET access_until = current_date - 1 WHERE society_id=$1 AND user_id=$2`, [s, ids.manager]);
  const pay2 = await submitPayment(db, ids.resident, { unitId: ids.u101, amount: 1600 });
  const told2 = (await db.query(`SELECT user_id FROM notifications WHERE ref_id=$1 AND kind='payment_to_verify'`, [pay2])).rows
    .map((r) => r.user_id);
  assert.ok(!told2.includes(ids.manager));
  await db.query(`UPDATE society_memberships SET access_until = NULL WHERE society_id=$1 AND user_id=$2`, [s, ids.manager]);
});

test('the Manager hears the committee\'s decision on an adjustment and on the opening balance', async () => {
  const { s, sec, tre, mgr } = await editorSociety('Books', { twoStep: false });
  const toldMgr = async (kind) => (await db.query(`SELECT society_id, title, body, link FROM notifications
    WHERE user_id=$1 AND kind=$2 ORDER BY created_at`, [mgr, kind])).rows;

  // the opening balance, sent back with a reason, then approved
  await q(mgr, 'SELECT public.save_opening_balance($1,$2,$3,$4,$5,$6,$7)', [s, '2026-03-31', '2026-03-31',
    JSON.stringify([{ code: '1000', amount: 1000, side: 'assets' }, { code: '3000', amount: -1000, side: 'liabilities' }]), '[]', '[]', '[]']);
  await q(mgr, 'SELECT public.submit_opening_balance($1)', [s]);
  await q(sec, 'SELECT public.decide_opening_balance($1,false,$2)', [s, 'Check the bank balance']);
  await q(mgr, 'SELECT public.submit_opening_balance($1)', [s]);
  await q(mgr, 'SELECT public.reopen_opening_balance($1)', [s]); // withdrawn by the Manager: nobody is told
  await q(mgr, 'SELECT public.submit_opening_balance($1)', [s]);
  await q(tre, 'SELECT public.decide_opening_balance($1,true)', [s]);
  assert.deepEqual(await toldMgr('opening_result'), [
    { society_id: s, title: 'Opening balance sent back', body: 'Check the bank balance', link: 'opening' },
    { society_id: s, title: 'Opening balance approved', body: 'As on 31 Mar 2026', link: 'opening' },
  ]);

  // an adjustment rejected (with the reason), another approved; a withdrawn one tells nobody
  const lines = JSON.stringify([{ code: '5900', amount: 50 }, { code: '5000', amount: -50 }]);
  const p1 = await val(mgr, `SELECT public.propose_adjustment($1,current_date,'Reclass garden',$2)`, [s, lines]);
  await q(sec, 'SELECT public.decide_adjustment($1,false,$2)', [p1.id, 'Wrong ledger']);
  const p2 = await val(mgr, `SELECT public.propose_adjustment($1,current_date,'Reclass AMC',$2)`, [s, lines]);
  await q(tre, 'SELECT public.decide_adjustment($1,true)', [p2.id]);
  const p3 = await val(mgr, `SELECT public.propose_adjustment($1,current_date,'Reclass pump',$2)`, [s, lines]);
  await q(mgr, 'SELECT public.withdraw_adjustment($1)', [p3.id]);
  const numbers = (await db.query('SELECT id, proposal_number FROM adjustment_proposals WHERE society_id=$1', [s])).rows;
  const no = (id) => numbers.find((r) => r.id === id).proposal_number;
  assert.deepEqual(await toldMgr('adjustment_result'), [
    { society_id: s, title: `Rejected: ${no(p1.id)} · Adjustment`, body: 'Wrong ledger', link: 'audit' },
    { society_id: s, title: `Approved: ${no(p2.id)} · Adjustment`, body: 'Reclass AMC', link: 'audit' },
  ]);
});

// ---------------------------------------------------------------------------- re-review: never a bill nobody can approve
const noApproverLeft = /Only the person who made this bill can change it — no other committee member would be left to approve it\./;

test('two committee members: the one who did not make a bill cannot change it or send it again', async () => {
  const sec = await createUser(db, 'sec@pair.test');
  const s = await newSociety(sec, 'sec@pair.test', 'Pair Heights');
  const tre = await join(sec, s, 'tre@pair.test', 'treasurer');
  const bill = await newBill(tre, s, 'Garden');

  await assert.rejects(q(sec, 'UPDATE expenses SET subtotal = 90000 WHERE id=$1', [bill]), noApproverLeft);
  assert.deepEqual(await billRow(bill), { status: 'pending_approval', subtotal: 10000, last_edited_by: null });
  // a change that does not touch what the bill pays is still the Secretary's to make
  await q(sec, `UPDATE expenses SET title = 'Garden (Nov)' WHERE id=$1`, [bill]);

  // rejected: only its maker sends it again
  await decide(sec, bill, false, 'Too high');
  await assert.rejects(q(sec, 'SELECT public.resubmit_expense($1)', [bill]), noApproverLeft);
  assert.equal((await billRow(bill)).status, 'rejected');
  await q(tre, 'UPDATE expenses SET subtotal = 9000 WHERE id=$1', [bill]);
  await q(tre, 'SELECT public.resubmit_expense($1)', [bill]);
  assert.deepEqual(await decide(sec, bill, true), { status: 'approved', approvals: 1, required: 1 });
});

test('Secretary + Treasurer + Manager: the Secretary may change the Manager\'s bill, and the Treasurer approves it', async () => {
  const { s, sec, tre, mgr } = await editorSociety('Trio', { twoStep: false });
  const bill = await newBill(mgr, s, 'Water tanker');
  await q(sec, 'UPDATE expenses SET subtotal = 11000 WHERE id=$1', [bill]);
  assert.equal((await billRow(bill)).last_edited_by, sec);
  await assert.rejects(decide(sec, bill, true), /You changed this bill/);
  assert.deepEqual(await decide(tre, bill, true), { status: 'approved', approvals: 1, required: 1 });
});

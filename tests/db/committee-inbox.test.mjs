// 052 part D: a rejected vendor bill is edited and sent again (its earlier decisions stay as history), the maker hears
// the outcome, and the committee's simple Home reads one list of what waits on them: committee_inbox().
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

const join = async (by, societyId, email, role, unitNumber = null) => {
  await q(by, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,$2,$3,(SELECT id FROM units WHERE society_id=$1 AND unit_number=$4),$5)`, [societyId, email, role, unitNumber, by]);
  const user = await createUser(db, email);
  await q(user, 'SELECT public.claim_my_invites()');
  return user;
};

const inbox = (user) => val(user, 'SELECT public.committee_inbox($1)', [ids.societyId]);
const itemsOf = async (user, kind) => (await inbox(user)).items.filter((i) => !kind || i.kind === kind);
const newBill = (maker, title, { vendor = null, subtotal = 10000, doc = null } = {}) => val(maker,
  `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, tds_amount, document_url)
   VALUES ($1,$2,'security',$3,$4,0,$5) RETURNING id`, [ids.societyId, vendor, title, subtotal, doc]);
const decide = (user, id, approve, notes = null) => val(user, 'SELECT public.decide_expense($1,$2,$3)', [id, approve, notes]);
const statusOf = async (id) => (await db.query('SELECT status FROM expenses WHERE id=$1', [id])).rows[0].status;
const notesFor = async (user, ref, kind) => (await db.query(
  'SELECT title, body, link FROM notifications WHERE user_id=$1 AND ref_id=$2 AND kind=$3 ORDER BY created_at', [user, ref, kind])).rows;

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@inbox.test');
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Inbox Heights','Road','Pune','Maharashtra','411001','sec@inbox.test','9876543210') AS id`))
      .rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
    await tx.query('UPDATE society_settings SET require_two_step_expense_approval = true WHERE society_id = $1', [id]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate) VALUES ($1,'Maintenance','flat_per_unit',1000)`, [id]);
    return id;
  });
  await setPlan(societyId, 'basic');
  const treasurer = await join(secretary, societyId, 'tre@inbox.test', 'treasurer');
  const chairman = await join(secretary, societyId, 'chair@inbox.test', 'chairman');
  const resident = await join(secretary, societyId, 'res@inbox.test', 'resident_owner', '101');
  const manager = await join(secretary, societyId, 'mgr@inbox.test', 'manager');
  const u101 = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='101'`, [societyId])).rows[0].id;
  ids = { societyId, secretary, treasurer, chairman, resident, manager, u101 };
});

test('the inbox lists what waits on this committee member, not what they made; a Manager cannot open it', async () => {
  const s = ids.societyId;
  // the Manager adds a vendor with bank details (a pending change) and a bill for it; the Secretary makes a bill too
  ids.vendor = await val(ids.manager, `INSERT INTO vendors (society_id, name, phone, bank_name, account_number, ifsc)
    VALUES ($1,'Shiv Security','9800000000','HDFC Bank','501001234567','HDFC0001234') RETURNING id`, [s]);
  ids.change = (await db.query(`SELECT id FROM vendor_bank_changes WHERE vendor_id=$1 AND status='pending'`, [ids.vendor])).rows[0].id;
  ids.guards = await newBill(ids.manager, 'Security guards', { vendor: ids.vendor, doc: `${s}/bills/guards.pdf` });
  ids.tools = await newBill(ids.secretary, 'Garden tools', { subtotal: 2500 });
  const joiner = await createUser(db, 'joiner@inbox.test');
  const joinRequest = (await db.query(`INSERT INTO join_requests (society_id, user_id, full_name, flat_hint) VALUES ($1,$2,'Asha Joiner','102')
    RETURNING id`, [s, joiner])).rows[0].id;
  const flatRequest = (await db.query(`INSERT INTO flat_requests (society_id, unit_id, kind, applicant_id) VALUES ($1,$2,'noc',$3) RETURNING id`,
    [s, ids.u101, ids.resident])).rows[0].id;
  await db.query(`INSERT INTO request_documents (request_id, item_key, path) VALUES ($1,'id',$2)`, [flatRequest, `${s}/requests/id.pdf`]);

  const box = await inbox(ids.secretary);
  assert.deepEqual(box.items.map((i) => [i.kind, i.id]), [
    ['expense', ids.guards], ['join_request', joinRequest], ['flat_request', flatRequest], ['vendor_bank', ids.change],
  ]);
  const [bill, joinItem, flatItem, bankItem] = box.items;
  assert.deepEqual({ ...bill, made_at: undefined }, {
    kind: 'expense', id: ids.guards, title: 'Security guards', subtitle: 'EXP-0001 · Shiv Security', amount: 10000,
    made_by: 'mgr', made_at: undefined, attachment: `${s}/bills/guards.pdf`, approvals: 0, required: 2, pay: null,
  });
  assert.ok(bill.made_at);
  assert.equal(joinItem.made_by, 'Asha Joiner');
  assert.equal(flatItem.title, 'Noc');
  assert.equal(flatItem.subtitle, 'Flat 101');
  assert.equal(flatItem.made_by, 'res');
  assert.equal(flatItem.attachment, `${s}/requests/id.pdf`);
  assert.equal(bankItem.title, 'Shiv Security');
  assert.match(bankItem.subtitle, /HDFC Bank.*501001234567.*HDFC0001234/);
  assert.equal(bankItem.made_by, 'mgr');

  // the Treasurer sees both bills, the Secretary's too, oldest first
  assert.deepEqual((await itemsOf(ids.treasurer, 'expense')).map((i) => i.id), [ids.guards, ids.tools]);

  // only the committee roles open it
  for (const user of [ids.manager, ids.resident]) {
    await assert.rejects(inbox(user), /Only the society committee/);
  }

  // clear what this test added, except the bills and the bank change
  await q(ids.secretary, `SELECT public.decide_join_request($1,false,NULL,'resident_owner','Not known')`, [joinRequest]);
  await q(ids.secretary, `SELECT public.decide_request($1,'reject','Wrong flat')`, [flatRequest]);
});

test('a bill I approved leaves my inbox; once approved it is To pay with the vendor\'s bank details', async () => {
  await q(ids.secretary, 'SELECT public.decide_vendor_bank_change($1,true)', [ids.change]);

  assert.equal((await decide(ids.secretary, ids.guards, true)).status, 'pending_approval');
  assert.deepEqual((await itemsOf(ids.secretary, 'expense')).map((i) => i.id), []);
  const [waiting] = await itemsOf(ids.treasurer, 'expense');
  assert.deepEqual([waiting.id, waiting.approvals, waiting.required], [ids.guards, 1, 2]);
  assert.deepEqual(await notesFor(ids.manager, ids.guards, 'bill_result'), [], 'no word to the maker until it is approved');

  assert.equal((await decide(ids.treasurer, ids.guards, true)).status, 'approved');
  // the maker hears it
  assert.deepEqual(await notesFor(ids.manager, ids.guards, 'bill_result'),
    [{ title: 'Approved: Security guards', body: '₹10,000.00', link: 'expenses' }]);

  const box = await inbox(ids.secretary);
  assert.deepEqual(box.items.map((i) => i.kind), ['to_pay']);
  const [pay] = box.items;
  assert.equal(pay.id, ids.guards);
  assert.deepEqual([pay.approvals, pay.required], [2, 2]);
  assert.deepEqual({ ...pay.pay, bank_changed_at: undefined }, {
    net: 10000, vendor: 'Shiv Security', bank_name: 'HDFC Bank', account_number: '501001234567', ifsc: 'HDFC0001234',
    bank_pending: false, bank_changed_at: undefined, bank_changed_by: 'mgr',
  });
  assert.ok(pay.pay.bank_changed_at);
  // the Treasurer: the bill the Secretary made, then To pay
  assert.deepEqual((await itemsOf(ids.treasurer)).map((i) => [i.kind, i.id]), [['expense', ids.tools], ['to_pay', ids.guards]]);

  // the Manager changes the IFSC: To pay keeps the approved details and warns that a change waits
  await q(ids.manager, `UPDATE vendors SET ifsc='ICIC0000001' WHERE id=$1`, [ids.vendor]);
  const after = await itemsOf(ids.secretary);
  assert.deepEqual(after.map((i) => i.kind), ['vendor_bank', 'to_pay']);
  assert.equal(after[1].pay.ifsc, 'HDFC0001234');
  assert.equal(after[1].pay.bank_pending, true);
  const change = after[0].id;
  await q(ids.treasurer, `SELECT public.decide_vendor_bank_change($1,false,'Call the vendor first')`, [change]);
  assert.equal((await itemsOf(ids.secretary, 'to_pay'))[0].pay.bank_pending, false);

  // a part payment leaves the rest to pay; a full one takes it off
  await q(ids.treasurer, 'SELECT public.record_vendor_payment($1,4000)', [ids.guards]);
  assert.equal((await itemsOf(ids.secretary, 'to_pay'))[0].pay.net, 6000);
  await q(ids.treasurer, 'SELECT public.record_vendor_payment($1,6000)', [ids.guards]);
  assert.deepEqual(await itemsOf(ids.secretary, 'to_pay'), []);
});

test('a rejected bill is edited and sent again; its earlier decisions stay as history', async () => {
  const bill = await newBill(ids.manager, 'Lift AMC', { subtotal: 5000 });
  await decide(ids.secretary, bill, true);
  await assert.rejects(q(ids.manager, 'SELECT public.resubmit_expense($1)', [bill]), /Only a rejected bill can be sent again/);
  assert.equal((await decide(ids.treasurer, bill, false, 'Rate too high')).status, 'rejected');

  // the maker hears why
  assert.deepEqual(await notesFor(ids.manager, bill, 'bill_result'),
    [{ title: 'Rejected: Lift AMC', body: 'Rate too high', link: 'expenses' }]);

  // the Manager edits the rejected bill, but sends it again only through resubmit_expense
  await q(ids.manager, 'UPDATE expenses SET subtotal=4500 WHERE id=$1', [bill]);
  for (const status of ['pending_approval', 'draft']) {
    await assert.rejects(q(ids.manager, 'UPDATE expenses SET status=$2 WHERE id=$1', [bill, status]), /Send again/, status);
  }
  await assert.rejects(q(ids.resident, 'SELECT public.resubmit_expense($1)', [bill]), /do not have access/);
  assert.equal(await statusOf(bill), 'rejected');

  const before = (await notesFor(ids.secretary, bill, 'bill_to_approve')).length;
  await q(ids.manager, 'SELECT public.resubmit_expense($1)', [bill]);
  assert.equal(await statusOf(bill), 'pending_approval');
  assert.equal(Number((await db.query('SELECT subtotal FROM expenses WHERE id=$1', [bill])).rows[0].subtotal), 4500);
  // both decisions of the first round are kept, superseded
  const rounds = (await db.query(`SELECT approver_id, decision, notes, superseded_at IS NOT NULL AS old FROM expense_approvals
    WHERE expense_id=$1 ORDER BY created_at`, [bill])).rows;
  assert.deepEqual(rounds, [
    { approver_id: ids.secretary, decision: 'approved', notes: null, old: true },
    { approver_id: ids.treasurer, decision: 'rejected', notes: 'Rate too high', old: true },
  ]);
  // the committee is told again, and the bill waits on both of them afresh
  assert.equal((await notesFor(ids.secretary, bill, 'bill_to_approve')).length, before + 1);
  for (const user of [ids.secretary, ids.treasurer]) {
    const item = (await itemsOf(user, 'expense')).find((i) => i.id === bill);
    assert.deepEqual([item.amount, item.approvals, item.required], [4500, 0, 2]);
  }
  const log = (await db.query(`SELECT user_id FROM audit_logs WHERE action='expense.resubmitted' AND entity_id=$1`, [bill])).rows;
  assert.deepEqual(log, [{ user_id: ids.manager }]);

  // a second round: the earlier deciders decide again
  assert.equal((await decide(ids.treasurer, bill, true)).status, 'pending_approval');
  assert.deepEqual(await decide(ids.secretary, bill, true), { status: 'approved', approvals: 2, required: 2 });
  await assert.rejects(q(ids.manager, 'SELECT public.resubmit_expense($1)', [bill]), /Only a rejected bill can be sent again/);
  const titles = (await notesFor(ids.manager, bill, 'bill_result')).map((n) => n.title);
  assert.deepEqual(titles, ['Rejected: Lift AMC', 'Approved: Lift AMC']);
});

test('an edit of a pending bill clears only the current round, not the history', async () => {
  const bill = await newBill(ids.manager, 'Pest control', { subtotal: 3000 });
  await decide(ids.secretary, bill, false, 'Wrong vendor');
  await q(ids.manager, 'SELECT public.resubmit_expense($1)', [bill]);
  await decide(ids.chairman, bill, true);
  await q(ids.manager, 'UPDATE expenses SET subtotal=3200 WHERE id=$1', [bill]);
  const rows = (await db.query(`SELECT approver_id, superseded_at IS NOT NULL AS old FROM expense_approvals WHERE expense_id=$1`,
    [bill])).rows;
  assert.deepEqual(rows, [{ approver_id: ids.secretary, old: true }]);
});

test('adjustments, the opening balance and a books import wait on everyone but whoever made them', async () => {
  const s = ids.societyId;
  const proposal = (await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'ADJ-T001','journal',current_date,'Reclass the deposit','[{"code":"X","amount":750},{"code":"Y","amount":-750}]',$2)
    RETURNING id`, [s, ids.treasurer])).rows[0].id;
  await db.query(`INSERT INTO opening_balances (society_id, audited_as_of, live_on, status, submitted_by, submitted_at)
    VALUES ($1,'2026-03-31','2026-04-01','submitted',$2,now())`, [s, ids.secretary]);
  const imp = (await db.query(`INSERT INTO book_imports (society_id, status, as_of, fy_start, file_name, prepared_by, submitted_by, submitted_at)
    VALUES ($1,'submitted','2026-03-31','2025-04-01','books.xlsx',$2,$2,now()) RETURNING id`, [s, ids.chairman])).rows[0].id;
  const kinds = async (user) => (await itemsOf(user)).filter((i) => ['adjustment', 'opening_balance', 'books_import'].includes(i.kind))
    .map((i) => [i.kind, i.id]);

  assert.deepEqual(await kinds(ids.secretary), [['adjustment', proposal], ['books_import', imp]]);
  assert.deepEqual(await kinds(ids.treasurer), [['opening_balance', s], ['books_import', imp]]);
  assert.deepEqual(await kinds(ids.chairman), [['adjustment', proposal], ['opening_balance', s]]);
  const adj = (await itemsOf(ids.chairman, 'adjustment'))[0];
  assert.deepEqual([adj.title, adj.subtitle, adj.amount, adj.made_by], ['ADJ-T001 · Adjustment', 'Reclass the deposit', 750, 'tre']);

  await db.query('DELETE FROM adjustment_proposals WHERE id=$1', [proposal]);
  await db.query('DELETE FROM opening_balances WHERE society_id=$1', [s]);
  await db.query('DELETE FROM book_imports WHERE id=$1', [imp]);
});

test('the summary: collected and billed this month (India dates), and what the bank ledgers hold', async () => {
  const s = ids.societyId;
  const start = (await inbox(ids.secretary)).summary;
  await q(ids.secretary, `SELECT public.generate_bills($1, date_trunc('month', current_date)::date,
    (date_trunc('month', current_date) + interval '1 month - 1 day')::date, current_date + 10)`, [s]);
  // the bills are dated today in India (generate_bills stamps the server's UTC date; they differ from 00:00 to 05:30 IST)
  await db.query('UPDATE bills SET bill_date = public.ist_today() WHERE society_id=$1', [s]);
  const billed = Number((await db.query('SELECT sum(total_amount) AS n FROM bills WHERE society_id=$1', [s])).rows[0].n);
  assert.ok(billed > 0);

  const pay = await submitPayment(db, ids.resident, { unitId: ids.u101, amount: 1000 });
  assert.equal(Number((await inbox(ids.secretary)).summary.collected_month), Number(start.collected_month), 'not verified yet');
  await q(ids.treasurer, 'SELECT public.verify_payment($1,true)', [pay]);
  await db.query('UPDATE payments SET payment_date = public.ist_today() WHERE id=$1', [pay]);

  const end = (await inbox(ids.secretary)).summary;
  assert.equal(Number(end.billed_month), billed);
  assert.equal(Number(end.collected_month), Number(start.collected_month) + 1000);
  assert.equal(Number(end.bank_balance), Number(start.bank_balance) + 1000);
  // the vendor payments above went out of the bank
  assert.equal(Number(start.bank_balance), -10000);
});

test('"today" is the date in India: just after midnight IST on the 1st is already the new month', async () => {
  const day = async (at) => (await db.query(`SELECT to_char(public.ist_today($1::timestamptz), 'YYYY-MM-DD') AS d`, [at])).rows[0].d;
  assert.equal(await day('2026-11-30T19:00:00Z'), '2026-12-01'); // 00:30 IST on 1 Dec, still 30 Nov in UTC
  assert.equal(await day('2026-11-30T18:29:00Z'), '2026-11-30'); // 23:59 IST
  assert.equal(await day('2026-12-01T10:00:00Z'), '2026-12-01');
  assert.equal(Number((await db.query(`SELECT public.ist_today() - (now() AT TIME ZONE 'Asia/Kolkata')::date AS n`)).rows[0].n), 0);
});

test("a bill pointing at another society's vendor shows none of that vendor's details", async () => {
  // another society's vendor, with approved bank details
  const sec2 = await createUser(db, 'sec@other.test');
  const other = await asUser(db, sec2, async (tx) => (await tx.query(
    `SELECT public.create_society('Other Heights','Road','Pune','Maharashtra','411001','sec@other.test','9876543210') AS id`)).rows[0].id);
  await db.query(`SELECT set_config('sahvaas.vendor_bank_apply','on',false)`);
  const foreign = (await db.query(`INSERT INTO vendors (society_id, name, phone, bank_name, account_number, ifsc, bank_changed_at, bank_changed_by)
    VALUES ($1,'Far Away Traders','9811111111','SBI','99887766','SBIN0000001',now(),$2) RETURNING id`, [other, sec2])).rows[0].id;
  await db.query(`SELECT set_config('sahvaas.vendor_bank_apply','off',false)`);
  await db.query(`INSERT INTO vendor_bank_changes (society_id, vendor_id, account_number, requested_by) VALUES ($1,$2,'11112222',$3)`,
    [other, foreign, sec2]);

  // a bill in this society that names it. A bill cannot get there through the app any more (052 section 5), so the
  // row is pointed at it directly, with triggers off, to check that the inbox still shows none of that vendor's details.
  const bill = await newBill(ids.manager, 'Odd bill', { subtotal: 1200 });
  await db.exec(`SET session_replication_role = replica; UPDATE expenses SET vendor_id='${foreign}' WHERE id='${bill}'; SET session_replication_role = origin;`);
  const number = (await db.query('SELECT expense_number FROM expenses WHERE id=$1', [bill])).rows[0].expense_number;
  const pending = (await itemsOf(ids.secretary, 'expense')).find((i) => i.id === bill);
  assert.equal(pending.subtitle, number);
  await decide(ids.secretary, bill, true);
  await decide(ids.treasurer, bill, true);

  const pay = (await itemsOf(ids.secretary, 'to_pay')).find((i) => i.id === bill);
  assert.equal(pay.subtitle, number);
  assert.deepEqual(pay.pay, {
    net: 1200, vendor: null, bank_name: null, account_number: null, ifsc: null,
    bank_pending: false, bank_changed_at: null, bank_changed_by: null,
  });
});

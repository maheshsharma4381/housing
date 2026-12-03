// 053 part A: the year-end checklist (computed by the database), TDS return records, the manual bank confirmation
// and the Secretary letting an Open item go.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser, applyMigration } from './harness.mjs';
import { setPlan, newSociety, join, grantPro, lockYear, letGoAll } from './year-close-helpers.mjs';

const FY = '2026-03-31';
let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const checklist = (user, s, fy = FY) => val(user, 'SELECT public.year_end_checklist($1,$2)', [s, fy]);
const states = (c) => Object.fromEntries(c.items.map((i) => [i.key, i.state]));
const item = (c, key) => c.items.find((i) => i.key === key);
const saveReturn = (user, s, quarter, filedOn, ack, path = null) =>
  val(user, 'SELECT public.save_tds_return($1,$2,$3,$4,$5,$6)', [s, FY, quarter, filedOn, ack, path]);
const bankLine = (s, account, date, kind = null) => db.query(
  `INSERT INTO bank_transactions (society_id, bank_account_id, transaction_date, value_date, description, type, amount, match_kind)
   VALUES ($1,$2,$3,$3,'NEFT','credit',1000,$4) RETURNING id`, [s, account, date, kind]);
const bankAccount = async (s) => (await db.query(
  `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary, ledger_id)
   VALUES ($1,'SBI','10000000001','SBIN0000001','Baner',true,(SELECT id FROM accounts WHERE society_id=$1 AND code='1000'))
   RETURNING id`, [s])).rows[0].id;

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@close.test');
  const societyId = await newSociety(db, secretary, 'sec@close.test', 'Close Heights');
  await setPlan(db, societyId, 'pro');
  await db.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [societyId]);
  const treasurer = await join(db, secretary, societyId, 'tre@close.test', 'treasurer');
  const manager = await join(db, secretary, societyId, 'mgr@close.test', 'manager');
  const resident = await join(db, secretary, societyId, 'res@close.test', 'resident_owner', '101');
  const ca = await createUser(db, 'ca@close.test');
  await grantPro(db, societyId, ca, 'ca', ['view_reports', 'manage_accounts']);
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Eagle Guards','9000000001','AAEFE9921Q')
    RETURNING id`, [societyId])).rows[0].id;
  const u101 = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='101'`, [societyId])).rows[0].id;
  ids = { societyId, secretary, treasurer, manager, resident, ca, vendor, u101, bank: await bankAccount(societyId) };

  // a second society (Pro) that never imported a bank statement
  const sec2 = await createUser(db, 'sec@other.test');
  const s2 = await newSociety(db, sec2, 'sec@other.test', 'Other Heights');
  await setPlan(db, s2, 'pro');
  const mgr2 = await join(db, sec2, s2, 'mgr2@other.test', 'manager');
  const res2 = await join(db, sec2, s2, 'res2@other.test', 'resident_owner', '101');
  ids.other = { s: s2, sec: sec2, mgr: mgr2, res: res2, bank: await bankAccount(s2) };
});

test('an empty society: payments, vendor bills and decisions Done; depreciation and TDS Not needed; bank Open until confirmed', async () => {
  const c = await checklist(ids.manager, ids.societyId);
  assert.deepEqual(states(c), {
    payments: 'done', bank: 'open', depreciation: 'not_needed', tds_deposit: 'not_needed',
    tds_returns: 'not_needed', vendor_bills: 'done', decisions: 'done',
  });
  assert.deepEqual(c.items.map((i) => i.key), ['payments', 'bank', 'depreciation', 'tds_deposit', 'tds_returns', 'vendor_bills', 'decisions']);
  assert.equal(item(c, 'bank').count, 0);
  assert.equal(item(c, 'bank').let_go, null);
  assert.deepEqual([c.fy_end, c.ended, c.locked, c.clear], [FY, true, false, false]);
  assert.deepEqual(c.tds_returns, []);
  assert.equal(c.auditor, null);
  assert.deepEqual(c.can, { keep_books: true, let_go: false, mark: false, self_approve_lock: false });
  assert.deepEqual((await checklist(ids.secretary, ids.societyId)).can,
    { keep_books: true, let_go: true, mark: true, self_approve_lock: false });
  assert.deepEqual(c.required_quarters, []);
  assert.equal(c.legacy_lock, null);
  assert.equal(await val(ids.secretary, 'SELECT public.fy_label_of($1)', [FY]), 'FY 2025-26');
});

test('each Open item counts what is left', async () => {
  const s = ids.societyId;
  // payments waiting to be verified: one in the year, one after it
  for (const [n, date] of [[1, '2025-06-10'], [2, '2026-04-10']]) {
    await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method, transaction_reference_utr,
      payment_date) VALUES ($1,$2,$3,$4,1000,'upi',$5,$6)`, [s, ids.u101, ids.resident, `PAY-T${n}`, `12345678901${n}`, date]);
  }
  // an approved bill not paid yet is a normal year-end creditor, not a stuck bill: still Done
  const owed = await val(ids.manager, `INSERT INTO expenses (society_id, category, title, subtotal, invoice_date)
    VALUES ($1,'security','Lift AMC',5000,'2025-08-15') RETURNING id`, [s]);
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [owed]);
  assert.deepEqual((await db.query('SELECT status, payment_status FROM expenses WHERE id=$1', [owed])).rows[0],
    { status: 'approved', payment_status: 'unpaid' });
  const bills = item(await checklist(ids.manager, s), 'vendor_bills');
  assert.deepEqual([bills.state, bills.count], ['done', 0]);
  // a vendor bill waiting for approval: Open, count 1
  await q(ids.manager, `INSERT INTO expenses (society_id, category, title, subtotal, invoice_date)
    VALUES ($1,'security','Night guards',10000,'2025-07-01')`, [s]);
  // a journal waiting for the committee (and a year lock proposal, which is not a decision on this list)
  await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'AP-T001','journal','2025-08-01','Reclass garden','[]',$2),
           ($1,'AP-T002','journal','2026-05-01','Next year reclass','[]',$2)`, [s, ids.manager]);
  // an asset in use during the year
  await db.query(`INSERT INTO fixed_assets (society_id, asset_number, name, account_code, put_to_use_date, cost, dep_rate)
    VALUES ($1,'FA-T1','CCTV','1500','2025-05-01',100000,15)`, [s]);
  // a bill with TDS approved and paid in the year: the TDS is still to be deposited
  const bill = await val(ids.manager, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, tds_amount, tds_section,
    tds_rate, invoice_number, invoice_date) VALUES ($1,$2,'security','Guards',40000,800,'194C',2,'EG-1','2025-11-01') RETURNING id`,
  [s, ids.vendor]);
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [bill]);
  await q(ids.treasurer, `SELECT public.record_vendor_payment($1,39200,800,'neft','UTR1','2025-11-15')`, [bill]);

  let c = await checklist(ids.manager, s);
  assert.deepEqual(states(c), {
    payments: 'open', bank: 'open', depreciation: 'open', tds_deposit: 'open',
    tds_returns: 'open', vendor_bills: 'open', decisions: 'open',
  });
  const counts = Object.fromEntries(c.items.map((i) => [i.key, [i.count, i.amount]]));
  assert.deepEqual(counts, {
    payments: [1, null], bank: [0, null], depreciation: [1, null], tds_deposit: [1, 800],
    tds_returns: [1, null], vendor_bills: [1, null], decisions: [1, null], // TDS deducted in Q3 only: Q3's return
  });

  // a submitted opening balance up to the year end is a decision too
  await db.query(`INSERT INTO opening_balances (society_id, audited_as_of, live_on, status) VALUES ($1,'2025-03-31','2025-04-01','submitted')`, [s]);
  assert.equal(item(await checklist(ids.manager, s), 'decisions').count, 2);
  await db.query('DELETE FROM opening_balances WHERE society_id = $1', [s]);

  // depreciation posted for the year → Done
  await db.query(`INSERT INTO depreciation_runs (society_id, fy_start, fy_end, total) VALUES ($1,'2025-04-01',$2,1)`, [s, FY]);
  c = await checklist(ids.manager, s);
  assert.equal(item(c, 'depreciation').state, 'done');
  await db.query('DELETE FROM depreciation_runs WHERE society_id = $1', [s]);
});

test('Pro with statement lines counts unmatched lines; manual confirmation is refused there', async () => {
  const s = ids.societyId;
  const [a] = (await bankLine(s, ids.bank, '2025-10-01')).rows;
  await bankLine(s, ids.bank, '2025-11-01', 'ignored');
  await bankLine(s, ids.bank, '2026-05-01'); // next year
  let c = await checklist(ids.manager, s);
  assert.deepEqual([item(c, 'bank').state, item(c, 'bank').count], ['open', 1]);
  assert.deepEqual([c.bank.statement_match, c.bank.lines], [true, 2]);
  await assert.rejects(q(ids.manager, 'SELECT public.set_bank_reconciled($1,$2,true)', [s, FY]), /Match the bank statement lines in Bank Reconciliation instead/);

  await db.query(`UPDATE bank_transactions SET match_kind = 'ignored' WHERE id = $1`, [a.id]);
  c = await checklist(ids.manager, s);
  assert.deepEqual([item(c, 'bank').state, item(c, 'bank').count], ['done', 0]);
});

test('Basic, or Pro without lines: the Manager confirms "Bank reconciled outside Sahvaas"', async () => {
  const { s, mgr, res } = ids.other;
  let c = await checklist(mgr, s);
  assert.deepEqual([item(c, 'bank').state, c.bank.statement_match, c.bank.lines, c.bank.confirmed_by], ['open', false, 0, null]);

  await assert.rejects(q(res, 'SELECT public.set_bank_reconciled($1,$2,true)', [s, FY]), /Only whoever keeps the books can do this/);
  await assert.rejects(q(mgr, `SELECT public.set_bank_reconciled($1,'2026-03-30',true)`, [s]), /Choose a financial year \(it ends on 31 March\)/);
  await q(mgr, 'SELECT public.set_bank_reconciled($1,$2,true)', [s, FY]);
  c = await checklist(mgr, s);
  assert.equal(item(c, 'bank').state, 'done');
  assert.equal(c.bank.confirmed_by, 'mgr2');
  assert.ok(c.bank.confirmed_at);

  await q(mgr, 'SELECT public.set_bank_reconciled($1,$2,false)', [s, FY]);
  c = await checklist(mgr, s);
  assert.deepEqual([item(c, 'bank').state, c.bank.confirmed_by], ['open', null]);
  const log = (await db.query(`SELECT action, user_id FROM audit_logs WHERE society_id=$1 AND action LIKE 'year_end.bank%' ORDER BY timestamp`,
    [s])).rows;
  assert.deepEqual(log, [{ action: 'year_end.bank_confirmed', user_id: mgr }, { action: 'year_end.bank_unconfirmed', user_id: mgr }]);

  // Basic: no statement match even with lines; the manual confirmation is the way
  await setPlan(db, s, 'basic');
  await bankLine(s, ids.other.bank, '2025-12-01');
  c = await checklist(mgr, s);
  assert.deepEqual([item(c, 'bank').state, item(c, 'bank').count, c.bank.statement_match], ['open', 0, false]);
  await q(mgr, 'SELECT public.set_bank_reconciled($1,$2,true)', [s, FY]);
  assert.equal(item(await checklist(mgr, s), 'bank').state, 'done');
});

test('TDS returns: the quarters with a deduction make it Done; saving a quarter again edits it; refused once locked', async () => {
  const s = ids.societyId;
  const filed = [[1, '2025-07-28'], [2, '2025-10-30'], [3, '2026-01-30'], [4, '2026-05-30']];
  const save = ([quarter, on]) => saveReturn(ids.ca, s, quarter, on, `12345678901234${quarter}`, quarter === 1 ? `${s}/tds-returns/q1.pdf` : null);
  // TDS was deducted only in Q3: a nil Q1 return is optional and does not close the item
  await save(filed[0]);
  let c = await checklist(ids.ca, s);
  assert.deepEqual([item(c, 'tds_returns').state, item(c, 'tds_returns').count], ['open', 1]);
  await save(filed[2]);
  c = await checklist(ids.ca, s);
  assert.deepEqual([item(c, 'tds_returns').state, item(c, 'tds_returns').count], ['done', 0]);
  await save(filed[1]);
  await save(filed[3]);
  c = await checklist(ids.ca, s);
  assert.equal(item(c, 'tds_returns').state, 'done');
  assert.deepEqual(c.tds_returns.map((r) => [r.quarter, r.filed_on, r.ack_number, r.recorded_by]), [
    [1, '2025-07-28', '123456789012341', 'ca'], [2, '2025-10-30', '123456789012342', 'ca'],
    [3, '2026-01-30', '123456789012343', 'ca'], [4, '2026-05-30', '123456789012344', 'ca'],
  ]);
  assert.equal(c.tds_returns[0].file_path, `${s}/tds-returns/q1.pdf`);

  // saving Q2 again edits it
  const q2 = c.tds_returns[1].id;
  assert.equal(await saveReturn(ids.manager, s, 2, '2025-10-31', 'AB12CD34'), q2);
  c = await checklist(ids.ca, s);
  assert.equal(c.tds_returns.length, 4);
  assert.deepEqual([c.tds_returns[1].ack_number, c.tds_returns[1].filed_on, c.tds_returns[1].recorded_by], ['AB12CD34', '2025-10-31', 'mgr']);
  const log = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE society_id=$1 AND action='tds_return.saved'`, [s])).rows[0].n;
  assert.equal(log, 5);
  const edit = (await db.query(`SELECT old_value FROM audit_logs WHERE action='tds_return.saved' AND entity_id=$1 ORDER BY timestamp DESC LIMIT 1`,
    [q2])).rows[0].old_value;
  assert.deepEqual(edit, { filed_on: '2025-10-30', ack_number: '123456789012342', file_path: null, recorded_by: ids.ca });

  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-06-01', '123456'), /The filing date must be after the quarter ends and not in the future/);
  await assert.rejects(saveReturn(ids.ca, s, 4, '2026-03-31', '123456'), /after the quarter ends/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2099-01-01', '123456'), /not in the future/);
  await assert.rejects(saveReturn(ids.ca, s, 5, '2025-07-28', '123456'), /Choose a quarter \(Q1 to Q4\)/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-07-28', 'ab-12'), /Enter the acknowledgement number \(6 to 20 letters or digits\)/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-07-28', '123456', `${ids.other.s}/tds-returns/x.pdf`), /Attach a file of this society/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-07-28', '123456', `${s}/expenses/x.pdf`), /Attach a file of this society/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-07-28', '123456', `${s}/tds-returns/`), /Attach a file of this society/);
  await assert.rejects(saveReturn(ids.ca, s, 1, '2025-07-28', '123456', `${s}/tds-returns/../../${ids.other.s}/x.pdf`),
    /Attach a file of this society/);
  await assert.rejects(saveReturn(ids.resident, s, 1, '2025-07-28', '123456'), /Only whoever keeps the books can do this/);

  // the other society's year is locked
  await lockYear(db, ids.other.s, FY);
  await assert.rejects(saveReturn(ids.other.mgr, ids.other.s, 1, '2025-07-28', '123456'), /FY 2025-26 is locked/);
  await assert.rejects(q(ids.other.mgr, 'SELECT public.set_bank_reconciled($1,$2,false)', [ids.other.s, FY]), /FY 2025-26 is locked/);
  assert.equal((await checklist(ids.other.mgr, ids.other.s)).locked, true);
});

test('only the Secretary lets an Open item go, with a reason; it can be withdrawn until the lock', async () => {
  const s = ids.societyId;
  const letGo = (user, key, reason) => val(user, 'SELECT public.let_go_year_end_item($1,$2,$3,$4)', [s, FY, key, reason]);
  const reason = 'Cheque bounced; the member pays again in April';

  await assert.rejects(letGo(ids.treasurer, 'payments', reason), /Only the Secretary can let an item go/);
  await assert.rejects(letGo(ids.manager, 'payments', reason), /Only the Secretary can let an item go/);
  await assert.rejects(letGo(ids.secretary, 'gst', reason), /Unknown checklist item/);
  await assert.rejects(letGo(ids.secretary, 'tds_returns', reason), /Only an open item can be let go/);
  await assert.rejects(letGo(ids.secretary, 'payments', 'short     '), /Write why \(at least 10 characters\)/);

  const id = await letGo(ids.secretary, 'payments', reason);
  let c = await checklist(ids.manager, s);
  const payments = item(c, 'payments');
  assert.equal(payments.state, 'let_go');
  assert.deepEqual([payments.let_go.id, payments.let_go.reason, payments.let_go.by], [id, reason, 'sec']);
  assert.ok(payments.let_go.at);
  assert.deepEqual([payments.let_go.count, payments.let_go.amount], [1, null]);
  await assert.rejects(letGo(ids.secretary, 'payments', reason), /Only an open item can be let go/);

  // one more payment waiting than was let go: Open again, the let-go still shown with its reason
  await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method, transaction_reference_utr,
    payment_date) VALUES ($1,$2,$3,'PAY-T3',1000,'upi','123456789013','2025-07-10')`, [s, ids.u101, ids.resident]);
  c = await checklist(ids.manager, s);
  assert.deepEqual([item(c, 'payments').state, item(c, 'payments').count, item(c, 'payments').let_go.id, item(c, 'payments').let_go.reason],
    ['open', 2, id, reason]);

  // a society admin is the Secretary too: lets it go again at the new count (the outgrown let-go is replaced)
  const admin = await join(db, ids.secretary, s, 'adm@close.test', 'society_admin');
  const id2 = await letGo(admin, 'payments', reason);
  c = await checklist(ids.manager, s);
  assert.deepEqual([item(c, 'payments').state, item(c, 'payments').let_go.id, item(c, 'payments').let_go.by, item(c, 'payments').let_go.count],
    ['let_go', id2, 'adm', 2]);
  assert.equal((await db.query('SELECT public.year_end_open_labels($1,$2) AS l', [s, FY])).rows[0].l,
    'Depreciation posted, TDS deposited, No vendor bill stuck, No decision pending');
  await assert.rejects(q(ids.secretary, 'SELECT public.year_end_open_labels($1,$2)', [s, FY]), /permission denied/);
  await assert.rejects(q(ids.secretary, 'SELECT * FROM public.year_end_items($1,$2)', [s, FY]), /permission denied/);

  await assert.rejects(q(ids.other.sec, 'SELECT public.withdraw_let_go($1)', [id2]), /Let-go not found/);
  await assert.rejects(q(ids.treasurer, 'SELECT public.withdraw_let_go($1)', [id2]), /Only the Secretary/);
  await q(ids.secretary, 'SELECT public.withdraw_let_go($1)', [id2]);
  c = await checklist(ids.manager, s);
  assert.deepEqual([item(c, 'payments').state, item(c, 'payments').let_go], ['open', null]);
  await assert.rejects(q(ids.secretary, 'SELECT public.withdraw_let_go($1)', [id2]), /already withdrawn/);
  await assert.rejects(q(ids.secretary, 'SELECT public.withdraw_let_go($1)', [id]), /already withdrawn/);

  const log = (await db.query(`SELECT action, reason FROM audit_logs WHERE society_id=$1 AND action LIKE 'year_end.let_go%' ORDER BY timestamp`,
    [s])).rows;
  assert.deepEqual(log.map((r) => r.action), ['year_end.let_go', 'year_end.let_go', 'year_end.let_go_withdrawn']);
  assert.equal(log[0].reason, reason);

  // only a year that has ended can be let go
  await assert.rejects(val(ids.secretary, `SELECT public.let_go_year_end_item($1,'2027-03-31','payments',$2)`, [s, reason]),
    /A year can only be let go after 31 March\./);

  // every Open item let go: the checklist is clear
  const again = await letGo(ids.secretary, 'payments', reason);
  assert.deepEqual(await letGoAll(db, ids.secretary, s, FY), ['depreciation', 'tds_deposit', 'vendor_bills', 'decisions']);
  c = await checklist(ids.manager, s);
  assert.equal(c.clear, true);
  assert.equal((await db.query('SELECT public.year_end_open_labels($1,$2) AS l', [s, FY])).rows[0].l, null);

  // once the year locks, a let-go stays as it is
  await q(ids.secretary, 'SELECT public.withdraw_let_go($1)', [item(c, 'decisions').let_go.id]);
  await lockYear(db, s, FY);
  await assert.rejects(q(ids.secretary, 'SELECT public.withdraw_let_go($1)', [again]), /FY 2025-26 is locked/);
  await assert.rejects(letGo(ids.secretary, 'decisions', reason), /FY 2025-26 is locked/);
});

test('the checklist is readable by the committee, the Manager, a CA with report access and an auditor; not by a resident', async () => {
  const s = ids.societyId;
  for (const user of [ids.secretary, ids.treasurer, ids.manager, ids.ca]) {
    assert.equal((await checklist(user, s)).fy_end, FY);
  }
  await assert.rejects(checklist(ids.resident, s), /You do not have access to this society's financial reports/);
  await assert.rejects(checklist(ids.secretary, s, '2026-03-30'), /Choose a financial year \(it ends on 31 March\)/);

  // an auditor without report permissions still reads it, and is the one who marks
  const auditor = await createUser(db, 'aud@close.test', { fullName: 'CA Priya Iyer' });
  await grantPro(db, s, auditor, 'auditor', ['view_expenses']);
  const c = await checklist(auditor, s);
  assert.deepEqual(c.auditor, { name: 'CA Priya Iyer' });
  assert.deepEqual(c.can, { keep_books: false, let_go: false, mark: true, self_approve_lock: false });
  assert.deepEqual((await checklist(ids.secretary, s)).can, { keep_books: true, let_go: true, mark: false, self_approve_lock: false });
  assert.equal(c.locked, true);
  assert.equal(await val(auditor, 'SELECT public.is_society_auditor($1)', [s]), true);
  assert.equal(await val(ids.secretary, 'SELECT public.is_society_secretary($1)', [s]), true);
  assert.equal(await val(ids.treasurer, 'SELECT public.is_society_secretary($1)', [s]), false);

  // an expired auditor grant does not count
  const old = await createUser(db, 'old@other.test');
  await grantPro(db, ids.other.s, old, 'auditor', ['view_expenses'], { expiresAt: new Date(Date.now() - 86400000).toISOString() });
  await assert.rejects(checklist(old, ids.other.s), /do not have access/);
  const c2 = await checklist(ids.other.sec, ids.other.s);
  assert.equal(c2.auditor, null);
  assert.equal(c2.can.mark, true);
  // nor a revoked one
  const gone = await createUser(db, 'gone@other.test');
  await grantPro(db, ids.other.s, gone, 'auditor', ['view_expenses'], { status: 'revoked' });
  await assert.rejects(checklist(gone, ids.other.s), /do not have access/);
  assert.equal(await val(gone, 'SELECT public.is_society_auditor($1)', [ids.other.s]), false);
  assert.equal((await checklist(ids.other.sec, ids.other.s)).auditor, null);

  // the tables: readable by those who read the checklist, written only through the functions
  assert.equal((await q(ids.treasurer, 'SELECT * FROM tds_returns WHERE society_id=$1', [s])).length, 4);
  assert.equal((await q(auditor, 'SELECT * FROM year_end_let_goes WHERE society_id=$1', [s])).length, 7);
  assert.equal((await q(ids.resident, 'SELECT * FROM tds_returns WHERE society_id=$1', [s])).length, 0);
  assert.equal((await q(ids.other.res,'SELECT * FROM year_end_bank_confirmations')).length, 0);
  await assert.rejects(q(ids.manager, `INSERT INTO year_end_bank_confirmations (society_id, fy_end, confirmed_by) VALUES ($1,'2025-03-31',$2)`,
    [s, ids.manager]), /row-level security/);
  await assert.rejects(q(ids.manager, `INSERT INTO tds_returns (society_id, fy_end, quarter, filed_on, ack_number)
    VALUES ($1,'2025-03-31',1,'2024-07-30','123456')`, [s]), /row-level security/);
});

test('TDS deposited: March TDS deposited by 30 April is Done; an old unpaid balance keeps it Open; a let-go holds only up to its amount', async () => {
  const sec = await createUser(db, 'sec@tax.test');
  const s = await newSociety(db, sec, 'sec@tax.test', 'Tax Heights');
  await setPlan(db, s, 'pro');
  const post = (date, lines) => db.query(`SELECT public.post_journal($1,$2,'test.tds',gen_random_uuid(),'TDS test',$3)`,
    [s, date, JSON.stringify(lines)]);
  const deduct = (date, amount) => post(date, [{ code: '5100', amount }, { code: '2200', amount: -amount }]);
  const deposit = (date, amount) => post(date, [{ code: '2200', amount }, { code: '1000', amount: -amount }]);
  const tds = async () => {
    const c = await checklist(sec, s);
    const [d, r] = [item(c, 'tds_deposit'), item(c, 'tds_returns')];
    return [d.state, d.amount, r.state, r.count];
  };

  assert.deepEqual(await tds(), ['not_needed', null, 'not_needed', 0]);
  // the society's only committee member, no auditor: they may approve their own lock (ruling Y1)
  assert.equal((await checklist(sec, s)).can.self_approve_lock, true);
  const required = async () => (await checklist(sec, s)).required_quarters;
  assert.deepEqual(await required(), []);
  // TDS deducted the year before and never deposited: Open, though nothing was deducted this year
  await deduct('2024-10-01', 500);
  assert.deepEqual(await tds(), ['open', 500, 'not_needed', 0]);
  await deposit('2025-06-01', 500);
  assert.deepEqual(await tds(), ['not_needed', null, 'not_needed', 0]);

  // March TDS is due by 30 April
  await deduct('2026-03-10', 300);
  assert.deepEqual(await tds(), ['open', 300, 'open', 1]);
  // only the quarters with a deduction need a return (Q4 here; the 2024 deduction is another year)
  assert.deepEqual(await required(), [4]);
  const lg = await val(sec, 'SELECT public.let_go_year_end_item($1,$2,$3,$4)', [s, FY, 'tds_deposit', 'Challan paid, bank entry missing']);
  assert.equal((await tds())[0], 'let_go');
  // more TDS than was let go: Open again
  await deduct('2026-03-20', 100);
  assert.deepEqual(await tds(), ['open', 400, 'open', 1]);
  assert.deepEqual(item(await checklist(sec, s), 'tds_deposit').let_go.id, lg);
  // deposited in May is too late to count
  await deposit('2026-05-02', 50);
  assert.deepEqual(await tds(), ['open', 400, 'open', 1]);
  await deposit('2026-04-20', 400);
  assert.deepEqual(await tds(), ['done', null, 'open', 1]);
  await val(sec, 'SELECT public.save_tds_return($1,$2,4,$3,$4)', [s, FY, '2026-05-15', 'Q4ACK123']);
  assert.deepEqual(await tds(), ['done', null, 'done', 0]);
});

test('053 runs again without harm', async () => {
  await applyMigration(db, '053_year_close.sql');
  assert.equal((await checklist(ids.secretary, ids.societyId)).tds_returns.length, 4);
});

// 050: the important findings of the December 2026 audit.
//   P1. Last year's audited figures: only the committee or whoever keeps the books, never for a locked year.
//   P2. Member Dues gives members' emails to the committee only.
//   P3. A CA whose grant ends loses their remarks and pending proposals; remarks are born open; only the author closes.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { inviteProfessional } from './opening-helpers.mjs';
import { submitPayment, utr12 } from './payment-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const affected = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).affectedRows;
const LINES = JSON.stringify([{ code: '4000', amount: -120000 }, { code: '5100', amount: 80000 }, { code: '1000', amount: 40000 }]);
const CA_PRESET = ['view_reports', 'view_ledger', 'view_expenses', 'view_bills', 'view_payments', 'manage_accounts'];

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@audit2.test', { fullName: 'Asha Secretary' });
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Audit Two','Road','Pune','Maharashtra','411001','sec@audit2.test','9876543210') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
    await tx.query(`INSERT INTO billing_rules (society_id,name,calculation_type,rate) VALUES ($1,'Maint','flat_per_unit',1000)`, [id]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
      SELECT $1,'owner@audit2.test','resident_owner',id,$2 FROM units WHERE society_id=$1`, [id, secretary]);
    return id;
  });
  const owner = await createUser(db, 'owner@audit2.test', { fullName: 'Ravi Owner' });
  await asUser(db, owner, (tx) => tx.query('SELECT public.claim_my_invites()'));
  await asUser(db, secretary, (tx) => tx.query(`SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [societyId]));
  const ca = await inviteProfessional(db, { societyId, inviter: secretary, email: 'ca@audit2.test', permissions: CA_PRESET });
  const consultant = await inviteProfessional(db, { societyId, inviter: secretary, email: 'fin@audit2.test', permissions: ['view_reports'] });
  ids = { societyId, secretary, owner, ca, consultant };
});

test('P1: a read-only consultant cannot enter last year\'s figures; the CA who keeps the books can, until the year is locked', async () => {
  await assert.rejects(q(ids.consultant, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`, [ids.societyId, LINES]),
    /Only the committee or whoever keeps the books/);
  await assert.rejects(q(ids.owner, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`, [ids.societyId, LINES]),
    /Only the committee or whoever keeps the books/);
  assert.equal((await val(ids.ca, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`, [ids.societyId, LINES])).lines, 3);

  // a second save keeps the figures it replaced in the audit log
  await q(ids.secretary, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`, [ids.societyId,
    JSON.stringify([{ code: '4000', amount: -100000 }, { code: '1000', amount: 100000 }])]);
  const log = (await db.query(`SELECT old_value FROM audit_logs WHERE society_id=$1 AND action='reports.prior_year_saved' ORDER BY old_value IS NOT NULL`,
    [ids.societyId])).rows;
  assert.equal(log.length, 2);
  assert.equal(log[0].old_value, null);
  assert.deepEqual(log[1].old_value.balances, { 1000: 40000, 4000: -120000, 5100: 80000 });

  // once the year is locked nobody changes it
  await db.query(`INSERT INTO financial_year_locks (society_id, fy_end, locked_by) VALUES ($1,'2026-03-31',$2)`, [ids.societyId, ids.secretary]);
  await assert.rejects(q(ids.secretary, `SELECT public.save_prior_year_balances($1,'2026-03-31',$2)`, [ids.societyId, LINES]),
    /The books up to 31 Mar 2026 are locked/);
  // (the later tests post into that year)
  await db.query('DELETE FROM financial_year_locks WHERE society_id = $1', [ids.societyId]);
});

test('P2: Member Dues shows the member\'s email to the committee only', async () => {
  const committee = await q(ids.secretary, 'SELECT owner_name, owner_email FROM public.member_dues($1)', [ids.societyId]);
  assert.deepEqual(committee.map((r) => r.owner_email), ['owner@audit2.test']);
  for (const user of [ids.ca, ids.consultant]) {
    const rows = await q(user, 'SELECT owner_name, owner_email FROM public.member_dues($1)', [ids.societyId]);
    assert.deepEqual(rows, [{ owner_name: 'Ravi Owner', owner_email: null }]);
  }
});

test('P3: a remark is born open; only its author closes it; the committee answers it', async () => {
  // a CA cannot insert a remark already "answered" by the committee
  const r = (await q(ids.ca, `INSERT INTO audit_remarks (society_id, author_id, module, remark, status, response, responded_by)
    VALUES ($1,$2,'expenses','Lift AMC has no agreement on file','responded','Agreed, will file it',$3)
    RETURNING id, status, response, responded_by`, [ids.societyId, ids.ca, ids.secretary]))[0];
  assert.deepEqual([r.status, r.response, r.responded_by], ['open', null, null]);

  await assert.rejects(q(ids.secretary, `UPDATE audit_remarks SET status='closed' WHERE id=$1`, [r.id]), /Only the professional who raised the remark can close/);
  await q(ids.secretary, `UPDATE audit_remarks SET response='Agreement attached in Documents' WHERE id=$1`, [r.id]);
  assert.equal(await affected(ids.ca, `UPDATE audit_remarks SET status='closed' WHERE id=$1`, [r.id]), 1);
  await assert.rejects(q(ids.secretary, `UPDATE audit_remarks SET status='open' WHERE id=$1`, [r.id]), /Only the professional who raised the remark can close or reopen/);
  ids.remark = r.id;
});

test('P3: a CA whose grant is revoked loses their remarks and pending proposals', async () => {
  const p = await val(ids.ca, `SELECT public.propose_adjustment($1,current_date,'Reclass AMC',$2)`, [ids.societyId,
    JSON.stringify([{ code: '5900', amount: 100 }, { code: '5000', amount: -100 }])]);
  await q(ids.secretary, `UPDATE society_professional_access SET status='revoked', revocation_reason='Audit done'
    WHERE society_id=$1 AND professional_user_id=$2`, [ids.societyId, ids.ca]);

  assert.deepEqual(await q(ids.ca, 'SELECT id FROM audit_remarks WHERE society_id=$1', [ids.societyId]), []);
  assert.equal(await affected(ids.ca, `UPDATE audit_remarks SET severity='info', remark='Nothing to see' WHERE id=$1`, [ids.remark]), 0);
  await assert.rejects(q(ids.ca, 'SELECT public.withdraw_adjustment($1)', [p.id]), /Proposal not found/);
  // the committee still sees the remark as written
  const kept = (await q(ids.secretary, 'SELECT severity, remark FROM audit_remarks WHERE id=$1', [ids.remark]))[0];
  assert.deepEqual(kept, { severity: 'minor', remark: 'Lift AMC has no agreement on file' });
});

test('P3: withdrawing a proposal is audit-logged', async () => {
  const p = await val(ids.secretary, `SELECT public.propose_adjustment($1,current_date,'Reclass garden',$2)`, [ids.societyId,
    JSON.stringify([{ code: '5900', amount: 50 }, { code: '5000', amount: -50 }])]);
  await q(ids.secretary, 'SELECT public.withdraw_adjustment($1)', [p.id]);
  const log = await db.query(`SELECT entity_id FROM audit_logs WHERE society_id=$1 AND action='adjustment.withdrawn'`, [ids.societyId]);
  assert.deepEqual(log.rows.map((x) => x.entity_id), [p.id]);
});

// ---------------------------------------------------------------------------- accounting
let billNo = 0;
const vendorBill = async (cols) => {
  ids.vendor ??= (await db.query(`INSERT INTO vendors (society_id,name,phone,pan) VALUES ($1,'Lift Co','9000000000','ABCPL1234K') RETURNING id`,
    [ids.societyId])).rows[0].id;
  billNo += 1;
  const all = { society_id: ids.societyId, vendor_id: ids.vendor, category: 'repairs', title: 'Lift work', invoice_number: `LW-${billNo}`,
    invoice_date: '2026-10-05', ...cols };
  const keys = Object.keys(all);
  const id = await val(ids.secretary, `INSERT INTO expenses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`,
    keys.map((k) => all[k]));
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [id]);
  return id;
};

test('A1: an opening payable cannot be moved to assets', async () => {
  await db.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [ids.societyId]);
  const bill = await vendorBill({ subtotal: 30000 });
  const mark = (on) => db.exec(`SET session_replication_role = replica; UPDATE expenses SET is_opening_balance = ${on} WHERE id = '${bill}'; SET session_replication_role = origin;`);
  await mark(true);
  await assert.rejects(q(ids.secretary, `SELECT public.propose_capitalisation($1,'1520','The lift door is a new part')`, [bill]),
    /An opening payable belongs to an earlier year/);
  await mark(false);
});

test('A2: an asset brought in at a year end is not depreciated again for that year', async () => {
  const lift = await val(ids.secretary, `SELECT public.add_existing_asset($1,'Lift','1520','2020-06-01',500000,300000,'2026-03-31')`, [ids.societyId]);
  const fy26 = await q(ids.secretary, `SELECT asset_id FROM public.preview_depreciation($1,'2026-03-31')`, [ids.societyId]);
  assert.ok(!fy26.some((r) => r.asset_id === lift), 'the WDV as at 31 Mar 2026 already has that year\'s depreciation in it');
  const fy27 = await q(ids.secretary, `SELECT asset_id, opening_wdv FROM public.preview_depreciation($1,'2027-03-31')`, [ids.societyId]);
  assert.equal(Number(fy27.find((r) => r.asset_id === lift).opening_wdv), 300000);
});

test('A3: an asset sold after a year end needs that year\'s depreciation posted first', async () => {
  const pump = await val(ids.secretary, `SELECT public.add_existing_asset($1,'Pump','1520','2019-06-01',100000,60000,'2025-04-01')`, [ids.societyId]);
  await assert.rejects(q(ids.secretary, `SELECT public.dispose_asset($1,'2026-05-10',20000,'cash','Sold as scrap')`, [pump]),
    /Post depreciation for the year ending 31 Mar 2026 first/);
  await q(ids.secretary, `SELECT public.post_depreciation($1,'2026-03-31')`, [ids.societyId]);
  const d = await val(ids.secretary, `SELECT public.dispose_asset($1,'2026-05-10',20000,'cash','Sold as scrap')`, [pump]);
  const dep = (await db.query('SELECT amount FROM depreciation_lines WHERE asset_id=$1', [pump])).rows;
  assert.equal(dep.length, 1);
  assert.equal(Number(d.book_value), 60000 - Number(dep[0].amount));
});

test('A4: last year\'s I&E lines alone do not blank the Balance Sheet comparatives', async () => {
  await db.query(`INSERT INTO prior_year_balances (society_id, fy_end, account_code, amount, entered_by)
    VALUES ($1,'2025-03-31','4000',-90000,$2), ($1,'2025-03-31','5100',60000,$2)`, [ids.societyId, ids.secretary]);
  const bs = await q(ids.secretary, `SELECT DISTINCT previous_source FROM public.balance_sheet_compare($1,'2025-06-30')`, [ids.societyId]);
  assert.ok(bs.every((r) => r.previous_source === 'books'));
  const ie = await q(ids.secretary, `SELECT code, previous, previous_source FROM public.income_expenditure_compare($1,'2025-04-01','2026-03-31')`, [ids.societyId]);
  const r = ie.find((x) => x.code === '4000');
  assert.deepEqual([Number(r.previous), r.previous_source], [90000, 'audited']);
});

test('A5: GST set off or paid to the government does not lower output GST or input claimed', async () => {
  await q(ids.secretary, `INSERT INTO billing_rules (society_id,name,calculation_type,rate,tax_rate_percent) VALUES ($1,'Club','flat_per_unit',1000,18)`, [ids.societyId]);
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-11-01','2026-11-30','2026-11-10')`, [ids.societyId]);
  await vendorBill({ subtotal: 10000, gst_amount: 1800, gst_claimable: true, invoice_date: '2026-11-05' });
  // (bills are dated the day they are made, so the range runs to December)
  // the monthly return: input set off against output
  await db.query(`SELECT public.post_journal($1,'2026-11-20','adjustment.approved',gen_random_uuid(),'GSTR-3B Nov',$2)`, [ids.societyId,
    JSON.stringify([{ code: '2100', amount: 180 }, { code: '1300', amount: -180 }])]);
  const g = await val(ids.secretary, `SELECT public.gst_summary($1,'2026-11-01','2026-12-31')`, [ids.societyId]);
  assert.deepEqual([Number(g.output_gst), Number(g.input_claimed), Number(g.net_payable)], [180, 1800, -1620]);
});

test('A6: the TDS register splits the taxable amount over part-payments and counts challans by their month', async () => {
  const bill = await vendorBill({ subtotal: 40000, tds_amount: 800, tds_section: '194C', tds_rate: 2, invoice_date: '2026-10-01' });
  await q(ids.secretary, `SELECT public.record_vendor_payment($1,19600,400,'neft','UTR1','2026-10-15')`, [bill]);
  await q(ids.secretary, `SELECT public.record_vendor_payment($1,19600,400,'neft','UTR2','2026-10-20')`, [bill]);
  const rows = await q(ids.secretary, `SELECT taxable, tds FROM public.tds_register($1,'2026-10-01','2026-10-31')`, [ids.societyId]);
  assert.deepEqual(rows.map((r) => [Number(r.taxable), Number(r.tds)]), [[20000, 400], [20000, 400]]);

  await db.query(`INSERT INTO tds_challans (society_id, challan_number, paid_on, period_month, amount) VALUES ($1,'CH-1','2026-11-07','2026-10-01',800)`,
    [ids.societyId]);
  assert.equal(Number(await val(ids.consultant, `SELECT public.tds_deposited($1,'2026-10-01','2026-10-31')`, [ids.societyId])), 800);
  assert.equal(Number(await val(ids.consultant, `SELECT public.tds_deposited($1,'2026-11-01','2026-11-30')`, [ids.societyId])), 0);
});

test('E1: an approved expense leaves only through Void; the table cannot set it back or delete it', async () => {
  const bill = await vendorBill({ subtotal: 5000 });
  for (const status of ['draft', 'pending_approval', 'voided']) {
    await assert.rejects(q(ids.secretary, 'UPDATE expenses SET status=$2 WHERE id=$1', [bill, status]), /use Void, which reverses its entries/, status);
  }
  assert.equal(await affected(ids.secretary, 'DELETE FROM expenses WHERE id=$1', [bill]), 0);
  assert.equal((await q(ids.secretary, `SELECT public.void_expense($1,'Entered twice')`, [bill]))[0].void_expense.status, 'voided');
});

test('E2: editing a pending expense clears the approvals given for the old figures', async () => {
  await db.query('UPDATE society_settings SET require_two_step_expense_approval = true WHERE society_id = $1', [ids.societyId]);
  await q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@audit2.test','treasurer',$2)`,
    [ids.societyId, ids.secretary]);
  const treasurer = await createUser(db, 'tre@audit2.test', { fullName: 'Tara Treasurer' });
  await asUser(db, treasurer, (tx) => tx.query('SELECT public.claim_my_invites()'));

  const bill = await val(treasurer, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, invoice_number, invoice_date)
    VALUES ($1,$2,'repairs','Pump repair',8000,'PR-1','2026-11-02') RETURNING id`, [ids.societyId, ids.vendor]);
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [bill]);
  assert.equal(Number(await val(ids.secretary, 'SELECT count(*) FROM expense_approvals WHERE expense_id=$1', [bill])), 1);
  await q(treasurer, 'UPDATE expenses SET subtotal=18000 WHERE id=$1', [bill]);
  assert.equal(Number(await val(ids.secretary, 'SELECT count(*) FROM expense_approvals WHERE expense_id=$1', [bill])), 0);
  assert.equal(await val(ids.secretary, 'SELECT status FROM expenses WHERE id=$1', [bill]), 'pending_approval');
});

test('S1: Payables are as at the chosen date: later bills left out, later payments added back', async () => {
  // A6's bill: 40,000 dated 1 Oct, settled 20,000 on 15 Oct and 20,000 on 20 Oct
  const row = async (asOf) => (await q(ids.secretary, `SELECT outstanding FROM public.payables_ageing($1,$2) WHERE title='Lift work' AND bill_date='2026-10-01'`,
    [ids.societyId, asOf]))[0];
  assert.equal(await row('2026-09-30'), undefined, 'not billed yet');
  assert.equal(Number((await row('2026-10-10')).outstanding), 40000);
  assert.equal(Number((await row('2026-10-17')).outstanding), 20000);
  assert.equal(await row('2026-10-25'), undefined, 'settled');
});

test('S2: Member Dues are as at the chosen date: later bills left out, later payments added back', async () => {
  const unit = (await db.query('SELECT id FROM units WHERE society_id=$1', [ids.societyId])).rows[0].id;
  // the October bill dated 1 Oct; the owner pays it on 15 Nov
  await db.exec(`SET session_replication_role = replica; UPDATE bills SET bill_date='2026-10-01'
    WHERE society_id='${ids.societyId}' AND due_date='2026-10-10'; SET session_replication_role = origin;`);
  const pay = await submitPayment(db, ids.owner, { unitId: unit, amount: 1000, date: '2026-11-15', details: { reference: utr12(150) } });
  await q(ids.secretary, 'SELECT public.verify_payment($1, true)', [pay]);
  const dues = (asOf) => q(ids.secretary, 'SELECT bills_count, outstanding FROM public.member_dues($1,$2)', [ids.societyId, asOf]);
  assert.deepEqual(await dues('2026-09-30'), []);
  assert.deepEqual((await dues('2026-11-10')).map((r) => [r.bills_count, Number(r.outstanding)]), [[1, 1000]]);
  assert.deepEqual(await dues('2026-11-20'), [], 'paid by then, and the December bills are not out yet');
});

test('S3: the Trial Balance shows this year\'s income and expense, with earlier years as one brought-forward line', async () => {
  // income booked last year (FY 2025-26)
  await db.query(`SELECT public.post_journal($1,'2026-02-10','adjustment.approved',gen_random_uuid(),'Hall hire FY 25-26',$2)`, [ids.societyId,
    JSON.stringify([{ code: '1100', amount: 500 }, { code: '4000', amount: -500 }])]);
  const tb = await q(ids.secretary, 'SELECT code, debit, credit FROM public.trial_balance($1)', [ids.societyId]);
  const bf = tb.find((r) => r.code === 'I&E');
  // last year: the hall hire and A3's depreciation
  const before = Number((await db.query(`SELECT sum(l.amount) AS s FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.society_id = $1 AND a.type IN ('income','expense') AND l.date < '2026-04-01'`, [ids.societyId])).rows[0].s);
  assert.ok(before !== 0);
  assert.equal(Number(bf.debit) - Number(bf.credit), before);
  const sum = (k) => tb.reduce((s, r) => s + Number(r[k]), 0);
  assert.equal(sum('debit'), sum('credit'), 'still balances');
  // the nominal heads agree with this year's I&E
  const ie = await q(ids.secretary, `SELECT code, current FROM public.income_expenditure_compare($1,'2026-04-01','2027-03-31')`, [ids.societyId]);
  for (const r of ie) {
    const t = tb.find((x) => x.code === r.code);
    assert.equal(Math.abs(Number(t.debit) - Number(t.credit)), Math.abs(Number(r.current)), r.code);
  }
});

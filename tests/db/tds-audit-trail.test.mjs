// 051: TDS is credited to 2200 when a vendor bill is approved (the payment moves only the money), and the audit trail
// for the committee and for a CA / auditor with the Audit trail permission (without members' contact details).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { inviteProfessional } from './opening-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const lines = async (event, id) => (await db.query(`SELECT a.code, l.amount::numeric AS amount FROM journal_entries j
  JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
  WHERE j.reference_event_type = $1 AND j.reference_event_id = $2 ORDER BY a.code`, [event, id])).rows.map((r) => [r.code, Number(r.amount)]);
const balance = async (code) => Number((await db.query(`SELECT coalesce(sum(l.amount),0) AS b FROM ledger_entries l
  JOIN accounts a ON a.id = l.account_id WHERE a.society_id = $1 AND a.code = $2`, [ids.societyId, code])).rows[0].b);
let billNo = 0;
const bill = async (subtotal, tds, invoiceDate) => {
  billNo += 1;
  const id = await val(ids.secretary, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, tds_amount, tds_section, tds_rate,
    invoice_number, invoice_date) VALUES ($1,$2,'security','Guards',$3,$4,'194C',2,$5,$6) RETURNING id`,
  [ids.societyId, ids.vendor, subtotal, tds, `EG-${billNo}`, invoiceDate]);
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [id]);
  return id;
};

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@tds51.test', { fullName: 'Asha Secretary' });
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('TDS Towers','Road','Pune','Maharashtra','411001','sec@tds51.test','9876543210') AS id`)).rows[0].id;
    await tx.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [id]);
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'cm@tds51.test','committee_member',$2)`, [id, secretary]);
    return id;
  });
  const cm = await createUser(db, 'cm@tds51.test', { fullName: 'Kiran Committee' });
  await asUser(db, cm, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const auditor = await inviteProfessional(db, { societyId, inviter: secretary, email: 'aud@tds51.test',
    permissions: ['view_reports', 'view_ledger', 'view_expenses', 'view_audit_logs'] });
  const ca = await inviteProfessional(db, { societyId, inviter: secretary, email: 'ca@tds51.test', permissions: ['view_reports'] });
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Eagle Guards','9000000001','AAEFE9921Q') RETURNING id`,
    [societyId])).rows[0].id;
  ids = { societyId, secretary, cm, auditor, ca, vendor };
});

test('T1: approving a bill credits the vendor with the net and TDS Payable with the TDS; the payment moves only the money', async () => {
  const b = await bill(40000, 800, '2026-10-05');
  assert.deepEqual(await lines('expense.approved', b), [['2000', -39200], ['2200', -800], ['5100', 40000]]);
  const vp = (await val(ids.secretary, `SELECT public.record_vendor_payment($1,39200,800,'neft','UTR1','2026-10-15')`, [b])).payment_id;
  assert.deepEqual((await lines('vendor_payment.recorded', vp)).filter(([, a]) => a !== 0), [['1000', -39200], ['2000', 39200]]);
  assert.equal(await balance('2000'), 0);
  assert.equal(await balance('2200'), -800);
  assert.equal(await val(ids.secretary, 'SELECT status FROM expenses WHERE id=$1', [b]), 'paid');
});

test('T2: a part-paid bill: Payables agree with ledger 2000 (the TDS is not owed to the vendor)', async () => {
  const b = await bill(20000, 400, '2026-10-20');
  await q(ids.secretary, `SELECT public.record_vendor_payment($1,9800,200,'neft','UTR2','2026-10-25')`, [b]);
  const row = (await q(ids.secretary, `SELECT outstanding FROM public.payables_ageing($1) WHERE expense_id=$2`, [ids.societyId, b]))[0];
  assert.equal(Number(row.outstanding), 9800);
  assert.equal(await balance('2000'), -9800);
  // before the payment the whole net was owed
  const early = (await q(ids.secretary, `SELECT outstanding FROM public.payables_ageing($1,'2026-10-21') WHERE expense_id=$2`, [ids.societyId, b]))[0];
  assert.equal(Number(early.outstanding), 19600);
  ids.partBill = b;
});

test('T3: the TDS register shows each bill once, in the month it was credited', async () => {
  const rows = await q(ids.auditor, `SELECT paid_on::text, taxable, tds FROM public.tds_register($1,'2026-10-01','2026-10-31')`, [ids.societyId]);
  assert.deepEqual(rows.map((r) => [r.paid_on, Number(r.taxable), Number(r.tds)]), [['2026-10-05', 40000, 800], ['2026-10-20', 20000, 400]]);
});

test('T4: voiding a part-paid bill takes its TDS and payment back out of the books', async () => {
  await q(ids.secretary, `SELECT public.void_expense($1,'Duplicate bill')`, [ids.partBill]);
  assert.equal(await balance('2000'), 0);
  assert.equal(await balance('2200'), -800);
  const rows = await q(ids.secretary, `SELECT tds FROM public.tds_register($1,'2026-10-01','2026-10-31')`, [ids.societyId]);
  assert.deepEqual(rows.map((r) => Number(r.tds)), [800]);
});

test('T5: a bill approved before 051 (no TDS on its approval journal) still moves its TDS to 2200 when paid', async () => {
  const b = await bill(10000, 200, '2026-10-08');
  // make its approval journal the old way: the vendor credited with the gross, no 2200 line
  await db.exec(`SET session_replication_role = replica;
    UPDATE ledger_entries l SET amount = -10000 FROM journal_entries j, accounts a
      WHERE l.journal_entry_id = j.id AND a.id = l.account_id AND j.reference_event_id = '${b}' AND a.code = '2000';
    DELETE FROM ledger_entries l USING journal_entries j, accounts a
      WHERE l.journal_entry_id = j.id AND a.id = l.account_id AND j.reference_event_id = '${b}' AND a.code = '2200';
    SET session_replication_role = origin;`);
  const before = await balance('2200');
  const vp = (await val(ids.secretary, `SELECT public.record_vendor_payment($1,9800,200,'neft','UTR5','2026-10-28')`, [b])).payment_id;
  assert.deepEqual(await lines('vendor_payment.recorded', vp), [['1000', -9800], ['2000', 10000], ['2200', -200]]);
  assert.equal(await balance('2200'), before - 200);
  // its register row is the payment's, as before
  const rows = await q(ids.secretary, `SELECT paid_on::text, tds FROM public.tds_register($1,'2026-10-28','2026-10-28')`, [ids.societyId]);
  assert.deepEqual(rows.map((r) => [r.paid_on, Number(r.tds)]), [['2026-10-28', 200]]);
});

test('A1: the committee and an auditor with the Audit trail permission read the log; contacts only for the committee', async () => {
  const unit = (await db.query('SELECT id FROM units WHERE society_id=$1', [ids.societyId])).rows[0].id;
  await q(ids.secretary, `SELECT public.transfer_flat_owner($1,'Buyer B','buyer@tds51.test','9811122233',current_date)`, [unit]);
  const range = [ids.societyId, '2026-01-01', '2027-12-31'];
  const pick = (rows) => rows.find((r) => r.action === 'unit.owner_changed');

  const committee = pick(await q(ids.secretary, 'SELECT * FROM public.audit_trail($1,$2,$3)', range));
  assert.equal(committee.new_value.email, 'buyer@tds51.test');
  assert.equal(committee.actor, 'Asha Secretary');
  const auditor = pick(await q(ids.auditor, 'SELECT * FROM public.audit_trail($1,$2,$3)', range));
  assert.equal(auditor.new_value.new_owner, 'Buyer B');
  assert.ok(!('email' in auditor.new_value), 'no email for the auditor');
  // the read-only committee member reads it too; a CA without the permission does not
  assert.ok(pick(await q(ids.cm, 'SELECT * FROM public.audit_trail($1,$2,$3)', range)));
  await assert.rejects(q(ids.ca, 'SELECT * FROM public.audit_trail($1,$2,$3)', range), /do not have access to this society's audit trail/);
  // the table itself is the committee's
  assert.deepEqual(await q(ids.auditor, 'SELECT id FROM audit_logs WHERE society_id=$1', [ids.societyId]), []);
  assert.ok((await q(ids.cm, 'SELECT id FROM audit_logs WHERE society_id=$1', [ids.societyId])).length > 0);
});

test('A2: the audit trail pages, searches and keeps to the dates', async () => {
  const all = await q(ids.secretary, `SELECT id FROM public.audit_trail($1,'2026-01-01','2027-12-31')`, [ids.societyId]);
  const page = await q(ids.secretary, `SELECT id FROM public.audit_trail($1,'2026-01-01','2027-12-31',NULL,1,2)`, [ids.societyId]);
  assert.deepEqual(page.map((r) => r.id), all.slice(1, 3).map((r) => r.id));
  const voids = await q(ids.secretary, `SELECT action FROM public.audit_trail($1,'2026-01-01','2027-12-31','voided')`, [ids.societyId]);
  assert.ok(voids.length >= 1 && voids.every((r) => r.action.includes('voided')));
  assert.deepEqual(await q(ids.secretary, `SELECT id FROM public.audit_trail($1,'2020-01-01','2020-12-31')`, [ids.societyId]), []);
  await assert.rejects(q(ids.secretary, `SELECT id FROM public.audit_trail($1,'2026-12-31','2026-01-01')`, [ids.societyId]), /Choose a date range/);
});

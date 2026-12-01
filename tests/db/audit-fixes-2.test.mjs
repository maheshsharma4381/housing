// 050: the important findings of the December 2026 audit.
//   P1. Last year's audited figures: only the committee or whoever keeps the books, never for a locked year.
//   P2. Member Dues gives members' emails to the committee only.
//   P3. A CA whose grant ends loses their remarks and pending proposals; remarks are born open; only the author closes.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { inviteProfessional } from './opening-helpers.mjs';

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

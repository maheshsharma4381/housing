// 049: fixes from the December 2026 audit.
//   C1. Voiding a bill the CA had capitalised takes the asset back out of the books.
//   C2. Nobody writes society_memberships directly: committee roles change only through change_committee_role,
//       a resident is removed through remove_member, and only the Secretary, Chairman or society admin can invite
//       someone into a committee role.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { inviteProfessional } from './opening-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const affected = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).affectedRows;
const membership = async (user, unit = null) => (await db.query(
  `SELECT id, role, is_active FROM society_memberships WHERE society_id=$1 AND user_id=$2 AND unit_id IS NOT DISTINCT FROM $3`,
  [ids.societyId, user, unit])).rows[0];
const CA_PRESET = ['view_reports', 'view_ledger', 'view_expenses', 'view_bills', 'view_payments', 'manage_accounts'];

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@audit.test', { fullName: 'Asha Secretary' });
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Audit Heights','Road','Pune','Maharashtra','411001','sec@audit.test','9876543210') AS id`)).rows[0].id;
    await tx.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [id]);
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
      SELECT $1,'owner@audit.test','resident_owner',id,$2 FROM units WHERE society_id=$1 AND unit_number='101'`, [id, secretary]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@audit.test','treasurer',$2)`, [id, secretary]);
    return id;
  });
  const owner = await createUser(db, 'owner@audit.test', { fullName: 'Ravi Owner' });
  const treasurer = await createUser(db, 'tre@audit.test', { fullName: 'Tara Treasurer' });
  for (const u of [owner, treasurer]) await asUser(db, u, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const ca = await inviteProfessional(db, { societyId, inviter: secretary, email: 'ca@audit.test', permissions: CA_PRESET });
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Lift Co','9000000000','ABCPL1234K') RETURNING id`,
    [societyId])).rows[0].id;
  const units = Object.fromEntries((await db.query('SELECT unit_number, id FROM units WHERE society_id=$1', [societyId])).rows.map((r) => [r.unit_number, r.id]));
  ids = { societyId, secretary, owner, treasurer, ca, vendor, units };
});

test('C1: voiding a bill the CA capitalised takes the asset back out of the books', async () => {
  const bill = await val(ids.treasurer, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, tds_amount, invoice_number, invoice_date)
    VALUES ($1,$2,'repairs','Lift door',50000,0,'LD-1','2026-10-15') RETURNING id`, [ids.societyId, ids.vendor]);
  await q(ids.secretary, 'SELECT public.decide_expense($1, true)', [bill]);
  const p = await val(ids.ca, `SELECT public.propose_capitalisation($1,'1520','The door is a new part of the lift')`, [bill]);
  await q(ids.secretary, 'SELECT public.decide_adjustment($1,true)', [p.id]);
  await q(ids.secretary, `SELECT public.void_expense($1,'Duplicate bill')`, [bill]);

  // every ledger the bill touched is back to nil: no asset with nothing behind it, no credit left on Repairs
  const left = (await db.query(`SELECT a.code, a.name, sum(l.amount) AS bal FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE a.society_id = $1 GROUP BY a.code, a.name HAVING sum(l.amount) <> 0`, [ids.societyId])).rows;
  assert.deepEqual(left, []);
  const asset = (await db.query('SELECT status FROM fixed_assets WHERE expense_id=$1', [bill])).rows[0];
  assert.equal(asset.status, 'voided');
});

test('C2: a committee admin cannot change memberships by writing the table directly', async () => {
  // the Treasurer cannot make themself Chairman, switch off the Secretary or attach themself to a flat
  assert.equal(await affected(ids.treasurer, `UPDATE society_memberships SET role='chairman' WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.treasurer]), 0);
  assert.equal(await affected(ids.treasurer, `UPDATE society_memberships SET is_active=false WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.secretary]), 0);
  await assert.rejects(q(ids.treasurer, `INSERT INTO society_memberships (society_id,user_id,role,unit_id) VALUES ($1,$2,'resident_owner',$3)`,
    [ids.societyId, ids.treasurer, ids.units['102']]), /row-level security/);
  // nor can the Secretary: roles change through change_committee_role only
  assert.equal(await affected(ids.secretary, `UPDATE society_memberships SET role='society_admin' WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.treasurer]), 0);
  assert.equal((await membership(ids.treasurer)).role, 'treasurer');
  assert.equal((await membership(ids.secretary)).is_active, true);
  assert.equal(await membership(ids.treasurer, ids.units['102']), undefined);
});

test('C2: only the Secretary, Chairman or society admin can invite someone into a committee role', async () => {
  for (const role of ['secretary', 'chairman', 'society_admin', 'treasurer', 'committee_member']) {
    await assert.rejects(q(ids.treasurer, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@audit.test',$2,$3)`,
      [ids.societyId, role, ids.treasurer]), /row-level security/, role);
  }
  // a resident invite is still fine for the Treasurer, but it cannot be turned into a committee one afterwards
  const inv = await val(ids.treasurer, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,'buyer@audit.test','resident_owner',$2,$3) RETURNING id`, [ids.societyId, ids.units['102'], ids.treasurer]);
  await assert.rejects(q(ids.treasurer, `UPDATE member_invites SET role='secretary', unit_id=NULL WHERE id=$1`, [inv]), /row-level security/);
  // the Treasurer can still revoke it
  assert.equal(await affected(ids.treasurer, `UPDATE member_invites SET status='revoked' WHERE id=$1`, [inv]), 1);
  // the Secretary invites a committee member as before
  await q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'cm@audit.test','committee_member',$2)`,
    [ids.societyId, ids.secretary]);
});

test('C2: remove_member takes a resident off; committee rows and non-committee callers are refused', async () => {
  const ownerRow = await membership(ids.owner, ids.units['101']);
  await assert.rejects(q(ids.owner, 'SELECT public.remove_member($1)', [ownerRow.id]), /Only the society committee can remove members/);
  const treRow = await membership(ids.treasurer);
  await assert.rejects(q(ids.secretary, 'SELECT public.remove_member($1)', [treRow.id]), /Take them off the committee first/);

  const r = await val(ids.treasurer, 'SELECT public.remove_member($1)', [ownerRow.id]);
  assert.deepEqual(r, { membership_id: ownerRow.id, is_active: false });
  assert.equal((await membership(ids.owner, ids.units['101'])).is_active, false);
  const log = await db.query(`SELECT entity_id FROM audit_logs WHERE society_id=$1 AND action='member.removed'`, [ids.societyId]);
  assert.deepEqual(log.rows.map((x) => x.entity_id), [ownerRow.id]);
  await assert.rejects(q(ids.secretary, 'SELECT public.remove_member($1)', [ownerRow.id]), /already removed/);
});

test('C3: a CA or consultant never sees flat owners\' email or mobile; the committee still does', async () => {
  const unit = ids.units['101'];
  // the owner who joined has an ownership period with their email
  const committee = await val(ids.secretary, 'SELECT public.flat_owner_periods($1)', [unit]);
  assert.equal(committee[0].owner_email, 'owner@audit.test');
  // the CA (view_reports) cannot read the table, and the function leaves the contacts out
  assert.deepEqual(await q(ids.ca, 'SELECT owner_email, owner_mobile FROM unit_ownerships WHERE society_id=$1', [ids.societyId]), []);
  const ca = await val(ids.ca, 'SELECT public.flat_owner_periods($1)', [unit]);
  assert.equal(ca.length, committee.length);
  assert.deepEqual([ca[0].owner_name, ca[0].owner_email, ca[0].owner_mobile], [committee[0].owner_name, null, null]);
});

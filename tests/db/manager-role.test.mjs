// 052: a Manager (society staff or an agency) does the society's work; the committee approves.
// A Manager needs the Basic or Pro plan and stops working when their access date passes.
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
     current_period_end = current_date + 300
   WHERE society_id = $1`, [societyId, code]);

const GUARD = /This society's Sahvaas plan has ended\. The committee can choose a plan in Plan & billing\./;
const lapse = (societyId) => db.query(`UPDATE subscriptions SET status = 'lapsed' WHERE society_id = $1`, [societyId]);

const inviteManager = (by, societyId, email, until = null) => q(by,
  `INSERT INTO member_invites (society_id,email,role,invited_by,access_until) VALUES ($1,$2,'manager',$3,$4)`,
  [societyId, email, by, until]);

const newSociety = async (secretary, email, name) => asUser(db, secretary, async (tx) => {
  const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
    [name, email])).rows[0].id;
  await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
  return id;
});

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@mgr.test');
  const societyId = await newSociety(secretary, 'sec@mgr.test', 'Manager Heights');
  await asUser(db, secretary, async (tx) => {
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
      SELECT $1,'res@mgr.test','resident_owner',id,$2 FROM units WHERE society_id=$1 AND unit_number='101'`, [societyId, secretary]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@mgr.test','treasurer',$2)`,
      [societyId, secretary]);
  });
  const resident = await createUser(db, 'res@mgr.test');
  const treasurer = await createUser(db, 'tre@mgr.test');
  for (const u of [resident, treasurer]) await asUser(db, u, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const u101 = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='101'`, [societyId])).rows[0].id;
  await lapse(societyId);
  ids = { societyId, secretary, resident, treasurer, u101 };
});

test('a Manager can only be invited on Basic or Pro, by the committee', async () => {
  await assert.rejects(inviteManager(ids.secretary, ids.societyId, 'mgr@mgr.test'), GUARD);

  await setPlan(ids.societyId, 'basic');
  await inviteManager(ids.secretary, ids.societyId, 'mgr@mgr.test', '2099-12-31');
  ids.manager = await createUser(db, 'mgr@mgr.test');
  assert.equal(await val(ids.manager, 'SELECT public.claim_my_invites()'), 1);
  const m = (await db.query(`SELECT role, access_until::text FROM society_memberships WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.manager])).rows[0];
  assert.deepEqual(m, { role: 'manager', access_until: '2099-12-31' });

  // the Manager cannot bring in another Manager, and a resident cannot either
  await assert.rejects(inviteManager(ids.manager, ids.societyId, 'mgr2@mgr.test'), /row-level security/);
  await assert.rejects(inviteManager(ids.resident, ids.societyId, 'mgr2@mgr.test'), /row-level security/);
  // the Treasurer is committee: may invite a Manager
  await inviteManager(ids.treasurer, ids.societyId, 'mgr3@mgr.test');
  assert.equal(await val(ids.manager, 'SELECT public.can_invite_role($1,$2)', [ids.societyId, 'manager']), false);
  assert.equal(await val(ids.treasurer, 'SELECT public.can_invite_role($1,$2)', [ids.societyId, 'manager']), true);
});

test('a Manager does the work: flats, vendor bills, payment verify, ledgers', async () => {
  assert.equal(await val(ids.manager, 'SELECT public.is_society_admin($1)', [ids.societyId]), true);
  assert.equal(await val(ids.manager, 'SELECT public.is_committee_viewer($1)', [ids.societyId]), true);
  assert.equal(await val(ids.manager, 'SELECT public.is_society_approver($1)', [ids.societyId]), false);
  // the committee keeps its rights while a Manager exists
  assert.equal(await val(ids.secretary, 'SELECT public.is_society_admin($1)', [ids.societyId]), true);
  assert.equal(await val(ids.secretary, 'SELECT public.is_society_approver($1)', [ids.societyId]), true);
  assert.equal(await val(ids.resident, 'SELECT public.is_society_admin($1)', [ids.societyId]), false);

  await q(ids.manager, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '102' }])]);
  assert.equal((await q(ids.manager, 'SELECT id FROM units WHERE society_id=$1', [ids.societyId])).length, 2);

  await q(ids.manager, `INSERT INTO expenses (society_id, category, title, subtotal) VALUES ($1,'security','Guards',10000)`,
    [ids.societyId]);

  const pay = (await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, transaction_reference_utr, status)
    VALUES ($1,$2,$3,'PAY-MGR00001',500,'412345678901','pending_verification') RETURNING id`,
  [ids.societyId, ids.u101, ids.resident])).rows[0].id;
  assert.equal((await val(ids.manager, 'SELECT public.verify_payment($1, true)', [pay])).status, 'verified');

  assert.equal(await val(ids.manager, 'SELECT public.can_manage_accounts($1)', [ids.societyId]), true);
});

test('a Manager whose access ended, or whose society left Basic/Pro, can do nothing', async () => {
  const cannot = async (denied) => {
    assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.societyId]), false);
    assert.equal(await val(ids.manager, 'SELECT public.is_society_admin($1)', [ids.societyId]), false);
    assert.equal(await val(ids.manager, 'SELECT public.is_committee_viewer($1)', [ids.societyId]), false);
    assert.equal(await val(ids.manager, 'SELECT public.can_manage_accounts($1)', [ids.societyId]), false);
    assert.equal((await q(ids.manager, 'SELECT id FROM units WHERE society_id=$1', [ids.societyId])).length, 0);
    await assert.rejects(q(ids.manager, `INSERT INTO expenses (society_id, category, title, subtotal) VALUES ($1,'security','Guards',1)`,
      [ids.societyId]), denied);
  };
  const setUntil = (until) => db.query(`UPDATE society_memberships SET access_until = ${until} WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.manager]);

  // access runs through its last day
  await setUntil('current_date');
  assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.societyId]), true);
  await setUntil('current_date - 1');
  await cannot(/row-level security/);

  await setUntil('NULL');
  assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.societyId]), true);
  await lapse(ids.societyId);
  await cannot(GUARD);
  // the committee keeps its role; the plan guard stops writes
  assert.equal(await val(ids.secretary, 'SELECT public.is_society_admin($1)', [ids.societyId]), true);
  await assert.rejects(q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '199' }])]), GUARD);

  await setPlan(ids.societyId, 'pro');
  assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.societyId]), true);
});

test('a Manager cannot invite themselves to a flat; the committee still adds its own flat', async () => {
  const self = /Ask the committee to add you to a flat/;
  await q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '103' }])]);
  const unit = async (n) => (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number=$2`, [ids.societyId, n])).rows[0].id;
  const u102 = await unit('102');
  const u103 = await unit('103');
  const invite = (by, email, unitId) => q(by,
    `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by) VALUES ($1,$2,'resident_owner',$3,$4) RETURNING id`,
    [ids.societyId, email, unitId, by]);

  await assert.rejects(invite(ids.manager, 'MGR@mgr.test', u102), self);
  // a pending resident invite cannot be pointed at the Manager either
  const [{ id: other }] = await invite(ids.manager, 'owner102@mgr.test', u102);
  await assert.rejects(q(ids.manager, `UPDATE member_invites SET email='mgr@mgr.test' WHERE id=$1`, [other]), self);
  assert.equal((await db.query('SELECT email FROM member_invites WHERE id=$1', [other])).rows[0].email, 'owner102@mgr.test');

  // an older row the Manager sent themselves is not accepted
  const old = (await db.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,'mgr@mgr.test','resident_owner',$2,$3) RETURNING id`, [ids.societyId, u103, ids.manager])).rows[0].id;
  await assert.rejects(q(ids.manager, 'SELECT public.claim_my_invites()'), self);
  assert.equal((await db.query(`SELECT count(*)::int n FROM society_memberships WHERE society_id=$1 AND user_id=$2`,
    [ids.societyId, ids.manager])).rows[0].n, 1);
  await db.query(`UPDATE member_invites SET status='revoked' WHERE id=$1`, [old]);

  // "Add own flat": the Secretary invites their own login to their flat and accepts it
  await invite(ids.secretary, 'sec@mgr.test', u103);
  assert.equal(await val(ids.secretary, 'SELECT public.claim_my_invites()'), 1);
  const rows = (await db.query(`SELECT role FROM society_memberships WHERE society_id=$1 AND user_id=$2 AND unit_id=$3`,
    [ids.societyId, ids.secretary, u103])).rows;
  assert.deepEqual(rows, [{ role: 'resident_owner' }]);
});

test('society_has_worker is false until a Manager or a ticked member exists', async () => {
  const sec = await createUser(db, 'sec@worker.test');
  const sid = await newSociety(sec, 'sec@worker.test', 'Worker Heights');
  await setPlan(sid, 'basic');
  const worker = () => val(sec, 'SELECT public.society_has_worker($1)', [sid]);

  assert.equal(await worker(), false);
  await assert.rejects(val(ids.resident, 'SELECT public.society_has_worker($1)', [sid]), /committee/);

  // the Secretary ticks "Does the society's work" for themself
  await q(sec, 'SELECT public.set_accountant($1,$2,true)', [sid, sec]);
  assert.equal(await worker(), true);
  await q(sec, 'SELECT public.set_accountant($1,$2,false)', [sid, sec]);
  assert.equal(await worker(), false);

  await inviteManager(sec, sid, 'agency@worker.test');
  const agency = await createUser(db, 'agency@worker.test');
  await q(agency, 'SELECT public.claim_my_invites()');
  assert.equal(await worker(), true);
  // the Manager asks too (they are a committee viewer)
  assert.equal(await val(agency, 'SELECT public.society_has_worker($1)', [sid]), true);

  await db.query(`UPDATE society_memberships SET access_until = current_date - 1 WHERE society_id=$1 AND user_id=$2`, [sid, agency]);
  assert.equal(await worker(), false);
  await db.query(`UPDATE society_memberships SET access_until = NULL WHERE society_id=$1 AND user_id=$2`, [sid, agency]);
  await lapse(sid);
  assert.equal(await worker(), false);
});

// Flats → Edit / Delete: the committee edits a flat and deletes one nothing hangs on; a billed flat
// cannot be deleted; a member cannot change or delete a flat (row rules from 011, no new SQL).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';

let db;
const ids = {};
const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const unit = async (n) => (await db.query('SELECT * FROM units WHERE society_id = $1 AND unit_number = $2', [ids.societyId, n])).rows[0];

before(async () => {
  db = await createDb();
  ids.secretary = await createUser(db, 'sec@flatedit.test');
  ids.societyId = await asUser(db, ids.secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Edit Towers','Road','Pune','Maharashtra','411001','sec@flatedit.test','9876500002') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify(['101', '102', '103'].map((n) => ({ unit_number: n })))]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate) VALUES ($1,'Maintenance','flat_per_unit',2000)`, [id]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'tre@flatedit.test','treasurer',$2)`, [id, ids.secretary]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
                    SELECT $1,'o103@flatedit.test','resident_owner',id,$2 FROM units WHERE society_id=$1 AND unit_number='103'`, [id, ids.secretary]);
    return id;
  });
  ids.treasurer = await createUser(db, 'tre@flatedit.test');
  ids.owner = await createUser(db, 'o103@flatedit.test');
  for (const u of [ids.treasurer, ids.owner]) await q(u, 'SELECT public.claim_my_invites()');
});

test('the treasurer edits a flat: number, type, area and who lives there; the pay code stays', async () => {
  const before = await unit('101');
  const rows = await q(ids.treasurer, `UPDATE units SET unit_number = 'A-101', unit_type = '3BHK', carpet_area_sqft = 650,
    occupancy_status = 'vacant' WHERE id = $1 RETURNING id`, [before.id]);
  assert.equal(rows.length, 1);
  const after = await unit('A-101');
  assert.deepEqual([after.unit_type, Number(after.carpet_area_sqft), after.occupancy_status, after.pay_code],
    ['3BHK', 650, 'vacant', before.pay_code]);
});

test('a member cannot change or delete a flat', async () => {
  const u = await unit('103');
  assert.equal((await q(ids.owner, `UPDATE units SET carpet_area_sqft = 1 WHERE id = $1 RETURNING id`, [u.id])).length, 0);
  assert.equal((await q(ids.owner, `DELETE FROM units WHERE id = $1 RETURNING id`, [u.id])).length, 0);
});

test('an empty flat is deleted; once bills exist a flat cannot be deleted', async () => {
  const empty = await unit('102');
  assert.equal((await q(ids.secretary, 'DELETE FROM units WHERE id = $1 RETURNING id', [empty.id])).length, 1);
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [ids.societyId]);
  const billed = await unit('A-101');
  assert.equal((await q(ids.secretary, 'DELETE FROM units WHERE id = $1 RETURNING id', [billed.id])).length, 0);
  assert.ok(await unit('A-101'), 'the billed flat is still there');
});

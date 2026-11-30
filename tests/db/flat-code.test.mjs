// 048: every flat has a permanent pay code (SV + 4 safe characters), unique in the society, kept on transfer, shown on the bill.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser, applyMigration } from './harness.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const codes = async () => (await db.query('SELECT unit_number, pay_code FROM units WHERE society_id=$1 ORDER BY unit_number', [ids.societyId])).rows;
const FORMAT = /^SV[2-9A-HJ-NP-Z]{4}$/;

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@flatcode.test');
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Flat Code CHS','Road','Pune','Maharashtra','411001','sec@flatcode.test','9876500001') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }, { unit_number: '103' }])]);
    await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate) VALUES ($1,'Maintenance','flat_per_unit',1000)`, [id]);
    return id;
  });
  ids = { societyId, secretary };
});

test('every flat gets a pay code: SV plus 4 safe characters, unique in the society', async () => {
  const rows = await codes();
  assert.equal(rows.length, 3);
  for (const r of rows) assert.match(r.pay_code, FORMAT);
  assert.equal(new Set(rows.map((r) => r.pay_code)).size, 3);
});

test('a flat added later gets its own code', async () => {
  const before = await codes();
  await q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '104' }])]);
  const after = await codes();
  assert.equal(after.length, 4);
  assert.match(after[3].pay_code, FORMAT);
  assert.equal(new Set(after.map((r) => r.pay_code)).size, 4);
  assert.deepEqual(after.slice(0, 3), before);
});

test('importing an existing flat again keeps its code', async () => {
  const before = await codes();
  await q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '101', carpet_area_sqft: 650 }])]);
  assert.deepEqual(await codes(), before);
});

test('a pay code never changes', async () => {
  await assert.rejects(db.query(`UPDATE units SET pay_code='SVAAAA' WHERE society_id=$1 AND unit_number='101'`, [ids.societyId]), /never changes/);
});

test('a flat transfer keeps the code', async () => {
  const before = await codes();
  const owner = await createUser(db, 'owner@flatcode.test', { fullName: 'Old Owner' });
  await db.query('INSERT INTO society_memberships (society_id, user_id, role, unit_id) SELECT $1,$2,$3,id FROM units WHERE society_id=$1 AND unit_number=$4',
    [ids.societyId, owner, 'resident_owner', '102']);
  await db.query(`INSERT INTO unit_ownerships (society_id, unit_id, owner_user_id, owner_name, from_date) SELECT $1,id,$2,'Old Owner', current_date - 400 FROM units WHERE society_id=$1 AND unit_number='102'`, [ids.societyId, owner]);
  const unit = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='102'`, [ids.societyId])).rows[0].id;
  await q(ids.secretary, `SELECT public.transfer_flat_owner($1,'New Owner',NULL,'9877700099',current_date)`, [unit]);
  assert.equal((await db.query('SELECT count(*)::int n FROM unit_ownerships WHERE unit_id=$1', [unit])).rows[0].n >= 2, true);
  assert.deepEqual(await codes(), before);
});

test('re-running 048 keeps existing codes', async () => {
  const before = await codes();
  await applyMigration(db, '048_statement_flat_code.sql');
  assert.deepEqual(await codes(), before);
});

test('048 fills the code for flats that existed before it', async () => {
  const old = await createDb({ upTo: '047' });
  const sec = await createUser(old, 'sec@old.test');
  const sid = await asUser(old, sec, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Old CHS','Road','Pune','Maharashtra','411001','sec@old.test','9876500002') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '1' }, { unit_number: '2' }])]);
    return id;
  });
  await applyMigration(old, '048_statement_flat_code.sql');
  const rows = (await old.query('SELECT pay_code FROM units WHERE society_id=$1', [sid])).rows;
  assert.equal(rows.length, 2);
  for (const r of rows) assert.match(r.pay_code, FORMAT);
  assert.notEqual(rows[0].pay_code, rows[1].pay_code);
});

test('the bill document carries the flat pay code', async () => {
  await q(ids.secretary, `SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [ids.societyId]);
  const bills = (await db.query(`SELECT b.id, u.pay_code FROM bills b JOIN units u ON u.id=b.unit_id WHERE b.society_id=$1`, [ids.societyId])).rows;
  assert.ok(bills.length > 0);
  for (const b of bills) {
    const doc = await val(ids.secretary, 'SELECT public.bill_document($1)', [b.id]);
    assert.equal(doc.flat.pay_code, b.pay_code);
  }
});

test('new_pay_code is not callable by a signed-in user, yet the secretary can still add flats', async () => {
  await assert.rejects(q(ids.secretary, 'SELECT public.new_pay_code($1)', [ids.societyId]), /permission denied/);
  await q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.societyId, JSON.stringify([{ unit_number: '105' }])]);
  const r = (await db.query(`SELECT pay_code FROM units WHERE society_id=$1 AND unit_number='105'`, [ids.societyId])).rows[0];
  assert.match(r.pay_code, FORMAT);
});

test('a pay code out of the format is refused (M7)', async () => {
  for (const bad of ['', 'SV0O1I', 'sv7k3q', 'XX7K3Q']) {
    await assert.rejects(
      db.query(`INSERT INTO units (society_id, building_id, wing_id, unit_number, pay_code)
        SELECT society_id, building_id, wing_id, $2, $3 FROM units WHERE society_id = $1 LIMIT 1`, [ids.societyId, `BAD-${bad || 'empty'}`, bad]),
      /units_pay_code_format/, `insert ${JSON.stringify(bad)}`);
  }
  await assert.rejects(db.query(`UPDATE units SET pay_code = '' WHERE society_id = $1 AND unit_number = '101'`, [ids.societyId]));
  // 048 run again keeps the rule
  await applyMigration(db, '048_statement_flat_code.sql');
  await assert.rejects(db.query(`INSERT INTO units (society_id, building_id, wing_id, unit_number, pay_code)
    SELECT society_id, building_id, wing_id, 'BAD-2', '' FROM units WHERE society_id = $1 LIMIT 1`, [ids.societyId]),
    /units_pay_code_format/);
});

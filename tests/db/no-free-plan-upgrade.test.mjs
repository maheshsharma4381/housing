// 054 on a database that still has Free societies: they get a fresh trial from the migration date.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser, applyMigration } from './harness.mjs';

let db;
let ids;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (d, n) => iso(new Date(new Date(d).getTime() + n * 86400000));
const today = iso(Date.now());
const sub = async (sid) => (await db.query(
  `SELECT p.tier_code, s.status, s.current_period_start::text ps, s.current_period_end::text pe, s.trial_ends_on::text te,
          np.tier_code next FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
   LEFT JOIN subscription_plans np ON np.id = s.next_plan_id WHERE s.society_id = $1`, [sid])).rows[0];
const societyStatus = async (sid) => (await db.query('SELECT subscription_status FROM societies WHERE id = $1', [sid])).rows[0].subscription_status;

async function society(email, name) {
  const admin = await createUser(db, email);
  return asUser(db, admin, async (tx) =>
    (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`, [name, email])).rows[0].id);
}

before(async () => {
  db = await createDb({ upTo: '053' });
  const F = await society('f@upgrade.test', 'Free CHS');
  const S = await society('s@upgrade.test', 'Scheduled CHS');
  const T = await society('t@upgrade.test', 'Trial CHS');
  // F: the trial ended long ago and the society fell to Free (015's lifecycle)
  await db.query(`UPDATE subscriptions SET plan_id = plan_id_of('free'), status = 'active', trial_ends_on = current_date - 50,
                    current_period_start = current_date - 49, current_period_end = NULL WHERE society_id = $1`, [F]);
  await db.query(`UPDATE societies SET subscription_status = 'active' WHERE id = $1`, [F]);
  // S: on Pro, with a switch to Free scheduled for the end of the period
  await db.query(`UPDATE subscriptions SET plan_id = plan_id_of('pro'), status = 'active', trial_ends_on = current_date - 50,
                    current_period_start = current_date - 49, current_period_end = current_date + 100,
                    next_plan_id = plan_id_of('free') WHERE society_id = $1`, [S]);
  await db.query(`UPDATE societies SET subscription_status = 'active' WHERE id = $1`, [S]);
  ids = { F, S, T, before: { S: await sub(S), T: await sub(T) } };
  assert.deepEqual([(await sub(F)).tier_code, (await sub(F)).pe], ['free', null]);
  await applyMigration(db, '054_no_free_plan.sql');
});

test('existing Free societies get a fresh trial from the migration date', async () => {
  const f = await sub(ids.F);
  assert.deepEqual([f.tier_code, f.status, f.ps, f.te, f.pe, f.next], ['pro', 'trial', today, addDays(today, 29), addDays(today, 29), null]);
  assert.equal(await societyStatus(ids.F), 'trial');

  const s = await sub(ids.S);
  assert.deepEqual(s, { ...ids.before.S, next: null }, 'the scheduled switch to Free is dropped; nothing else changes');
  assert.deepEqual(await sub(ids.T), ids.before.T, 'a society in its trial is left alone');
  assert.equal(await societyStatus(ids.T), 'trial');

  assert.equal((await db.query(`SELECT count(*)::int n FROM subscriptions WHERE plan_id = plan_id_of('free') OR next_plan_id = plan_id_of('free')`)).rows[0].n, 0);
  assert.equal((await db.query(`SELECT is_active FROM subscription_plans WHERE tier_code = 'free'`)).rows[0].is_active, false);
});

test('054 runs again without changing anything', async () => {
  const before = { F: await sub(ids.F), S: await sub(ids.S), T: await sub(ids.T) };
  await applyMigration(db, '054_no_free_plan.sql');
  assert.deepEqual({ F: await sub(ids.F), S: await sub(ids.S), T: await sub(ids.T) }, before);
});

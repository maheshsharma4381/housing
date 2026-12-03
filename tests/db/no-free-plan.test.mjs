// 054: no Free plan. A new society gets the trial; when the trial (or a paid period and its grace) ends without a
// payment, the society is view-only ("lapsed") until the committee chooses a plan and it is paid.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';

let db;
let owner;
const SECRET = 'test-gateway-secret-0123456789abcdef';
const GUARD = /This society's Sahvaas plan has ended\. The committee can choose a plan in Plan & billing\./;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
// The gateway webhook: an anonymous web request (anon role and anon JWT claims), no signed-in user
const asAnon = (fn) => db.transaction(async (tx) => {
  await tx.query(`SELECT set_config('request.jwt.claims', '{"role":"anon"}', true)`);
  await tx.exec('SET LOCAL ROLE anon');
  return fn(tx);
});
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (d, n) => iso(new Date(new Date(d).getTime() + n * 86400000));
const today = iso(Date.now());
const lapse = (sid) => db.query("UPDATE subscriptions SET status='lapsed' WHERE society_id=$1", [sid]);
const runOn = (d) => val(owner, 'SELECT public.run_subscription_lifecycle($1)', [d]);
const sub = async (sid) => (await db.query(
  `SELECT p.tier_code, s.status, s.current_period_start::text ps, s.current_period_end::text pe, s.trial_ends_on::text te,
          np.tier_code next FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
   LEFT JOIN subscription_plans np ON np.id = s.next_plan_id WHERE s.society_id = $1`, [sid])).rows[0];
const societyStatus = async (sid) => (await db.query('SELECT subscription_status FROM societies WHERE id = $1', [sid])).rows[0].subscription_status;
const addFlat = (user, sid, unit) => q(user, 'SELECT public.bulk_upsert_units($1,$2)', [sid, JSON.stringify([{ unit_number: unit }])]);

async function society(email, name, flats = 3) {
  const admin = await createUser(db, email);
  const id = await asUser(db, admin, async (tx) => {
    const sid = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`, [name, email])).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [sid, JSON.stringify(Array.from({ length: flats }, (_, i) => ({ unit_number: String(101 + i) })))]);
    return sid;
  });
  return { admin, id };
}

// Basic, chosen in the trial and paid by NEFT: the paid period starts the day after the trial
async function paidBasic(S) {
  const r = await val(S.admin, `SELECT public.choose_plan($1,'basic','annual')`, [S.id]);
  await q(owner, `SELECT public.platform_mark_invoice_paid($1,'NEFT-' || $2)`, [r.invoice_id, S.id.slice(0, 8)]);
  return sub(S.id);
}

before(async () => {
  db = await createDb();
  owner = await createUser(db, 'owner@nofree.test');
  await db.query('INSERT INTO platform_admins (user_id) VALUES ($1)', [owner]);
  await q(owner, 'SELECT public.platform_set_gateway_secret($1)', [SECRET]);
});

test('Free cannot be chosen, quoted or given; the row stays, inactive', async () => {
  const S = await society('f@nofree.test', 'Free Try CHS');
  await assert.rejects(q(S.admin, `SELECT public.choose_plan($1,'free','annual')`, [S.id]), /Unknown plan free/);
  await assert.rejects(q(S.admin, `SELECT public.subscription_quote($1,'free','annual')`, [S.id]), /Unknown plan free/);
  await assert.rejects(q(owner, `SELECT public.platform_assign_plan($1,'free')`, [S.id]), /Unknown plan free/);
  const free = (await db.query(`SELECT is_active FROM subscription_plans WHERE tier_code = 'free'`)).rows;
  assert.deepEqual(free, [{ is_active: false }], 'the row is kept for history');
  // a plan without a price is never a plan to choose, even if someone switches it back on
  try {
    await db.query(`UPDATE subscription_plans SET is_active = true WHERE tier_code = 'free'`);
    await assert.rejects(q(S.admin, `SELECT public.choose_plan($1,'free','annual')`, [S.id]), /Choose Basic or Pro/);
  } finally {
    await db.query(`UPDATE subscription_plans SET is_active = false WHERE tier_code = 'free'`);
  }
  assert.deepEqual([(await sub(S.id)).tier_code, (await sub(S.id)).status], ['pro', 'trial']);
});

// Runs before the other paid societies exist, so the lifecycle counts are this society's alone
test('renewal unpaid: grace, then view-only after downgrade_days; paying the renewal opens it again', async () => {
  const S = await society('renew@nofree.test', 'Renewal CHS');
  const { pe: end } = await paidBasic(S);
  const renewDay = addDays(end, -10);
  assert.equal((await runOn(renewDay)).renewal_invoices, 1);
  const ren = (await db.query(`SELECT id FROM platform_invoices WHERE society_id = $1 AND kind = 'renewal' AND status = 'issued'`, [S.id])).rows;
  assert.equal(ren.length, 1);

  await runOn(addDays(end, 1));
  assert.deepEqual([(await sub(S.id)).tier_code, (await sub(S.id)).status], ['basic', 'past_due'], 'grace: still Basic');
  await addFlat(S.admin, S.id, '201');
  const plan = await val(S.admin, 'SELECT public.society_plan($1)', [S.id]);
  assert.equal(plan.open_invoice.view_only_on, addDays(renewDay, 31));
  assert.equal(plan.open_invoice.moves_to_free_on, undefined);

  const run = await runOn(addDays(renewDay, 31));
  assert.equal(run.lapsed, 1);
  const s = await sub(S.id);
  assert.deepEqual([s.tier_code, s.status, s.pe], ['basic', 'lapsed', end], 'the plan and the period are kept');
  assert.equal(await societyStatus(S.id), 'lapsed');
  const audit = (await db.query(`SELECT count(*)::int n FROM audit_logs WHERE society_id = $1 AND action = 'billing.lapsed'`, [S.id])).rows[0].n;
  assert.equal(audit, 1);
  await assert.rejects(addFlat(S.admin, S.id, '202'), GUARD);
  assert.equal((await runOn(addDays(renewDay, 32))).lapsed, 0, 'lapsed once');

  assert.equal((await val(owner, `SELECT public.platform_mark_invoice_paid($1,'LATE-NEFT')`, [ren[0].id])).status, 'paid');
  const back = await sub(S.id);
  assert.deepEqual([back.tier_code, back.status, back.ps], ['basic', 'active', addDays(end, 1)]);
  assert.equal(await societyStatus(S.id), 'active');
  await addFlat(S.admin, S.id, '202');
});

test('trial over without paying: view-only; choosing and paying through the gateway opens everything at once', async () => {
  const S = await society('trial@nofree.test', 'Trial Over CHS');
  await db.query(`UPDATE subscriptions SET trial_ends_on = current_date - 1, current_period_end = current_date - 1 WHERE society_id = $1`, [S.id]);
  const run = await runOn(today);
  assert.deepEqual(Object.keys(run).sort(), ['in_grace', 'lapsed', 'renewal_invoices', 'trials_ended']);
  assert.equal(run.trials_ended, 1);
  assert.deepEqual([(await sub(S.id)).tier_code, (await sub(S.id)).status], ['pro', 'lapsed'], 'the plan is kept');
  assert.equal(await societyStatus(S.id), 'lapsed');
  assert.equal((await db.query(`SELECT count(*)::int n FROM audit_logs WHERE society_id = $1 AND action = 'billing.trial_ended'`, [S.id])).rows[0].n, 1);

  const plan = await val(S.admin, 'SELECT public.society_plan($1)', [S.id]);
  assert.deepEqual([plan.plan_code, plan.plan_name, plan.status, plan.in_trial, plan.show_ads],
    ['lapsed', 'Plan ended', 'lapsed', false, false]);
  assert.ok(plan.features.includes('tds_register'), 'reading follows the last plan');
  assert.ok(!plan.features.includes('manager'));
  await assert.rejects(addFlat(S.admin, S.id, '201'), GUARD);

  const r = await val(S.admin, `SELECT public.choose_plan($1,'basic','annual')`, [S.id]);
  assert.deepEqual([r.kind, r.period_start], ['new', today], 'no trial left: the plan starts today');

  // Review Focus 3: the webhook has no user session and nothing on the way is refused
  const { paid, flag } = await asAnon(async (tx) => {
    const res = (await tx.query('SELECT public.gateway_record_payment($1,$2,$3,$4,$5) AS r',
      [SECRET, r.invoice_id, 'order_T1', 'pay_T1', Math.round(Number(r.total) * 100)])).rows[0].r;
    const f = (await tx.query(`SELECT coalesce(current_setting('sahvaas.plan_guard', true), '') AS f`)).rows[0].f;
    return { paid: res, flag: f };
  });
  assert.equal(paid.status, 'paid');
  assert.notEqual(flag, 'off', 'the payment does not leave the guard off for the rest of the request');
  const s = await sub(S.id);
  assert.deepEqual([s.tier_code, s.status, s.ps], ['basic', 'active', today]);
  assert.equal(await societyStatus(S.id), 'active');
  await addFlat(S.admin, S.id, '201');
  const bills = (await db.query(`SELECT status FROM expenses WHERE society_id = $1 AND category = 'software'`, [S.id])).rows;
  assert.deepEqual(bills, [{ status: 'pending_approval' }], 'the Sahvaas draft bill is booked');
  const after = await val(S.admin, 'SELECT public.society_plan($1)', [S.id]);
  assert.deepEqual([after.plan_code, after.status], ['basic', 'active']);
});

test('a lapsed society can choose the plan it had before', async () => {
  const S = await society('again@nofree.test', 'Again CHS');
  const { pe: end } = await paidBasic(S);
  const renewDay = addDays(end, -10);
  await runOn(renewDay);
  await runOn(addDays(renewDay, 31));
  assert.deepEqual([(await sub(S.id)).tier_code, (await sub(S.id)).status], ['basic', 'lapsed']);
  const ren = (await db.query(`SELECT id FROM platform_invoices WHERE society_id = $1 AND kind = 'renewal'`, [S.id])).rows[0].id;

  // Review Focus 4: not "already on Basic" — a new invoice from today
  const r = await val(S.admin, `SELECT public.choose_plan($1,'basic','annual')`, [S.id]);
  assert.deepEqual([r.kind, r.period_start], ['new', today]);
  assert.equal((await db.query('SELECT status FROM platform_invoices WHERE id = $1', [ren])).rows[0].status, 'void',
    'the unpaid renewal is replaced by the new invoice');
  assert.equal((await db.query(`SELECT count(*)::int n FROM platform_invoices WHERE society_id = $1 AND status = 'issued'`, [S.id])).rows[0].n, 1);
  await q(owner, `SELECT public.platform_mark_invoice_paid($1,'NEFT-AGAIN')`, [r.invoice_id]);
  const s = await sub(S.id);
  assert.deepEqual([s.tier_code, s.status, s.ps], ['basic', 'active', today]);
  await addFlat(S.admin, S.id, '201');
});

test('trial_days 0: a new society starts view-only and its creator is still set up', async () => {
  try {
    await db.query(`UPDATE platform_settings SET value = value || '{"trial_days":0}' WHERE key = 'billing'`);
    const admin = await createUser(db, 'zero@nofree.test');
    const { sid, flag } = await asUser(db, admin, async (tx) => {
      const id = (await tx.query(`SELECT public.create_society('Zero Trial CHS','Road','Pune','Maharashtra','411001','zero@nofree.test','9876543210') AS id`)).rows[0].id;
      const f = (await tx.query(`SELECT coalesce(current_setting('sahvaas.plan_guard', true), '') AS f`)).rows[0].f;
      return { sid: id, flag: f };
    });
    assert.notEqual(flag, 'off', 'creating the society does not leave the guard off for the rest of the request');
    const m = (await db.query('SELECT role, is_active FROM society_memberships WHERE society_id = $1 AND user_id = $2', [sid, admin])).rows;
    assert.deepEqual(m, [{ role: 'secretary', is_active: true }]);
    assert.equal((await db.query('SELECT count(*)::int n FROM society_settings WHERE society_id = $1', [sid])).rows[0].n, 1);
    assert.ok((await db.query('SELECT count(*)::int n FROM accounts WHERE society_id = $1', [sid])).rows[0].n >= 30,
      'the default chart of accounts, including the accounts topped up at commit');
    const s = await sub(sid);
    assert.deepEqual([s.tier_code, s.status, s.te, s.pe], ['pro', 'lapsed', addDays(today, -1), null]);
    assert.equal(await societyStatus(sid), 'lapsed');
    await assert.rejects(addFlat(admin, sid, '101'), GUARD);
    const plan = await val(admin, 'SELECT public.society_plan($1)', [sid]);
    assert.equal(plan.plan_code, 'lapsed');
    const r = await val(admin, `SELECT public.choose_plan($1,'pro','annual')`, [sid]);
    assert.deepEqual([r.kind, r.period_start], ['new', today]);
  } finally {
    await db.query(`UPDATE platform_settings SET value = value || '{"trial_days":30}' WHERE key = 'billing'`);
  }
});

test('the platform admin can give a lapsed society a complimentary plan', async () => {
  const S = await society('comp@nofree.test', 'Complimentary CHS');
  await lapse(S.id);
  await assert.rejects(addFlat(S.admin, S.id, '201'), GUARD);
  await q(owner, `SELECT public.platform_assign_plan($1,'basic')`, [S.id]);
  const s = await sub(S.id);
  assert.deepEqual([s.tier_code, s.status], ['basic', 'active']);
  await addFlat(S.admin, S.id, '201');
});

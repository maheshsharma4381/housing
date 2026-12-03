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

// A paid Basic society in grace: its period ended 5 days ago and the renewal issued 15 days ago is unpaid
async function inGrace(email, name) {
  const S = await society(email, name);
  await paidBasic(S);
  await db.query(`UPDATE subscriptions SET trial_ends_on = current_date - 400, current_period_start = current_date - 370,
                    current_period_end = current_date - 5 WHERE society_id = $1`, [S.id]);
  await db.query(`UPDATE platform_invoices SET period_start = current_date - 370, period_end = current_date - 5 WHERE society_id = $1`, [S.id]);
  await runOn(addDays(today, -15));
  await runOn(today);
  assert.deepEqual([(await sub(S.id)).tier_code, (await sub(S.id)).status], ['basic', 'past_due']);
  const ren = (await db.query(`SELECT id, total FROM platform_invoices WHERE society_id = $1 AND kind = 'renewal' AND status = 'issued'`, [S.id])).rows;
  assert.equal(ren.length, 1);
  return { ...S, renewal: ren[0] };
}
const issued = async (sid) => (await db.query(`SELECT kind FROM platform_invoices WHERE society_id = $1 AND status = 'issued' ORDER BY kind`, [sid])).rows.map((r) => r.kind);
const invoiceStatus = async (id) => (await db.query('SELECT status FROM platform_invoices WHERE id = $1', [id])).rows[0].status;

test('grace: a plan chosen and paid replaces the unpaid renewal, which can no longer be paid', async () => {
  const S = await inGrace('grace@nofree.test', 'Grace CHS');
  const r = await val(S.admin, `SELECT public.choose_plan($1,'pro','annual')`, [S.id]);
  assert.deepEqual([r.kind, r.period_start], ['new', today]);
  assert.equal(await invoiceStatus(S.renewal.id), 'issued', 'choosing does not void the renewal (the nightly job would issue it again)');

  // the banner date comes from the renewal that causes the lapse, not from the newer invoice
  const plan = await val(S.admin, 'SELECT public.society_plan($1)', [S.id]);
  assert.equal(plan.open_invoice.kind, 'new');
  assert.equal(plan.open_invoice.view_only_on, addDays(today, 16));

  await q(owner, `SELECT public.platform_mark_invoice_paid($1,'NEFT-GRACE')`, [r.invoice_id]);
  const s = await sub(S.id);
  assert.deepEqual([s.tier_code, s.status, s.ps], ['pro', 'active', today]);
  assert.equal(await invoiceStatus(S.renewal.id), 'void', 'the stale renewal is cancelled once the new plan is paid');
  assert.deepEqual(await issued(S.id), []);
  assert.equal((await val(S.admin, 'SELECT public.society_plan($1)', [S.id])).open_invoice, null, 'no Pay button left');

  // the platform admin cannot mark the cancelled renewal paid
  await assert.rejects(q(owner, `SELECT public.platform_mark_invoice_paid($1,'NEFT-OLD')`, [S.renewal.id]), /This invoice was cancelled\./);
  // a gateway payment that lands on it anyway is recorded, and changes nothing
  const bills = async () => (await db.query(`SELECT count(*)::int n FROM expenses WHERE society_id = $1 AND category = 'software'`, [S.id])).rows[0].n;
  const before = await bills();
  const paid = await asAnon(async (tx) => (await tx.query('SELECT public.gateway_record_payment($1,$2,$3,$4,$5) AS r',
    [SECRET, S.renewal.id, 'order_G1', 'pay_G1', Math.round(Number(S.renewal.total) * 100)])).rows[0].r);
  assert.equal(paid.status, 'void');
  const inv = (await db.query('SELECT status, gateway_payment_id FROM platform_invoices WHERE id = $1', [S.renewal.id])).rows[0];
  assert.deepEqual(inv, { status: 'void', gateway_payment_id: 'pay_G1' }, 'the payment is on record for the platform admin');
  const after = await sub(S.id);
  assert.deepEqual([after.tier_code, after.status, after.ps], ['pro', 'active', today], 'the period is not rolled back');
  assert.equal(await bills(), before, 'no second Sahvaas bill');
  // the same webhook again: still void
  const again = await asAnon(async (tx) => (await tx.query('SELECT public.gateway_record_payment($1,$2,$3,$4,$5) AS r',
    [SECRET, S.renewal.id, 'order_G1', 'pay_G1', Math.round(Number(S.renewal.total) * 100)])).rows[0].r);
  assert.equal(again.status, 'void');
});

test('the renewal banner date needs an unpaid renewal', async () => {
  const S = await society('noren@nofree.test', 'No Renewal CHS');
  await paidBasic(S);
  await db.query(`UPDATE subscriptions SET status = 'past_due', trial_ends_on = current_date - 10, current_period_start = current_date - 9
                  WHERE society_id = $1`, [S.id]);
  const r = await val(S.admin, `SELECT public.choose_plan($1,'pro','annual')`, [S.id]);
  assert.equal(r.kind, 'upgrade');
  const plan = await val(S.admin, 'SELECT public.society_plan($1)', [S.id]);
  assert.deepEqual([plan.open_invoice.kind, plan.open_invoice.view_only_on], ['upgrade', null]);
});

test('the platform admin cannot reopen a lapsed society by its status; giving a plan cancels its open invoices', async () => {
  const S = await society('status@nofree.test', 'Status CHS');
  await lapse(S.id);
  for (const st of ['active', 'trial']) {
    await assert.rejects(q(owner, 'SELECT public.platform_set_society_status($1,$2)', [S.id, st]), /Assign a plan to reopen this society\./, st);
  }
  assert.equal(await val(S.admin, 'SELECT public.society_is_lapsed($1)', [S.id]), true);
  // the trial-over case the nightly job has not moved yet counts too
  const T = await society('status2@nofree.test', 'Status Two CHS');
  await db.query(`UPDATE subscriptions SET trial_ends_on = current_date - 1 WHERE society_id = $1`, [T.id]);
  await assert.rejects(q(owner, `SELECT public.platform_set_society_status($1,'active')`, [T.id]), /Assign a plan to reopen this society\./);
  // suspending still works, and an open society can still be set active
  await q(owner, `SELECT public.platform_set_society_status($1,'suspended','Fraud check')`, [S.id]);
  const P = await society('status3@nofree.test', 'Status Three CHS');
  await q(owner, `SELECT public.platform_set_society_status($1,'active')`, [P.id]);

  // lapsed with an unpaid new invoice: the complimentary plan cancels it
  const L = await society('compnew@nofree.test', 'Comp New CHS');
  await lapse(L.id);
  const chosen = await val(L.admin, `SELECT public.choose_plan($1,'basic','annual')`, [L.id]);
  assert.deepEqual(await issued(L.id), ['new']);
  await q(owner, `SELECT public.platform_assign_plan($1,'pro')`, [L.id]);
  assert.equal(await invoiceStatus(chosen.invoice_id), 'void');
  assert.deepEqual(await issued(L.id), []);

  // in grace: the unpaid renewal is cancelled too
  const G = await inGrace('compgrace@nofree.test', 'Comp Grace CHS');
  await q(owner, `SELECT public.platform_assign_plan($1,'basic')`, [G.id]);
  assert.equal(await invoiceStatus(G.renewal.id), 'void');
  assert.deepEqual(await issued(G.id), []);
  assert.equal((await sub(G.id)).status, 'active');
});

test('trial_days 0: a new society starts view-only and its creator is still set up', async () => {
  const saved = (await db.query(`SELECT value -> 'trial_days' AS d FROM platform_settings WHERE key = 'billing'`)).rows[0].d;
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
    // put back the value read first (none: the key is removed again)
    await db.query(saved === null || saved === undefined
      ? `UPDATE platform_settings SET value = value - 'trial_days' WHERE key = 'billing'`
      : `UPDATE platform_settings SET value = jsonb_set(value, '{trial_days}', $1::jsonb) WHERE key = 'billing'`,
    saved === null || saved === undefined ? [] : [JSON.stringify(saved)]);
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

test('a complimentary plan cancels any open plan invoice, also of an active society', async () => {
  const S = await society('compactive@nofree.test', 'Comp Active CHS');
  await paidBasic(S);
  // the paid period ends in 5 days: tonight's job issues the renewal (no other society is that close)
  await db.query(`UPDATE subscriptions SET trial_ends_on = current_date - 360, current_period_start = current_date - 359,
                    current_period_end = current_date + 5 WHERE society_id = $1`, [S.id]);
  await db.query(`UPDATE platform_invoices SET period_start = current_date - 359, period_end = current_date + 5 WHERE society_id = $1`, [S.id]);
  await runOn(today);
  const ren = (await db.query(`SELECT id FROM platform_invoices WHERE society_id = $1 AND kind = 'renewal' AND status = 'issued'`, [S.id])).rows;
  assert.equal(ren.length, 1);
  assert.equal((await sub(S.id)).status, 'active');
  await q(owner, `SELECT public.platform_assign_plan($1,'pro')`, [S.id]);
  assert.equal(await invoiceStatus(ren[0].id), 'void');
  assert.deepEqual(await issued(S.id), []);
});

// ---- Part C: sign-in, nightly jobs, platform console ----

test('signing in never fails because a society lapsed; the invite waits', async () => {
  const S = await society('signin@nofree.test', 'Sign-in CHS');
  const unit = async (n) => (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [S.id, n])).rows[0].id;
  const u102 = await unit('102');
  const u103 = await unit('103');
  await q(S.admin, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by) VALUES ($1,'res2@nofree.test','resident_owner',$2,$3)`,
    [S.id, u102, S.admin]);
  // the committee typed a mobile for flat 103
  await q(S.admin, 'SELECT public.set_flat_owner_contacts($1,$2)', [S.id, JSON.stringify([{ unit_id: u103, name: 'Phone Owner', mobile: '98111 00103' }])]);
  const ca = await createUser(db, 'ca@nofree.test');
  await db.query(`INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at, created_at)
    VALUES ($1,'ca@nofree.test','ca','["view_reports"]'::jsonb,$2, now() + interval '7 days', now()),
           ($1,'ca2@nofree.test','ca','["view_ledger"]'::jsonb,$2, now() - interval '1 day', now() - interval '8 days')`, [S.id, S.admin]);
  const ca2 = await createUser(db, 'ca2@nofree.test');
  await lapse(S.id);

  const res2 = await createUser(db, 'res2@nofree.test');
  assert.equal(await val(res2, 'SELECT public.claim_my_invites()'), 0, 'sign-in does not fail');
  assert.equal((await db.query(`SELECT status FROM member_invites WHERE society_id=$1 AND email='res2@nofree.test'`, [S.id])).rows[0].status, 'pending');
  assert.equal((await db.query('SELECT count(*)::int n FROM society_memberships WHERE user_id=$1', [res2])).rows[0].n, 0);

  const phone = crypto.randomUUID();
  await db.query(`INSERT INTO auth.users (id, phone, phone_confirmed_at, raw_user_meta_data) VALUES ($1,'919811100103',now(),'{}')`, [phone]);
  assert.deepEqual(await val(phone, 'SELECT public.claim_my_flats()'), []);
  assert.equal((await db.query('SELECT count(*)::int n FROM society_memberships WHERE user_id=$1', [phone])).rows[0].n, 0, 'the flat claim stays pending');

  // a professional invite waits too; an expired one is not touched while lapsed either
  assert.equal(await val(ca, 'SELECT public.claim_professional_invites()'), 0);
  assert.equal(await val(ca2, 'SELECT public.claim_professional_invites()'), 0);
  assert.deepEqual((await db.query(`SELECT status FROM professional_invites WHERE society_id=$1 ORDER BY expires_at`, [S.id])).rows,
    [{ status: 'pending' }, { status: 'pending' }]);

  // renewal: everything is claimed at the next sign-in
  await db.query(`UPDATE subscriptions SET status='active', current_period_end = current_date + 100 WHERE society_id=$1`, [S.id]);
  assert.equal(await val(res2, 'SELECT public.claim_my_invites()'), 1);
  assert.deepEqual(await val(phone, 'SELECT public.claim_my_flats()'), [{ society_name: 'Sign-in CHS', flat: '103' }]);
  assert.equal(await val(ca, 'SELECT public.claim_professional_invites()'), 1);
  assert.equal(await val(ca2, 'SELECT public.claim_professional_invites()'), 0);
  assert.equal((await db.query(`SELECT status FROM professional_invites WHERE invited_email='ca2@nofree.test'`)).rows[0].status, 'expired');
});

test('late fees and reminders skip a lapsed society and still run for the rest', async () => {
  const mk = async (tag) => {
    const sec = await createUser(db, `sec@${tag}.test`);
    const sid = await asUser(db, sec, async (tx) => {
      const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
        [`${tag} CHS`, `sec@${tag}.test`])).rows[0].id;
      await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
      await tx.query(`INSERT INTO billing_rules (society_id, name, calculation_type, rate, tax_rate_percent) VALUES ($1,'Maintenance','flat_per_unit',2000,0)`, [id]);
      await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
        SELECT $1,$2,'resident_owner',id,$3 FROM units WHERE society_id=$1`, [id, `o@${tag}.test`, sec]);
      return id;
    });
    await db.query(`UPDATE society_settings SET late_fee_type='percentage', late_fee_amount=10 WHERE society_id=$1`, [sid]);
    const o = await createUser(db, `o@${tag}.test`);
    await asUser(db, o, (tx) => tx.query('SELECT public.claim_my_invites()'));
    const due = addDays(today, -10);
    await q(sec, 'SELECT public.generate_bills($1,$2::date,$3::date,$4::date)', [sid, addDays(due, -20), addDays(due, -1), due]);
    return { sid, o, due };
  };
  const A = await mk('lfa');
  const L = await mk('lfl');
  await lapse(L.sid);
  await db.query('SELECT public.apply_late_fees_all($1::date)', [today]);
  const fee = async (sid) => Number((await db.query('SELECT coalesce(sum(interest_or_late_fee),0) f FROM bills WHERE society_id=$1', [sid])).rows[0].f);
  assert.ok((await fee(A.sid)) > 0, 'the active society got its late fee');
  assert.equal(await fee(L.sid), 0, 'the lapsed society was skipped');

  const dueDays = (await db.query('SELECT reminder_first_days f FROM society_settings WHERE society_id=$1', [A.sid])).rows[0].f;
  const asOf = addDays(A.due, dueDays);
  const sent = (await db.query('SELECT public.send_dues_reminders($1::date) n', [asOf])).rows[0].n;
  const got = async (u) => (await db.query(`SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND kind='dues_reminder'`, [u])).rows[0].n;
  assert.equal(sent, 1);
  assert.equal(await got(A.o), 1);
  assert.equal(await got(L.o), 0);
});

test('the platform counts lapsed societies and can announce to them', async () => {
  const P = await society('rev@nofree.test', 'Revenue CHS');
  await paidBasic(P);
  await db.query(`UPDATE platform_invoices SET period_start = current_date - 1 WHERE society_id = $1`, [P.id]);
  await db.query(`UPDATE subscriptions SET trial_ends_on = current_date - 1, current_period_start = current_date - 1 WHERE society_id = $1`, [P.id]);
  const rev = () => val(owner, 'SELECT public.platform_revenue()');
  const before = await rev();
  assert.ok(Number(before.mrr) > 0);
  await lapse(P.id);
  const L = await rev();
  assert.ok(!('free' in L.plans), 'no free key');
  const expected = (await db.query(`SELECT count(*)::int n FROM societies WHERE is_active AND public.society_is_lapsed(id)`)).rows[0].n;
  assert.ok(expected >= 1);
  assert.equal(L.plans.lapsed, expected);
  assert.ok(Number(L.mrr) < Number(before.mrr), 'a lapsed society is not revenue');

  const lapsedIds = (await db.query(`SELECT id FROM societies WHERE is_active AND public.society_is_lapsed(id)`)).rows.map((r) => r.id);
  const sent = await val(owner, `SELECT public.platform_announce('Plan ended', 'Choose a plan', 'lapsed')`);
  assert.ok(sent >= 1);
  const rows = (await db.query(`SELECT DISTINCT society_id FROM notifications WHERE kind='announcement' AND title='Plan ended'`)).rows.map((r) => r.society_id);
  assert.deepEqual(rows.sort(), [...lapsedIds].sort(), 'only lapsed societies are told');
  assert.ok(rows.includes(P.id));
});

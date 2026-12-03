// 054: a society without a paid, current plan and outside its trial is "lapsed" (view-only). One guard,
// a_plan_guard, refuses inserts and updates on every society table; reading keeps working for everyone.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment } from './payment-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const lapse = (sid) => db.query("UPDATE subscriptions SET status='lapsed' WHERE society_id=$1", [sid]);
const activate = (sid) => db.query(
  `UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = 'basic'), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
   WHERE society_id = $1`, [sid]);
const GUARD = /This society's Sahvaas plan has ended\. The committee can choose a plan in Plan & billing\./;

// Platform and log tables: written by the platform or by the system, never refused because of the plan
const EXEMPT_SOCIETY = ['audit_logs', 'notifications', 'notification_log', 'access_logs', 'otp_log', 'setup_events',
  'usage_metrics', 'ad_daily_stats', 'subscriptions', 'platform_invoices', 'society_pricing_overrides',
  'support_access_sessions', 'support_sessions'];
// "Seen" marks written while a resident only reads
const EXEMPT_CHILD = ['notice_reads'];

before(async () => {
  db = await createDb();
  const owner = await createUser(db, 'owner@guard.test');
  await db.query('INSERT INTO platform_admins (user_id) VALUES ($1)', [owner]);
  const secretary = await createUser(db, 'sec@guard.test');
  const sid = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Guard Heights','Road','Pune','Maharashtra','411001','sec@guard.test','9876543210') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
    await tx.query(`INSERT INTO billing_rules (society_id,name,calculation_type,rate) VALUES ($1,'Maint','flat_per_unit',1000)`, [id]);
    await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
      SELECT $1,'res@guard.test','resident_owner',id,$2 FROM units WHERE society_id=$1 AND unit_number='101'`, [id, secretary]);
    return id;
  });
  await activate(sid);
  const resident = await createUser(db, 'res@guard.test');
  await asUser(db, resident, (tx) => tx.query('SELECT public.claim_my_invites()'));

  const ca = await createUser(db, 'ca@guard.test');
  const inv = (await q(secretary,
    `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
     VALUES ($1,'ca@guard.test','ca','["view_expenses","view_reports"]',$2, now() + interval '7 days') RETURNING id`,
    [sid, secretary]))[0].id;
  await q(ca, `SELECT public.respond_to_invite('professional',$1,true)`, [inv]);

  await q(secretary, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'mgr@guard.test','manager',$2)`, [sid, secretary]);
  const manager = await createUser(db, 'mgr@guard.test');
  await asUser(db, manager, (tx) => tx.query('SELECT public.claim_my_invites()'));

  await q(secretary, `SELECT public.generate_bills($1,'2026-10-01','2026-10-31','2026-10-10')`, [sid]);
  const notice = (await q(secretary,
    `INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'Water cut','No water on Sunday',$2) RETURNING id`,
    [sid, secretary]))[0].id;
  await db.query(`INSERT INTO expenses (society_id, category, title, subtotal) VALUES ($1,'repairs','Pump repair',5000)`, [sid]);
  const unit = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='101'`, [sid])).rows[0].id;
  ids = { owner, secretary, resident, ca, manager, sid, notice, unit };
});

test('every society table is guarded, except the platform and log tables', async () => {
  const withSociety = (await db.query(`SELECT c.table_name t FROM information_schema.columns c
    JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'society_id'`)).rows.map((r) => r.t);
  const parents = withSociety.filter((t) => !EXEMPT_SOCIETY.includes(t));
  const children = (await db.query(`SELECT DISTINCT cl.relname t FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class p ON p.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public' AND cl.relkind = 'r' AND p.relname = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = cl.relname AND c.column_name = 'society_id')`,
  [parents])).rows.map((r) => r.t).filter((t) => !EXEMPT_CHILD.includes(t));
  const expected = [...new Set(['societies', ...parents, ...children])].sort();
  const guarded = (await db.query(`SELECT c.relname t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND g.tgname = 'a_plan_guard'`)).rows.map((r) => r.t).sort();
  assert.deepEqual(guarded, expected);
  // 053's year-close tables are society tables too
  for (const t of ['tds_returns', 'year_end_bank_confirmations', 'year_end_let_goes', 'year_audits']) assert.ok(guarded.includes(t), t);

  // a renamed or dropped exempt table must be decided again
  const all = (await db.query(`SELECT table_name t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`))
    .rows.map((r) => r.t);
  for (const t of [...EXEMPT_SOCIETY, ...EXEMPT_CHILD]) assert.ok(all.includes(t), `exempt table ${t} exists`);
});

test('a lapsed society refuses every write with the plan message', async () => {
  await lapse(ids.sid);
  try {
    const writes = [
      ['secretary adds a flat', ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.sid, JSON.stringify([{ unit_number: '102' }])]],
      ['secretary posts a notice', ids.secretary, `INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'Lift','Lift off',$2)`, [ids.sid, ids.secretary]],
      ['secretary adds a vendor bill', ids.secretary, `INSERT INTO expenses (society_id, category, title, subtotal) VALUES ($1,'repairs','Paint',100)`, [ids.sid]],
      ['secretary generates bills', ids.secretary, `SELECT public.generate_bills($1,'2026-11-01','2026-11-30','2026-11-10')`, [ids.sid]],
      ['secretary changes a setting', ids.secretary, 'UPDATE society_settings SET reminder_first_days = 5 WHERE society_id = $1', [ids.sid]],
      ['secretary invites a member', ids.secretary, `INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,'new@guard.test','treasurer',$2)`, [ids.sid, ids.secretary]],
      ['resident raises a complaint', ids.resident, `INSERT INTO complaints (society_id, unit_id, user_id, ticket_number, category, title, description)
         VALUES ($1,$2,$3,'','plumbing','Leak','details')`, [ids.sid, ids.unit, ids.resident]],
    ];
    for (const [what, who, sql, params] of writes) await assert.rejects(q(who, sql, params), GUARD, what);
    await assert.rejects(submitPayment(db, ids.resident, { unitId: ids.unit, amount: 1000 }), GUARD, 'resident pays');
  } finally {
    await activate(ids.sid);
  }
});

test('053 year close: works while the plan is current, refused when lapsed', async () => {
  const tdsReturn = (quarter) => q(ids.secretary, `SELECT public.save_tds_return($1,'2026-03-31',$2,'2025-07-20','ACK123456')`, [ids.sid, quarter]);
  const bankOk = () => q(ids.secretary, `SELECT public.set_bank_reconciled($1,'2026-03-31',true)`, [ids.sid]);
  await tdsReturn(1);
  await lapse(ids.sid);
  try {
    await assert.rejects(tdsReturn(1), GUARD, 'editing a saved return');
    await assert.rejects(bankOk(), GUARD);
  } finally {
    await activate(ids.sid);
  }
  await bankOk();
  assert.equal(Number((await db.query('SELECT count(*) n FROM year_end_bank_confirmations WHERE society_id = $1', [ids.sid])).rows[0].n), 1);
});

test('trial over yesterday, nightly job not run: already view-only', async () => {
  await db.query(`UPDATE subscriptions SET status = 'trial', trial_ends_on = current_date - 1 WHERE society_id = $1`, [ids.sid]);
  try {
    assert.equal(await val(ids.secretary, 'SELECT public.society_is_lapsed($1)', [ids.sid]), true);
    await assert.rejects(q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.sid, JSON.stringify([{ unit_number: '102' }])]), GUARD);
  } finally {
    await activate(ids.sid);
  }
  assert.equal(await val(ids.secretary, 'SELECT public.society_is_lapsed($1)', [ids.sid]), false);
  // no subscription row: not lapsed
  assert.equal(await val(ids.secretary, 'SELECT public.society_is_lapsed($1)', [crypto.randomUUID()]), false);
});

test('reading still works for everyone in a lapsed society', async () => {
  await lapse(ids.sid);
  try {
    assert.equal(Number(await val(ids.secretary, 'SELECT count(*) FROM bills WHERE society_id = $1', [ids.sid])), 1);
    assert.ok(await val(ids.secretary, 'SELECT public.society_plan($1)', [ids.sid]));
    assert.ok(await val(ids.secretary, 'SELECT public.committee_inbox($1)', [ids.sid]));
    assert.ok(await val(ids.secretary, 'SELECT public.home_cards($1)', [ids.sid]));
    // the resident's screens: the flat statement and the notices (marking them seen still works)
    await assert.rejects(q(ids.resident, 'SELECT public.home_cards($1)', [ids.sid]), /Only the society committee/);
    assert.ok(await val(ids.resident, 'SELECT public.my_flat_statement($1, current_date - 30, current_date)', [ids.unit]));
    await q(ids.resident, 'SELECT public.mark_notices_seen($1::uuid[])', [[ids.notice]]);
    assert.equal(Number((await db.query('SELECT count(*) n FROM notice_reads WHERE notice_id = $1', [ids.notice])).rows[0].n), 1);
    // the CA still reads the expenses (the last plan had the CA portal)
    assert.equal(Number(await val(ids.ca, 'SELECT count(*) FROM expenses WHERE society_id = $1', [ids.sid])), 1);
  } finally {
    await activate(ids.sid);
  }
});

test('features are off and the Manager is plan-ended', async () => {
  assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.sid]), true);
  await lapse(ids.sid);
  try {
    assert.equal(await val(ids.secretary, `SELECT public.society_has_feature($1,'ca_portal')`, [ids.sid]), false);
    assert.equal(await val(ids.secretary, `SELECT public.society_can_view_feature($1,'ca_portal')`, [ids.sid]), true);
    assert.equal(await val(ids.secretary, `SELECT public.society_can_view_feature($1,'manager')`, [ids.sid]), false);
    assert.equal(await val(ids.secretary, `SELECT public.society_can_view_feature($1,'tds_register')`, [ids.sid]), false, 'not on Basic');
    assert.equal(await val(ids.manager, 'SELECT public.is_valid_manager($1)', [ids.sid]), false);
  } finally {
    await activate(ids.sid);
  }
  assert.equal(await val(ids.secretary, `SELECT public.society_has_feature($1,'ca_portal')`, [ids.sid]), true);
});

test('the platform admin and system jobs still write; un-lapsing opens writes', async () => {
  await lapse(ids.sid);
  try {
    await q(ids.owner, 'SELECT public.bulk_upsert_units($1,$2)', [ids.sid, JSON.stringify([{ unit_number: '102' }])]);
    await db.query(`INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'System','From a job',$2)`, [ids.sid, ids.secretary]);
    // the exempt flag (set only inside the plan-choice / payment functions)
    await db.transaction(async (tx) => {
      const { rows } = await tx.query('SELECT email FROM auth.users WHERE id = $1', [ids.secretary]);
      await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`,
        [ids.secretary, JSON.stringify({ sub: ids.secretary, email: rows[0].email, role: 'authenticated' })]);
      assert.equal((await tx.query('SELECT public.society_is_writable($1) w', [ids.sid])).rows[0].w, false);
      await tx.query(`SELECT set_config('sahvaas.plan_guard', 'off', true)`);
      assert.equal((await tx.query('SELECT public.society_is_writable($1) w', [ids.sid])).rows[0].w, true);
    });
  } finally {
    await activate(ids.sid);
  }
  await q(ids.secretary, 'SELECT public.bulk_upsert_units($1,$2)', [ids.sid, JSON.stringify([{ unit_number: '103' }])]);
  assert.equal(Number((await db.query('SELECT count(*) n FROM units WHERE society_id = $1', [ids.sid])).rows[0].n), 3);
});

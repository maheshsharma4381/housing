// 054: a society without a paid, current plan and outside its trial is "lapsed" (view-only). One guard,
// a_plan_guard, refuses inserts, updates and deletes on every society table; reading keeps working for everyone.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment } from './payment-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const lapse = (sid) => db.query("UPDATE subscriptions SET status='lapsed' WHERE society_id=$1", [sid]);
const activate = (sid, plan = 'basic') => db.query(
  `UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = $2), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
   WHERE society_id = $1`, [sid, plan]);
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
  // every one of them fires on INSERT, UPDATE and DELETE (ruling N2: view-only means nothing changes)
  const partial = (await db.query(`SELECT c.relname t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    WHERE g.tgname = 'a_plan_guard' AND (g.tgtype & 28) <> 28`)).rows.map((r) => r.t);
  assert.deepEqual(partial, []);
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

test('a web request without a JWT is not a system call; cron and the service role are', async () => {
  await lapse(ids.sid);
  // run `sql` in a transaction set up like the request: an optional SET ROLE and optional JWT claims
  const asRequest = (role, claims, sql, params) => db.transaction(async (tx) => {
    if (claims) await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    if (role) await tx.exec(`SET LOCAL ROLE ${role}`);
    return (await tx.query(sql, params)).rows;
  });
  const notice = [`INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'Web','No JWT',$2)`, [ids.sid, ids.secretary]];
  const writable = ['SELECT public.society_is_writable($1) AS w', [ids.sid]];
  try {
    // an anonymous request with no bearer token has no claims at all
    await assert.rejects(asRequest('anon', null, ...notice), GUARD, 'anon without claims');
    await assert.rejects(asRequest('anon', { role: 'anon' }, ...notice), GUARD, 'anon with claims');
    await assert.rejects(asRequest('authenticated', null, ...notice), GUARD, 'authenticated without claims');
    assert.equal((await asRequest('authenticated', null, ...writable))[0].w, false);
    // cron and migrations (the database owner, no claims) and the service role still write
    assert.equal((await asRequest(null, null, ...writable))[0].w, true, 'cron');
    assert.equal((await asRequest(null, { role: 'service_role' }, ...writable))[0].w, true, 'service role');
  } finally {
    await activate(ids.sid);
  }
});

test('a lapsed society cannot upload or replace files in its folders', async () => {
  const upload = (name) => q(ids.secretary, `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('society-files',$1,$2)`,
    [`${ids.sid}/documents/${name}`, ids.secretary]);
  await lapse(ids.sid);
  try {
    await assert.rejects(upload('lapsed.pdf'), /row-level security/);
  } finally {
    await activate(ids.sid);
  }
  await upload('active.pdf');
  assert.equal(Number((await db.query(`SELECT count(*) n FROM storage.objects WHERE name LIKE $1`, [`${ids.sid}/documents/%`])).rows[0].n), 1);
  const policies = (await db.query(`SELECT cmd, permissive FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
    AND policyname LIKE 'society folders: plan guard%' ORDER BY cmd`)).rows;
  assert.deepEqual(policies, [{ cmd: 'DELETE', permissive: 'RESTRICTIVE' }, { cmd: 'INSERT', permissive: 'RESTRICTIVE' },
    { cmd: 'UPDATE', permissive: 'RESTRICTIVE' }]);
});

test('the year-end checklist of a lapsed Pro society shows the bank item its plan had', async () => {
  const account = (await db.query(
    `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary, ledger_id)
     VALUES ($1,'SBI','10000000001','SBIN0000001','Baner',true,(SELECT id FROM accounts WHERE society_id=$1 AND code='1000'))
     RETURNING id`, [ids.sid])).rows[0].id;
  await db.query(`INSERT INTO bank_transactions (society_id, bank_account_id, transaction_date, value_date, description, type, amount)
    VALUES ($1,$2,'2026-01-10','2026-01-10','NEFT','credit',1000)`, [ids.sid, account]);
  await activate(ids.sid, 'pro');
  const checklist = () => val(ids.secretary, `SELECT public.year_end_checklist($1,'2026-03-31')`, [ids.sid]);
  const bank = (c) => c.items.find((i) => i.key === 'bank');
  try {
    const active = await checklist();
    assert.equal(active.bank.statement_match, true);
    await lapse(ids.sid);
    const lapsed = await checklist();
    assert.equal(lapsed.bank.statement_match, true, 'reading follows the last plan');
    assert.deepEqual([bank(lapsed).state, bank(lapsed).count], [bank(active).state, bank(active).count]);
    assert.deepEqual([bank(lapsed).state, bank(lapsed).count], ['open', 1], 'one statement line to match');
  } finally {
    await activate(ids.sid);
  }
});

test('a child table is guarded through its parent: a vote in a lapsed society', async () => {
  const poll = await val(ids.secretary, `SELECT public.create_poll($1,'Repair the lift?','',ARRAY['Yes','No']::text[], now() + interval '2 days')`, [ids.sid]);
  await lapse(ids.sid);
  try {
    await assert.rejects(q(ids.resident, 'SELECT public.cast_poll_vote($1,$2,0)', [poll, ids.unit]), GUARD);
    // poll_votes has no society_id: the guard finds it through the poll
    await assert.rejects(q(ids.resident, 'INSERT INTO poll_votes (poll_id, unit_id, option_index, voted_by) VALUES ($1,$2,0,$3)',
      [poll, ids.unit, ids.resident]), GUARD);
  } finally {
    await activate(ids.sid);
  }
  await q(ids.resident, 'SELECT public.cast_poll_vote($1,$2,0)', [poll, ids.unit]);
  assert.equal(Number((await db.query('SELECT count(*) n FROM poll_votes WHERE poll_id = $1', [poll])).rows[0].n), 1);
});

// Ruling N2: view-only means nothing changes, deleting included
test('a lapsed society cannot delete rows or files either', async () => {
  const file = `${ids.sid}/documents/delete-me.pdf`;
  await q(ids.secretary, `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('society-files',$1,$2)`, [file, ids.secretary]);
  const notice = (await q(ids.secretary,
    `INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'Old','Old notice',$2) RETURNING id`,
    [ids.sid, ids.secretary]))[0].id;
  const deleteFile = () => q(ids.secretary, `DELETE FROM storage.objects WHERE bucket_id = 'society-files' AND name = $1 RETURNING id`, [file]);
  await lapse(ids.sid);
  try {
    await assert.rejects(q(ids.secretary, 'DELETE FROM notices WHERE id = $1', [notice]), GUARD, 'a notice');
    assert.deepEqual(await deleteFile(), [], 'a document file stays');
  } finally {
    await activate(ids.sid);
  }
  assert.equal(Number((await db.query('SELECT count(*) n FROM notices WHERE id = $1', [notice])).rows[0].n), 1);
  assert.equal(Number((await db.query('SELECT count(*) n FROM storage.objects WHERE name = $1', [file])).rows[0].n), 1);
  assert.equal((await deleteFile()).length, 1, 'deleting works again once the plan is paid');
  await q(ids.secretary, 'DELETE FROM notices WHERE id = $1', [notice]);
  assert.equal(Number((await db.query('SELECT count(*) n FROM notices WHERE id = $1', [notice])).rows[0].n), 0);
  const policies = (await db.query(`SELECT cmd FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
    AND policyname LIKE 'society folders: plan guard%' AND permissive = 'RESTRICTIVE' ORDER BY cmd`)).rows.map((r) => r.cmd);
  assert.deepEqual(policies, ['DELETE', 'INSERT', 'UPDATE']);
});

test('the platform admin can delete a lapsed society with everything in it', async () => {
  const sec = await createUser(db, 'gone@guard.test');
  const sid = await asUser(db, sec, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Gone Heights','Road','Pune','Maharashtra','411001','gone@guard.test','9876543210') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
    await tx.query(`INSERT INTO notices (society_id, title, content, published_by) VALUES ($1,'Hello','First notice',$2)`, [id, sec]);
    const poll = (await tx.query(`SELECT public.create_poll($1,'Paint?','',ARRAY['Yes','No']::text[], now() + interval '2 days') AS id`, [id])).rows[0].id;
    return { id, poll };
  });
  await db.query(`INSERT INTO poll_votes (poll_id, unit_id, option_index, voted_by)
    SELECT $1, id, 0, $2 FROM units WHERE society_id = $3 AND unit_number = '101'`, [sid.poll, sec, sid.id]);
  await lapse(sid.id);
  await db.transaction(async (tx) => {
    const { rows } = await tx.query('SELECT email FROM auth.users WHERE id = $1', [ids.owner]);
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`,
      [ids.owner, JSON.stringify({ sub: ids.owner, email: rows[0].email, role: 'authenticated' })]);
    await tx.query('DELETE FROM societies WHERE id = $1', [sid.id]);
  });
  for (const t of ['societies', 'units', 'notices', 'polls', 'subscriptions']) {
    const col = t === 'societies' ? 'id' : 'society_id';
    assert.equal(Number((await db.query(`SELECT count(*) n FROM ${t} WHERE ${col} = $1`, [sid.id])).rows[0].n), 0, t);
  }
  assert.equal(Number((await db.query('SELECT count(*) n FROM poll_votes WHERE poll_id = $1', [sid.poll])).rows[0].n), 0);
});

// Ruling N3: a lapsed society can still take access away (revoke a CA grant, remove a Manager or member, cancel an
// invite), only through those functions; it still cannot give access
test('a lapsed society can still remove access, and still cannot give it', async () => {
  const grant = (await db.query(`SELECT id FROM society_professional_access WHERE society_id = $1 AND professional_user_id = $2`,
    [ids.sid, ids.ca])).rows[0].id;
  const mgr = (await db.query(`SELECT id FROM society_memberships WHERE society_id = $1 AND user_id = $2 AND role = 'manager'`,
    [ids.sid, ids.manager])).rows[0].id;
  const resInvite = (await q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,'later@guard.test','resident_tenant',$2,$3) RETURNING id`, [ids.sid, ids.unit, ids.secretary]))[0].id;
  const proInvite = (await q(ids.secretary, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
    VALUES ($1,'auditor@guard.test','auditor','["view_reports"]',$2, now() + interval '7 days') RETURNING id`, [ids.sid, ids.secretary]))[0].id;
  // each call in one request, reading the guard flag afterwards: it is put back
  const call = (who, sql, params) => asUser(db, who, async (tx) => {
    const r = (await tx.query(sql, params)).rows[0];
    const f = (await tx.query(`SELECT coalesce(current_setting('sahvaas.plan_guard', true), '') AS f`)).rows[0].f;
    assert.notEqual(f, 'off', sql);
    return r;
  });
  await lapse(ids.sid);
  try {
    // the plain table writes stay refused: only the functions are exempt
    await assert.rejects(q(ids.secretary, `UPDATE society_professional_access SET status = 'revoked' WHERE id = $1`, [grant]), GUARD);
    await assert.rejects(q(ids.secretary, `UPDATE member_invites SET status = 'revoked' WHERE id = $1`, [resInvite]), GUARD);
    // and only the committee may call them
    await assert.rejects(q(ids.resident, `SELECT public.revoke_professional_access($1,'No')`, [grant]), /Only the society committee/);
    await assert.rejects(q(ids.resident, 'SELECT public.cancel_member_invite($1)', [resInvite]), /Only the society committee/);
    await assert.rejects(q(ids.resident, 'SELECT public.cancel_professional_invite($1)', [proInvite]), /Only the society committee/);

    await call(ids.secretary, `SELECT public.revoke_professional_access($1,'Engagement over')`, [grant]);
    await call(ids.secretary, 'SELECT public.remove_member($1)', [mgr]);
    await call(ids.secretary, 'SELECT public.cancel_member_invite($1)', [resInvite]);
    await call(ids.secretary, 'SELECT public.cancel_professional_invite($1)', [proInvite]);
    const spa = (await db.query('SELECT status, revocation_reason, revoked_at IS NOT NULL AS stamped FROM society_professional_access WHERE id = $1', [grant])).rows[0];
    assert.deepEqual(spa, { status: 'revoked', revocation_reason: 'Engagement over', stamped: true });
    assert.equal((await db.query('SELECT is_active FROM society_memberships WHERE id = $1', [mgr])).rows[0].is_active, false);
    assert.equal((await db.query('SELECT status FROM member_invites WHERE id = $1', [resInvite])).rows[0].status, 'revoked');
    assert.equal(Number((await db.query('SELECT count(*) n FROM professional_invites WHERE id = $1', [proInvite])).rows[0].n), 0);

    // giving access is still refused
    await assert.rejects(q(ids.secretary, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
      VALUES ($1,'new2@guard.test','resident_owner',$2,$3)`, [ids.sid, ids.unit, ids.secretary]), GUARD, 'invite a member');
    await assert.rejects(q(ids.secretary, `INSERT INTO professional_invites (society_id, invited_email, role, permissions, invited_by, expires_at)
      VALUES ($1,'ca3@guard.test','ca','["view_reports"]',$2, now() + interval '7 days')`, [ids.sid, ids.secretary]), GUARD, 'invite a CA');
  } finally {
    await activate(ids.sid);
  }
});

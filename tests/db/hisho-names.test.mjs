// 055: the product is now called Hisho. Functions say Hisho in what people read; stored text that is still live
// (the billing seller name, unpaid plan invoices, a society's plan vendor, the 'Prior Period Items (...)' ledger,
// inbox notices) follows; documents already issued (a paid invoice, a booked bill) stay as they were.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser, applyMigration } from './harness.mjs';
import { join } from './year-close-helpers.mjs';

let db;
let ids;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

async function society(email, name) {
  const admin = await createUser(db, email);
  const id = await asUser(db, admin, async (tx) => {
    const sid = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`, [name, email])).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [sid, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
    return sid;
  });
  return { admin, id };
}

// A database as it was before 055 (with Sahvaas text in its rows), then 055
before(async () => {
  db = await createDb({ upTo: '054' });
  const A = await society('a@hisho.test', 'Paid Heights');
  const B = await society('b@hisho.test', 'Open Heights');

  // A paid its plan (vendor 'Sahvaas' and its bill booked); B has an unpaid invoice
  const paid = await val(A.admin, `SELECT public.choose_plan($1,'basic','annual')`, [A.id]);
  await db.query(`SELECT public.apply_platform_invoice_payment($1,'neft','UTR1',current_date)`, [paid.invoice_id]);
  const open = await val(B.admin, `SELECT public.choose_plan($1,'basic','annual')`, [B.id]);
  const manager = await join(db, A.admin, A.id, 'mgr@hisho.test', 'manager');

  // A already had its own 'Prior Period Items' ledger, so 5950 was made as 'Prior Period Items (Sahvaas)'
  const group = (await one(`SELECT id FROM account_groups WHERE society_id=$1 AND system_key='expenses'`, [A.id])).id;
  await q(manager, `SELECT public.create_ledger($1,$2,'Prior Period Items')`, [A.id, group]);
  await db.query('SELECT public.ensure_prior_period_ledger($1)', [A.id]);

  // notices from before
  await db.query(`INSERT INTO notifications (user_id, society_id, kind, title, body) VALUES
    ($1,$2,'support_view','Sahvaas support viewed your society on 01 Dec 2026','Paid Heights · read-only, for one hour. Reason: check'),
    ($1,$2,'committee_role','You are now Treasurer of Paid Heights','Open Sahvaas to see what your role can do.')`, [A.admin, A.id]);

  ids = { A, B, manager, paid: paid.invoice_id, open: open.invoice_id };
  await applyMigration(db, '055_hisho_names.sql');
});

const storedRows = async () => ({
  seller: (await one(`SELECT value ->> 'seller_name' AS v FROM platform_settings WHERE key='billing'`)).v,
  paidSeller: (await one(`SELECT seller ->> 'name' AS v FROM platform_invoices WHERE id=$1`, [ids.paid])).v,
  openSeller: (await one(`SELECT seller ->> 'name' AS v FROM platform_invoices WHERE id=$1`, [ids.open])).v,
  vendor: (await db.query(`SELECT name FROM vendors WHERE society_id=$1`, [ids.A.id])).rows.map((r) => r.name),
  bill: (await one(`SELECT title FROM expenses WHERE society_id=$1 AND category='software'`, [ids.A.id])).title,
  ledgers: (await db.query(`SELECT name FROM accounts WHERE society_id=$1 AND lower(name) LIKE 'prior period items%' ORDER BY name`,
    [ids.A.id])).rows.map((r) => r.name),
  notices: (await db.query(`SELECT kind, title, body FROM notifications WHERE society_id=$1 AND kind IN ('support_view','committee_role')
    ORDER BY kind`, [ids.A.id])).rows,
});

test('055 renames the live stored text and leaves issued documents as they were', async () => {
  const s = await storedRows();
  assert.equal(s.seller, 'Hisho', 'the billing seller name was the old default');
  assert.equal(s.openSeller, 'Hisho', 'an unpaid plan invoice');
  assert.equal(s.paidSeller, 'Sahvaas', 'a paid invoice stays as issued');
  assert.deepEqual(s.vendor, ['Hisho']);
  assert.match(s.bill, /^Sahvaas Basic plan · /, 'a bill already booked stays as it is');
  assert.deepEqual(s.ledgers, ['Prior Period Items', 'Prior Period Items (Hisho)']);
  assert.deepEqual(s.notices, [
    { kind: 'committee_role', title: 'You are now Treasurer of Paid Heights', body: 'Open Hisho to see what your role can do.' },
    { kind: 'support_view', title: 'Hisho support viewed your society on 01 Dec 2026',
      body: 'Paid Heights · read-only, for one hour. Reason: check' },
  ]);

  // re-runnable: a second run changes nothing
  await applyMigration(db, '055_hisho_names.sql');
  assert.deepEqual(await storedRows(), s);
});

test('a seller name the platform admin set is kept', async () => {
  const set = (name) => db.query(`UPDATE platform_settings SET value = jsonb_set(value,'{seller_name}',to_jsonb($1::text)) WHERE key='billing'`, [name]);
  await set('Hisho Technologies Pvt Ltd');
  await applyMigration(db, '055_hisho_names.sql');
  assert.equal((await one(`SELECT value ->> 'seller_name' AS v FROM platform_settings WHERE key='billing'`)).v, 'Hisho Technologies Pvt Ltd');
  await set('Hisho');
});

test('no function says Sahvaas any more (comments and the lowercase sahvaas.* setting names aside)', async () => {
  const left = (await db.query(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND regexp_replace(p.prosrc, '--[^\\n]*', '', 'g') LIKE '%Sahvaas%' ORDER BY 1`)).rows;
  assert.deepEqual(left, []);
  const settings = (await db.query(`SELECT key FROM platform_settings WHERE value::text LIKE '%Sahvaas%'`)).rows;
  assert.deepEqual(settings, []);
});

test('the messages say Hisho', async () => {
  const { A, B, manager } = ids;
  await assert.rejects(q(A.admin, `SELECT public.unlock_financial_year($1,'2026-03-31','oops')`, [A.id]),
    /Only Hisho support can unlock an audited year/);
  await assert.rejects(q(manager, `SELECT public.set_bill_type_active($1,'security',false)`, [A.id]), /Hisho's standard bill types/);
  const sundry = (await one(`SELECT id FROM account_groups WHERE society_id=$1 AND system_key='sundry_creditors'`, [A.id])).id;
  await assert.rejects(q(manager, `SELECT public.create_ledger($1,$2,'Eagle Guards')`, [A.id, sundry]),
    /Ledgers in .* are created by Hisho automatically/);

  // paying B's open invoice books a 'Hisho ...' bill to the Hisho vendor
  await db.query(`SELECT public.apply_platform_invoice_payment($1,'neft','UTR2',current_date)`, [ids.open]);
  const bill = await one(`SELECT e.title, v.name FROM expenses e JOIN vendors v ON v.id = e.vendor_id
    WHERE e.society_id=$1 AND e.category='software'`, [B.id]);
  assert.equal(bill.name, 'Hisho');
  assert.match(bill.title, /^Hisho Basic plan · /);

  // a lapsed society is told its Hisho plan has ended
  await db.query(`UPDATE subscriptions SET status='lapsed' WHERE society_id=$1`, [B.id]);
  await assert.rejects(q(B.admin, 'SELECT public.bulk_upsert_units($1,$2)', [B.id, JSON.stringify([{ unit_number: '103' }])]),
    /This society's Hisho plan has ended\. The committee can choose a plan in Plan & billing\./);
});

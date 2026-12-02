// 052: a vendor's bank name, account number and IFSC are applied only when the committee approves. Anyone who adds
// or changes them (a Manager, a committee member, the platform) leaves a pending change; the vendor keeps its old
// details until another committee member approves it.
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
     current_period_end = CASE WHEN $2 = 'free' THEN NULL ELSE current_date + 300 END
   WHERE society_id = $1`, [societyId, code]);

const newSociety = async (secretary, email, name) => asUser(db, secretary, async (tx) => {
  const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
    [name, email])).rows[0].id;
  await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }])]);
  return id;
});

const join = async (by, societyId, email, role, unitNumber = null) => {
  await q(by, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,$2,$3,(SELECT id FROM units WHERE society_id=$1 AND unit_number=$4),$5)`, [societyId, email, role, unitNumber, by]);
  const user = await createUser(db, email);
  await q(user, 'SELECT public.claim_my_invites()');
  return user;
};

const addVendor = (user, societyId, name, bank = {}) => val(user,
  `INSERT INTO vendors (society_id, name, phone, bank_name, account_number, ifsc) VALUES ($1,$2,'9800000000',$3,$4,$5) RETURNING id`,
  [societyId, name, bank.bank_name ?? null, bank.account_number ?? null, bank.ifsc ?? null]);
const vendor = async (id) => (await db.query(
  'SELECT name, phone, pan, bank_name, account_number, ifsc, bank_changed_at, bank_changed_by FROM vendors WHERE id=$1', [id])).rows[0];
const changes = async (vendorId) => (await db.query(
  `SELECT id, status, bank_name, account_number, ifsc, requested_by, decided_by, reason FROM vendor_bank_changes
   WHERE vendor_id=$1 ORDER BY requested_at, status`, [vendorId])).rows;
const pending = async (vendorId) => (await changes(vendorId)).filter((c) => c.status === 'pending');
const decide = (user, id, approve, reason = null) => val(user, 'SELECT public.decide_vendor_bank_change($1,$2,$3)', [id, approve, reason]);
const notesFor = async (user, ref) => (await db.query(
  'SELECT kind, title, body, link FROM notifications WHERE user_id=$1 AND ref_id=$2 ORDER BY created_at', [user, ref])).rows;

before(async () => {
  db = await createDb();
  const secretary = await createUser(db, 'sec@bank.test');
  const societyId = await newSociety(secretary, 'sec@bank.test', 'Bank Heights');
  await setPlan(societyId, 'basic');
  const treasurer = await join(secretary, societyId, 'tre@bank.test', 'treasurer');
  const chairman = await join(secretary, societyId, 'chair@bank.test', 'chairman');
  const resident = await join(secretary, societyId, 'res@bank.test', 'resident_owner', '101');
  const manager = await join(secretary, societyId, 'mgr@bank.test', 'manager');
  ids = { societyId, secretary, treasurer, chairman, resident, manager };
});

test('a Manager adding a vendor with bank details leaves them pending', async () => {
  const s = ids.societyId;
  const v = await addVendor(ids.manager, s, 'Shiv Security',
    { bank_name: ' HDFC Bank ', account_number: '5010 0123 4567', ifsc: 'hdfc0001234' });

  const row = await vendor(v);
  assert.deepEqual([row.bank_name, row.account_number, row.ifsc, row.bank_changed_at], [null, null, null, null]);
  const [c, ...rest] = await changes(v);
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...c, id: undefined }, {
    id: undefined, status: 'pending', bank_name: 'HDFC Bank', account_number: '501001234567', ifsc: 'HDFC0001234',
    requested_by: ids.manager, decided_by: null, reason: null,
  });

  // the committee hears about it, with a link to Expenses; the Manager and residents do not
  for (const user of [ids.secretary, ids.treasurer, ids.chairman]) {
    const [n, ...more] = await notesFor(user, c.id);
    assert.equal(more.length, 0);
    assert.equal(n.kind, 'vendor_bank');
    assert.equal(n.link, 'expenses');
    assert.match(n.title, /Shiv Security/);
    assert.match(n.body, /4567/);
  }
  assert.deepEqual(await notesFor(ids.manager, c.id), []);
  assert.deepEqual(await notesFor(ids.resident, c.id), []);

  // the Manager sees the change but cannot write it, approve it or stamp the vendor themselves
  assert.equal((await q(ids.manager, 'SELECT id FROM vendor_bank_changes WHERE vendor_id=$1', [v])).length, 1);
  assert.equal((await q(ids.resident, 'SELECT id FROM vendor_bank_changes WHERE vendor_id=$1', [v])).length, 0);
  await assert.rejects(q(ids.manager, `UPDATE vendor_bank_changes SET status='approved' WHERE id=$1`, [c.id]), /permission denied/);
  await assert.rejects(q(ids.manager, `INSERT INTO vendor_bank_changes (society_id, vendor_id, account_number, requested_by)
    VALUES ($1,$2,'999',$3)`, [s, v, ids.manager]), /permission denied/);
  await assert.rejects(decide(ids.manager, c.id, true), /Only the society committee/);
  await q(ids.manager, `UPDATE vendors SET bank_changed_at = now() - interval '1 year', bank_changed_by = $2 WHERE id=$1`,
    [v, ids.treasurer]);
  assert.deepEqual([(await vendor(v)).bank_changed_at, (await vendor(v)).bank_changed_by], [null, null]);

  // a direct write by the platform (no signed-in user) waits too
  const platform = (await db.query(`INSERT INTO vendors (society_id, name, phone, account_number) VALUES ($1,'Direct','1','123')
    RETURNING id`, [s])).rows[0].id;
  assert.equal((await vendor(platform)).account_number, null);
  assert.equal((await pending(platform)).length, 1);
  ids.v = v;
});

test('a committee member changing an account also needs another member', async () => {
  const v = ids.v;
  const [first] = await pending(v);
  assert.equal(await decide(ids.chairman, first.id, true), 'approved');
  let row = await vendor(v);
  assert.deepEqual([row.bank_name, row.account_number, row.ifsc, row.bank_changed_by], ['HDFC Bank', '501001234567', 'HDFC0001234', ids.manager]);
  assert.ok(row.bank_changed_at);
  await assert.rejects(decide(ids.secretary, first.id, true), /already approved/);
  // the Manager is told
  assert.match((await notesFor(ids.manager, first.id))[0].title, /approved/i);

  // the Treasurer edits the account: it waits; the vendor keeps the approved one
  await q(ids.treasurer, `UPDATE vendors SET account_number='777000111', ifsc='SBIN0000001' WHERE id=$1`, [v]);
  row = await vendor(v);
  assert.deepEqual([row.account_number, row.ifsc, row.bank_changed_by], ['501001234567', 'HDFC0001234', ids.manager]);
  const [mine] = await pending(v);
  assert.deepEqual([mine.bank_name, mine.account_number, mine.ifsc, mine.requested_by], ['HDFC Bank', '777000111', 'SBIN0000001', ids.treasurer]);
  assert.deepEqual(await notesFor(ids.treasurer, mine.id), []);
  assert.equal((await notesFor(ids.secretary, mine.id)).length, 1);

  await assert.rejects(decide(ids.treasurer, mine.id, true),
    /You asked for this change; another committee member must approve it/);
  await assert.rejects(decide(ids.treasurer, mine.id, false, 'Typo'),
    /You asked for this change; another committee member must approve it/);

  // a newer request replaces the waiting one
  await q(ids.manager, `UPDATE vendors SET account_number='888000222' WHERE id=$1`, [v]);
  const waiting = await pending(v);
  assert.equal(waiting.length, 1);
  assert.deepEqual([waiting[0].account_number, waiting[0].ifsc, waiting[0].requested_by], ['888000222', 'HDFC0001234', ids.manager]);
  assert.equal((await changes(v)).find((c) => c.id === mine.id).status, 'rejected');
  await assert.rejects(decide(ids.secretary, mine.id, true), /already rejected/);

  // the Treasurer asks again; the Secretary approves and the Treasurer is recorded as the one who changed it
  await q(ids.treasurer, `UPDATE vendors SET account_number='777000111', ifsc='SBIN0000001' WHERE id=$1`, [v]);
  const [again] = await pending(v);
  assert.equal(again.requested_by, ids.treasurer);
  assert.equal(await decide(ids.secretary, again.id, true), 'approved');
  row = await vendor(v);
  assert.deepEqual([row.bank_name, row.account_number, row.ifsc, row.bank_changed_by], ['HDFC Bank', '777000111', 'SBIN0000001', ids.treasurer]);
  assert.deepEqual(await pending(v), []);

  // removing the details is a change too
  await q(ids.secretary, 'UPDATE vendors SET bank_name=NULL, account_number=NULL, ifsc=NULL WHERE id=$1', [v]);
  assert.equal((await vendor(v)).account_number, '777000111');
  const [removal] = await pending(v);
  assert.deepEqual([removal.bank_name, removal.account_number, removal.ifsc], [null, null, null]);
  assert.equal(await decide(ids.treasurer, removal.id, true), 'approved');
  row = await vendor(v);
  assert.deepEqual([row.bank_name, row.account_number, row.ifsc, row.bank_changed_by], [null, null, null, ids.secretary]);
});

test('a rejected change leaves the old account and tells the requester why', async () => {
  const s = ids.societyId;
  const v = await addVendor(ids.secretary, s, 'Clean Co', { account_number: '1111', ifsc: 'ICIC0000001' });
  await decide(ids.treasurer, (await pending(v))[0].id, true);

  await q(ids.manager, `UPDATE vendors SET account_number='2222' WHERE id=$1`, [v]);
  const [c] = await pending(v);
  await assert.rejects(decide(ids.chairman, c.id, false), /reason/i);
  await assert.rejects(decide(ids.chairman, c.id, false, '   '), /reason/i);
  assert.equal(await decide(ids.chairman, c.id, false, 'Vendor did not confirm this account'), 'rejected');

  assert.equal((await vendor(v)).account_number, '1111');
  const [done] = await changes(v).then((all) => all.filter((x) => x.id === c.id));
  assert.deepEqual([done.status, done.decided_by, done.reason], ['rejected', ids.chairman, 'Vendor did not confirm this account']);
  const [n] = await notesFor(ids.manager, c.id).then((all) => all.filter((x) => /rejected/i.test(x.title)));
  assert.equal(n.kind, 'vendor_bank');
  assert.equal(n.link, 'expenses');
  assert.match(n.body, /Vendor did not confirm this account/);
});

test('name, phone and PAN edits are not held back', async () => {
  const s = ids.societyId;
  const v = await addVendor(ids.secretary, s, 'Lift Co', { bank_name: 'SBI', account_number: '3333', ifsc: 'SBIN0000009' });
  await decide(ids.treasurer, (await pending(v))[0].id, true);
  const before = await vendor(v);

  await q(ids.manager, `UPDATE vendors SET name='Lift Co Pvt Ltd', phone='9811111111', pan='abcpe1234f' WHERE id=$1`, [v]);
  // the app's form saves the bank fields as they are (blanks, spaces or lower case included)
  await q(ids.manager, `UPDATE vendors SET bank_name=' SBI', account_number='33 33', ifsc='sbin0000009' WHERE id=$1`, [v]);
  const row = await vendor(v);
  assert.deepEqual([row.name, row.phone, row.pan], ['Lift Co Pvt Ltd', '9811111111', 'ABCPE1234F']);
  assert.deepEqual([row.bank_name, row.account_number, row.ifsc, String(row.bank_changed_at)],
    [before.bank_name, before.account_number, before.ifsc, String(before.bank_changed_at)]);
  assert.deepEqual(await pending(v), []);

  // a vendor without bank details saved with blanks asks for nothing
  const plain = await addVendor(ids.manager, s, 'Plumber', { bank_name: '', account_number: ' ', ifsc: '' });
  await q(ids.manager, `UPDATE vendors SET phone='9822222222', account_number='' WHERE id=$1`, [plain]);
  assert.deepEqual(await changes(plain), []);
  assert.equal((await vendor(plain)).phone, '9822222222');
});

test('a society with one committee member is not stuck', async () => {
  const sec = await createUser(db, 'sec@solo.test');
  const s = await newSociety(sec, 'sec@solo.test', 'Solo Heights');
  const v = await addVendor(sec, s, 'Gardener', { account_number: '4444', ifsc: 'UTIB0000001' });
  assert.equal(await decide(sec, (await pending(v))[0].id, true), 'approved');
  assert.equal((await vendor(v)).account_number, '4444');
});

test('a bank change stays inside its own society', async () => {
  // this society: a vendor with an approved account and a waiting change
  const s = ids.societyId;
  const v = await addVendor(ids.secretary, s, 'Water Tanker', { account_number: '5555', ifsc: 'HDFC0000005' });
  await decide(ids.treasurer, (await pending(v))[0].id, true);
  await q(ids.manager, `UPDATE vendors SET account_number='6666' WHERE id=$1`, [v]);
  const changesBefore = await changes(v);
  const vendorBefore = await vendor(v);

  // another society's only committee member names this vendor in an insert that is skipped on conflict
  const secA = await createUser(db, 'sec@other.test');
  const a = await newSociety(secA, 'sec@other.test', 'Other Heights');
  await q(secA, `INSERT INTO vendors (id, society_id, name, phone, account_number, ifsc)
    VALUES ($1,$2,'Taken','1','9999999','EVIL0000001') ON CONFLICT (id) DO NOTHING`, [v, a]);
  assert.deepEqual(await changes(v), changesBefore);
  assert.deepEqual(await vendor(v), vendorBefore);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM vendor_bank_changes WHERE society_id=$1', [a])).rows[0].n, 0);

  // nobody outside the society's committee decides its change: not another society's committee, not the platform
  const [c] = await pending(v);
  await assert.rejects(decide(secA, c.id, true), /Only the society committee/);
  const admin = await createUser(db, 'admin@platform.test');
  await db.query('INSERT INTO platform_admins (user_id) VALUES ($1)', [admin]);
  await assert.rejects(decide(admin, c.id, true), /Only the society committee/);

  // a change can never name another society's vendor
  await assert.rejects(db.query(`INSERT INTO vendor_bank_changes (society_id, vendor_id, account_number, status)
    VALUES ($1,$2,'1','rejected')`, [a, v]), /foreign key/);
  assert.deepEqual(await vendor(v), vendorBefore);
  assert.deepEqual(await changes(v), changesBefore);
});

test('a bill cannot name another society\'s vendor', async () => {
  const secB = await createUser(db, 'sec@third.test');
  const b = await newSociety(secB, 'sec@third.test', 'Third Heights');
  const foreign = await addVendor(secB, b, 'Foreign Plumber');
  const own = await addVendor(ids.secretary, ids.societyId, 'Own Plumber');
  const bill = (vendorId) => q(ids.manager, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, invoice_number, invoice_date)
    VALUES ($1,$2,'repairs','Pipe repair',500,$3,'2026-11-02') RETURNING id`, [ids.societyId, vendorId, `INV-${vendorId ? vendorId.slice(0, 4) : 'none'}`]);
  await assert.rejects(bill(foreign), /Vendor not found/);
  assert.equal((await bill(own)).length, 1, 'its own vendor is fine');
  // moving an existing bill to another society's vendor is refused too
  const [{ id }] = await bill(null);
  await assert.rejects(q(ids.manager, 'UPDATE expenses SET vendor_id=$2 WHERE id=$1', [id, foreign]), /Vendor not found/);
});

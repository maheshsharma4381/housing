// 053 part C: a prior period adjustment. A mistake found after a year is locked is corrected in the first open year
// through Prior Period Items (5950) and balance-sheet ledgers, naming the locked year it corrects, and is decided by
// the committee like a journal (posted as adjustment.prior_period).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { setPlan, newSociety, join, lockYear } from './year-close-helpers.mjs';

let db;
let n = 0;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const propose = (user, s, corrects, date, reason, lines) =>
  val(user, 'SELECT public.propose_prior_period($1,$2,$3,$4,$5)', [s, corrects, date, reason, JSON.stringify(lines)]);
const decide = (user, proposal, approve = true, note = null) =>
  val(user, 'SELECT public.decide_adjustment($1,$2,$3)', [proposal, approve, note]);
const proposal = async (id) => (await db.query(
  `SELECT proposal_number, kind, status, entry_date::text AS entry_date, corrects_fy_end::text AS corrects_fy_end, reason, lines,
     journal_id
   FROM adjustment_proposals WHERE id=$1`, [id])).rows[0];
const journalsFor = async (id) => (await db.query(
  `SELECT id, entry_date::text AS entry_date, reference_event_type, narration FROM journal_entries WHERE reference_event_id=$1`,
  [id])).rows;
const PP = (amount, bank = '1000') => [{ code: '5950', amount }, { code: bank, amount: -amount }];

/** A Pro society: a Secretary, a Treasurer, a Manager and a resident on 101; FY 2024-25 locked unless `lock` is null. */
const society = async (name, { lock = '2025-03-31' } = {}) => {
  const tag = `p${++n}`;
  const secretary = await createUser(db, `sec@${tag}.test`, { fullName: `Secretary ${tag}` });
  const s = await newSociety(db, secretary, `sec@${tag}.test`, name);
  await setPlan(db, s, 'pro');
  const treasurer = await join(db, secretary, s, `tre@${tag}.test`, 'treasurer');
  const manager = await join(db, secretary, s, `mgr@${tag}.test`, 'manager');
  const resident = await join(db, secretary, s, `res@${tag}.test`, 'resident_owner', '101');
  await db.query(`UPDATE profiles SET full_name=$2 WHERE id=$1`, [manager, `Manager ${tag}`]);
  if (lock) await lockYear(db, s, lock);
  return { s, tag, secretary, treasurer, manager, resident };
};

before(async () => {
  db = await createDb();
});

test('a prior period item names a locked year, is dated in the first open year, and posts as adjustment.prior_period', async () => {
  const A = await society('Prior Heights');
  const r = await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Water bill of March 2025 was missed', PP(5000));
  assert.equal(r.proposal_number, 'AP-0001');
  assert.deepEqual(await proposal(r.id), {
    proposal_number: 'AP-0001', kind: 'prior_period', status: 'pending', entry_date: '2025-06-01', corrects_fy_end: '2025-03-31',
    reason: 'Water bill of March 2025 was missed', lines: PP(5000), journal_id: null,
  });

  // the ledger is made on first use, a system ledger under expenses
  const [ledger] = (await db.query(
    `SELECT a.name, a.type, a.is_system, account_group_key(a.group_id) AS grp FROM accounts a WHERE a.society_id=$1 AND a.code='5950'`,
    [A.s])).rows;
  assert.deepEqual(ledger, { name: 'Prior Period Items', type: 'expense', is_system: true, grp: 'expenses' });

  const [log] = (await db.query(
    `SELECT user_id, new_value FROM audit_logs WHERE society_id=$1 AND action='adjustment.proposed' AND entity_id=$2`,
    [A.s, r.id])).rows;
  assert.deepEqual([log.user_id, log.new_value.number, log.new_value.corrects_fy_end, log.new_value.reason],
    [A.manager, 'AP-0001', '2025-03-31', 'Water bill of March 2025 was missed']);

  // the committee sees it in the inbox with its own label
  const inbox = await val(A.treasurer, 'SELECT public.committee_inbox($1)', [A.s]);
  const item = inbox.items.find((i) => i.id === r.id);
  assert.deepEqual([item.kind, item.title, item.subtitle, Number(item.amount)],
    ['adjustment', 'AP-0001 · Prior period item', 'Water bill of March 2025 was missed', 5000]);

  const d = await decide(A.treasurer, r.id);
  assert.equal(d.status, 'approved');
  const [j] = await journalsFor(r.id);
  assert.deepEqual([j.id, j.entry_date, j.reference_event_type], [d.journal_id, '2025-06-01', 'adjustment.prior_period']);
  assert.equal(j.narration, `AP-0001 (Manager ${A.tag}): Prior period item for FY 2024-25: Water bill of March 2025 was missed`);
  assert.equal((await proposal(r.id)).journal_id, d.journal_id);

  const [note] = (await db.query(`SELECT title FROM notifications WHERE user_id=$1 AND kind='adjustment_result'`, [A.manager])).rows;
  assert.equal(note.title, 'Approved: AP-0001 · Prior period item');

  const ie = await q(A.treasurer, `SELECT code, name, current::numeric AS current FROM public.income_expenditure_compare($1,'2025-04-01','2026-03-31')`, [A.s]);
  const line = ie.find((x) => x.code === '5950');
  assert.deepEqual([line.name, Number(line.current)], ['Prior Period Items', 5000]);
});

test('its lines are Prior Period Items and balance-sheet ledgers only', async () => {
  const A = await society('Lines Heights');
  const only = /A prior period item uses Prior Period Items and balance-sheet ledgers only/;
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Repairs missed last year',
    [{ code: '5950', amount: 2000 }, { code: '5000', amount: -2000 }]), only);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Reserve fix for last year',
    [{ code: '1000', amount: 2000 }, { code: '3200', amount: -2000 }]), only);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Income missed last year',
    [{ code: '5950', amount: -2000 }, { code: '4200', amount: 2000 }]), only);
  // the usual line checks still run
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Unbalanced lines here',
    [{ code: '5950', amount: 2000 }, { code: '1000', amount: -1000 }]), /Debits and credits must be equal/);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Member dues touched',
    [{ code: '5950', amount: 2000 }, { code: '1200', amount: -2000 }]), /kept by its own register/);
  // a credit to Prior Period Items (income missed) against a balance-sheet ledger is fine, as are several lines
  const r = await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Interest missed last year',
    [{ code: '1000', amount: 3000 }, { code: '5950', amount: -2500 }, { code: '3200', amount: -500 }]);
  assert.equal((await proposal(r.id)).kind, 'prior_period');
  assert.equal(Number((await db.query(`SELECT count(*) FROM adjustment_proposals WHERE society_id=$1`, [A.s])).rows[0].count), 1);
});

test('refused with no lock, for an unlocked year, or dated outside the first open year', async () => {
  const N = await society('Unlocked Heights', { lock: null });
  await assert.rejects(propose(N.manager, N.s, '2025-03-31', '2025-06-01', 'Nothing locked yet', PP(100)),
    /No year is locked yet — use a normal adjustment/);

  const A = await society('Dates Heights');
  const year = /Choose the locked year this corrects/;
  await assert.rejects(propose(A.manager, A.s, '2026-03-31', '2025-06-01', 'Not locked year', PP(100)), year);
  await assert.rejects(propose(A.manager, A.s, '2025-03-30', '2025-06-01', 'Not a 31 March', PP(100)), year);
  await assert.rejects(propose(A.manager, A.s, null, '2025-06-01', 'No year chosen', PP(100)), year);
  const open = /Date it in FY 2025-26, the first open year/;
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-03-31', 'Dated in the locked year', PP(100)), open);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2026-04-01', 'Dated in a later year', PP(100)), open);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', null, 'No date given', PP(100)), open);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Gap', PP(100)),
    /Explain the adjustment \(at least a few words\)/);
  await assert.rejects(propose(A.resident, A.s, '2025-03-31', '2025-06-01', 'A resident tries', PP(100)),
    /Only the committee or the society's CA can propose adjustments/);
  // an earlier locked year is fine (the lock covers it)
  const r = await propose(A.manager, A.s, '2024-03-31', '2025-04-01', 'Two years back', PP(100));
  assert.equal((await proposal(r.id)).corrects_fy_end, '2024-03-31');

  // the first open year is the current one: a future date is refused
  const C = await society('Future Heights', { lock: '2026-03-31' });
  const tomorrow = (await db.query(`SELECT (public.ist_today() + 1)::text AS d`)).rows[0].d;
  await assert.rejects(propose(C.manager, C.s, '2026-03-31', tomorrow, 'Dated tomorrow', PP(100)),
    /Date it in FY 2026-27, the first open year/);
  const today = (await db.query(`SELECT public.ist_today()::text AS d`)).rows[0].d;
  if (today >= '2026-04-01') {
    const ok = await propose(C.manager, C.s, '2026-03-31', today, 'Dated today', PP(100));
    assert.equal((await proposal(ok.id)).entry_date, today);
  }
});

test('a plain journal cannot use Prior Period Items', async () => {
  const A = await society('Plain Heights');
  await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Makes the ledger exist', PP(100));
  const plain = (lines) => val(A.manager, 'SELECT public.propose_adjustment($1,$2,$3,$4)',
    [A.s, '2025-06-01', 'A plain reclass', JSON.stringify(lines)]);
  await assert.rejects(plain([{ code: '5950', amount: 100 }, { code: '1000', amount: -100 }]),
    /Prior Period Items is used only by a prior period adjustment/);
  await assert.rejects(plain([{ code: '5900', amount: 100 }, { code: '5950', amount: -100 }]),
    /Prior Period Items is used only by a prior period adjustment/);
  // a society that never made the ledger gets the same answer
  const B = await society('Plain Two Heights');
  await assert.rejects(val(B.manager, 'SELECT public.propose_adjustment($1,$2,$3,$4)',
    [B.s, '2025-06-01', 'A plain reclass', JSON.stringify(PP(100))]), /Prior Period Items is used only by a prior period adjustment/);
  // other ledgers are as before
  const ok = await plain([{ code: '5900', amount: 100 }, { code: '5000', amount: -100 }]);
  assert.equal((await proposal(ok.id)).kind, 'journal');
});

test('the proposer and a Manager cannot approve it', async () => {
  const A = await society('Checker Heights');
  const m = await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Manager found a missed bill', PP(700));
  await assert.rejects(decide(A.manager, m.id), /Only the society committee can approve adjustments/);
  const t = await propose(A.treasurer, A.s, '2025-03-31', '2025-07-01', 'Treasurer found a missed bill', PP(800));
  await assert.rejects(decide(A.treasurer, t.id), /You proposed this adjustment; another committee member must decide/);
  // the treasurer does not see their own in the inbox; the Secretary does
  const mine = await val(A.treasurer, 'SELECT public.committee_inbox($1)', [A.s]);
  assert.deepEqual(mine.items.filter((i) => i.kind === 'adjustment').map((i) => i.id), [m.id]);
  assert.equal((await decide(A.secretary, t.id)).status, 'approved');
  assert.equal((await decide(A.secretary, m.id, false, 'Attach the bill')).status, 'rejected');
  const [note] = (await db.query(`SELECT title, body FROM notifications WHERE user_id=$1 AND kind='adjustment_result'`, [A.manager])).rows;
  assert.deepEqual(note, { title: 'Rejected: AP-0001 · Prior period item', body: 'Attach the bill' });
  assert.deepEqual(await journalsFor(m.id), []);
  assert.equal((await journalsFor(t.id))[0].reference_event_type, 'adjustment.prior_period');
});

test('a waiting prior period item whose year gets locked cannot post into it', async () => {
  const A = await society('Waiting Heights');
  const r = await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Missed bill found late', PP(900));
  await lockYear(db, A.s, '2026-03-31');
  await assert.rejects(decide(A.treasurer, r.id), /locked after audit/);
  assert.deepEqual(await journalsFor(r.id), []);
  assert.equal((await proposal(r.id)).status, 'pending');
  // it can still be sent back
  assert.equal((await decide(A.treasurer, r.id, false, 'Year is locked now')).status, 'rejected');
});

test('a waiting prior period item keeps "No decision pending" Open', async () => {
  const A = await society('Pending Heights');
  await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Missed bill found late', PP(900));
  const c = await val(A.treasurer, 'SELECT public.year_end_checklist($1,$2)', [A.s, '2026-03-31']);
  const decisions = c.items.find((i) => i.key === 'decisions');
  assert.deepEqual([decisions.state, decisions.count], ['open', 1]);
});

// Review fixes
test('a society that already has a ledger named Prior Period Items gets 5950 as "Prior Period Items (Sahvaas)"', async () => {
  const A = await society('Named Heights');
  const group = (await db.query(`SELECT id FROM account_groups WHERE society_id=$1 AND system_key='expenses'`, [A.s])).rows[0].id;
  const own = await val(A.manager, `SELECT public.create_ledger($1,$2,'Prior Period Items')`, [A.s, group]);
  const r = await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Missed bill found late', PP(300));
  assert.equal((await proposal(r.id)).kind, 'prior_period');
  const ledgers = (await db.query(`SELECT code, name, is_system FROM accounts WHERE society_id=$1 AND code IN ($2,'5950') ORDER BY is_system`,
    [A.s, own])).rows;
  assert.deepEqual(ledgers, [
    { code: own, name: 'Prior Period Items', is_system: false },
    { code: '5950', name: 'Prior Period Items (Sahvaas)', is_system: true },
  ]);
  // made once: a second proposal leaves it as it is
  await propose(A.manager, A.s, '2025-03-31', '2025-07-01', 'Another missed bill', PP(200));
  assert.equal(Number((await db.query(`SELECT count(*) FROM accounts WHERE society_id=$1 AND code='5950'`, [A.s])).rows[0].count), 1);
});

test('a bill type cannot point to Prior Period Items', async () => {
  const A = await society('Bill Type Heights');
  await propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Makes the ledger exist', PP(100));
  await assert.rejects(val(A.manager, 'SELECT public.set_bill_type($1,$2,$3,$4,$5)', [A.s, 'repairs', 'Repairs', '5950', 'contract']),
    /Prior Period Items is only for prior period corrections\./);
  assert.equal(await val(A.manager, 'SELECT public.set_bill_type($1,$2,$3,$4,$5)', [A.s, 'repairs', 'Repairs', '5900', 'contract']),
    'repairs');
});

test('refused on or before an approved books import\'s cut-off', async () => {
  const A = await society('Import Heights');
  await db.query(`INSERT INTO book_imports (society_id, status, as_of, fy_start) VALUES ($1,'approved','2025-09-30','2025-04-01')`, [A.s]);
  const cutOff = /The books up to 30 Sep 2025 came from the import: date this entry after 30 Sep 2025, or correct the imported voucher/;
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-06-01', 'Missed bill found late', PP(100)), cutOff);
  await assert.rejects(propose(A.manager, A.s, '2025-03-31', '2025-09-30', 'Missed bill found late', PP(100)), cutOff);
  assert.equal(Number((await db.query(`SELECT count(*) FROM adjustment_proposals WHERE society_id=$1`, [A.s])).rows[0].count), 0);
  const r = await propose(A.manager, A.s, '2025-03-31', '2025-10-01', 'Missed bill found late', PP(100));
  assert.equal((await decide(A.treasurer, r.id)).status, 'approved');
  assert.equal((await journalsFor(r.id))[0].entry_date, '2025-10-01');
});

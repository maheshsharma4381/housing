// 053 part B: Audit complete (the society's auditor, or the Secretary when there is none) creates the year-lock
// proposal; another committee member approves it, the checklist is checked again, and the lock carries the audit
// report, the auditor, the audit date and the let-gos. Storage for <society>/audit/ and <society>/tds-returns/.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { setPlan, newSociety, join, grantPro, letGoAll, lockYear, markAuditComplete } from './year-close-helpers.mjs';

const FY = '2026-03-31';
let db;
let n = 0;

const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const checklist = (user, s) => val(user, 'SELECT public.year_end_checklist($1,$2)', [s, FY]);
const mark = (user, s, opts) => markAuditComplete(db, user, s, FY, opts);
const decide = (user, proposal, approve = true, note = null) =>
  val(user, 'SELECT public.decide_adjustment($1,$2,$3)', [proposal, approve, note]);
const audits = async (s) => (await db.query(
  `SELECT id, status, marked_as, marked_by, auditor_name, audit_date::text AS audit_date, report_path, proposal_id, let_goes
   FROM year_audits WHERE society_id=$1 ORDER BY marked_at, id`, [s])).rows;
const locks = async (s) => (await db.query(
  `SELECT locked_by, note, audit_id, auditor_name, audit_date::text AS audit_date, report_path, let_goes, self_approved
   FROM financial_year_locks WHERE society_id=$1`, [s])).rows;
const proposals = async (s) => (await db.query(
  `SELECT id, proposal_number, kind, status, entry_date::text AS entry_date, reason, lines, proposed_by
   FROM adjustment_proposals WHERE society_id=$1 ORDER BY proposal_number`, [s])).rows;
const notes = async (user, kind) => (await db.query(
  'SELECT title, body FROM notifications WHERE user_id=$1 AND kind=$2 ORDER BY created_at', [user, kind])).rows;
const logs = async (s, action) => (await db.query(
  'SELECT user_id, entity_id, new_value FROM audit_logs WHERE society_id=$1 AND action=$2 ORDER BY "timestamp"', [s, action])).rows;
const inbox = (user, s) => val(user, 'SELECT public.committee_inbox($1)', [s]);

/** A Pro society: a Secretary, a Treasurer (unless `sole`), flats 101 / 102 and a resident on 101. */
const society = async (name, { sole = false } = {}) => {
  const tag = `s${++n}`;
  const secretary = await createUser(db, `sec@${tag}.test`, { fullName: `Secretary ${tag}` });
  const s = await newSociety(db, secretary, `sec@${tag}.test`, name);
  await setPlan(db, s, 'pro');
  const treasurer = sole ? null : await join(db, secretary, s, `tre@${tag}.test`, 'treasurer');
  const resident = await join(db, secretary, s, `res@${tag}.test`, 'resident_owner', '101');
  const u101 = (await db.query(`SELECT id FROM units WHERE society_id=$1 AND unit_number='101'`, [s])).rows[0].id;
  return { s, tag, secretary, treasurer, resident, u101 };
};

before(async () => {
  db = await createDb();
});

test('no auditor: the Secretary marks, the treasurer approves, the year locks with the audit on record', async () => {
  const A = await society('Lock Heights');
  assert.deepEqual(await letGoAll(db, A.secretary, A.s, FY), ['bank']); // a Pro society that never imported a statement
  const r = await mark(A.secretary, A.s, { auditorName: '  CA Priya Iyer ', auditDate: '2026-09-12' });
  assert.equal(r.proposal_number, 'AP-0001');

  const [p] = await proposals(A.s);
  assert.deepEqual(p, {
    id: r.proposal_id, proposal_number: 'AP-0001', kind: 'year_lock', status: 'pending', entry_date: FY,
    reason: 'Audit complete for FY 2025-26 — CA Priya Iyer, audited on 12 Sep 2026', lines: [], proposed_by: A.secretary,
  });
  const [a] = await audits(A.s);
  assert.deepEqual([a.id, a.status, a.marked_as, a.marked_by, a.auditor_name, a.audit_date, a.report_path, a.proposal_id],
    [r.audit_id, 'waiting', 'secretary', A.secretary, 'CA Priya Iyer', '2026-09-12', `${A.s}/audit/report.pdf`, r.proposal_id]);
  assert.deepEqual(a.let_goes.map((l) => [l.item, l.reason, l.by]), [['bank', 'Checked outside Sahvaas for the test', `Secretary ${A.tag}`]]);
  assert.ok(a.let_goes[0].at);

  // the committee hears it (not the Secretary who marked); the trail has it
  const [ask] = await notes(A.treasurer, 'approval_needed');
  assert.match(ask.body, /^Audit complete for FY 2025-26/);
  assert.deepEqual(await notes(A.secretary, 'approval_needed'), []);
  const [log] = await logs(A.s, 'year_end.audit_complete');
  assert.deepEqual([log.user_id, log.entity_id, log.new_value.marked_as, log.new_value.proposal, log.new_value.report_path],
    [A.secretary, r.audit_id, 'secretary', 'AP-0001', `${A.s}/audit/report.pdf`]);

  let c = await checklist(A.treasurer, A.s);
  assert.deepEqual([c.audit.id, c.audit.status, c.audit.marked_as, c.audit.marked_by, c.audit.proposal_number, c.audit.audit_date],
    [r.audit_id, 'waiting', 'secretary', `Secretary ${A.tag}`, 'AP-0001', '2026-09-12']);
  assert.equal(c.audit.proposal_id, r.proposal_id);
  assert.equal(c.lock, null);
  // two committee members: nobody approves their own lock
  assert.equal(c.can.self_approve_lock, false);
  assert.equal((await checklist(A.secretary, A.s)).can.self_approve_lock, false);

  // whoever marked never approves (two committee members)
  await assert.rejects(decide(A.secretary, r.proposal_id), /another committee member must decide/);
  assert.equal((await decide(A.treasurer, r.proposal_id)).status, 'approved');

  const [lock] = await locks(A.s);
  assert.deepEqual([lock.locked_by, lock.audit_id, lock.auditor_name, lock.audit_date, lock.report_path],
    [A.secretary, r.audit_id, 'CA Priya Iyer', '2026-09-12', `${A.s}/audit/report.pdf`]);
  assert.equal(lock.note, p.reason);
  assert.equal(lock.self_approved, false);
  assert.deepEqual(lock.let_goes.map((l) => l.item), ['bank']);
  assert.equal((await audits(A.s))[0].status, 'locked');
  assert.deepEqual((await notes(A.secretary, 'adjustment_result')).map((x) => x.title), ['Approved: Lock the books up to 31 Mar 2026']);
  const [locked] = await logs(A.s, 'books.year_locked');
  assert.deepEqual([locked.new_value.audit_id, locked.new_value.self_approved], [r.audit_id, false]);

  c = await checklist(A.secretary, A.s);
  assert.equal(c.locked, true);
  assert.equal(c.audit.status, 'locked');
  assert.deepEqual([c.lock.auditor_name, c.lock.audit_date, c.lock.report_path, c.lock.let_goes.length, c.lock.self_approved],
    ['CA Priya Iyer', '2026-09-12', `${A.s}/audit/report.pdf`, 1, false]);
  assert.ok(c.lock.locked_at);
  await assert.rejects(mark(A.secretary, A.s), /FY 2025-26 is already locked/);
});

test('an active auditor marks from the CA portal; the Secretary cannot; an expired or revoked grant hands it back', async () => {
  const B = await society('Audit Heights');
  const auditor = await createUser(db, 'aud@audit.test', { fullName: 'CA Priya Iyer' });
  await grantPro(db, B.s, auditor, 'auditor', ['view_expenses']);
  await letGoAll(db, B.secretary, B.s, FY);
  assert.equal((await checklist(B.secretary, B.s)).can.mark, false);
  assert.equal((await checklist(auditor, B.s)).can.mark, true);
  await assert.rejects(mark(B.secretary, B.s), /The society's auditor marks the audit complete in the CA portal/);
  await assert.rejects(mark(B.treasurer, B.s), /auditor marks the audit complete in the CA portal/);

  const r = await mark(auditor, B.s);
  assert.equal((await audits(B.s))[0].marked_as, 'auditor');
  // the whole committee hears it; the auditor is not on the committee and cannot decide
  assert.equal((await notes(B.secretary, 'approval_needed')).length, 1);
  assert.equal((await notes(B.treasurer, 'approval_needed')).length, 1);
  await assert.rejects(decide(auditor, r.proposal_id), /Only the society committee can approve adjustments/);
  await decide(B.secretary, r.proposal_id);
  assert.equal((await locks(B.s)).length, 1);
  // the auditor hears the result outside the society (not a member)
  assert.deepEqual((await notes(auditor, 'adjustment_result')).map((x) => x.title), ['Approved: Lock the books up to 31 Mar 2026']);

  // an expired grant does not count: the Secretary marks (a Treasurer is not the Secretary)
  const C = await society('Expired Heights');
  const old = await createUser(db, 'aud@expired.test');
  const grant = await grantPro(db, C.s, old, 'auditor', ['view_expenses'], { expiresAt: new Date(Date.now() - 86400000).toISOString() });
  await letGoAll(db, C.secretary, C.s, FY);
  assert.equal((await checklist(C.secretary, C.s)).can.mark, true);
  await assert.rejects(mark(C.treasurer, C.s), /Only the Secretary can mark the audit complete/);
  await assert.rejects(mark(old, C.s), /Only the Secretary can mark the audit complete/);
  const rc = await mark(C.secretary, C.s);
  await decide(C.treasurer, rc.proposal_id, false, 'The report is not signed');

  // the grant renewed: the auditor marks again, not the Secretary
  await db.query('UPDATE society_professional_access SET expires_at = NULL WHERE id = $1', [grant]);
  assert.equal((await checklist(C.secretary, C.s)).can.mark, false);
  await assert.rejects(mark(C.secretary, C.s), /auditor marks the audit complete/);

  // revoked: back to the Secretary
  await db.query(`UPDATE society_professional_access SET status = 'revoked', revoked_at = now() WHERE id = $1`, [grant]);
  assert.equal((await checklist(C.secretary, C.s)).can.mark, true);
  await mark(C.secretary, C.s);
  assert.deepEqual((await audits(C.s)).map((a) => [a.status, a.marked_as]), [['rejected', 'secretary'], ['waiting', 'secretary']]);
});

test('refused while an item is Open, before the year ends, without a report, or with another society\'s report', async () => {
  const D = await society('Open Heights');
  const other = await society('Elsewhere Heights');
  // a payment waiting to be verified, dated in the year
  await db.query(`INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method, transaction_reference_utr,
    payment_date) VALUES ($1,$2,$3,'PAY-T1',1000,'upi','123456789011','2026-02-10')`, [D.s, D.u101, D.resident]);
  await assert.rejects(mark(D.secretary, D.s), /Finish the year-end checklist first: Payments verified, Bank reconciled$/);

  // the year that has not ended, or not a 31 March
  const thisYear = (await db.query('SELECT public.fy_end_of(public.ist_today())::text AS d')).rows[0].d;
  await assert.rejects(markAuditComplete(db, D.secretary, D.s, thisYear), /Only a financial year that has ended \(31 March\) can be marked/);
  await assert.rejects(markAuditComplete(db, D.secretary, D.s, '2026-03-30'), /has ended \(31 March\)/);
  await assert.rejects(mark(D.resident, D.s), /Only the Secretary can mark the audit complete/);

  assert.deepEqual(await letGoAll(db, D.secretary, D.s, FY), ['payments', 'bank']);
  for (const reportPath of ['', `${other.s}/audit/r.pdf`, `${D.s}/expenses/r.pdf`, `${D.s}/audit/`, `${D.s}/audit/../bills/r.pdf`]) {
    await assert.rejects(mark(D.secretary, D.s, { reportPath }), /Attach the audit report/, reportPath);
  }
  // a path in the right folder but no file uploaded there
  await assert.rejects(mark(D.secretary, D.s, { reportPath: `${D.s}/audit/missing.pdf`, upload: false }),
    /^error: Upload the audit report first.$/);
  await assert.rejects(mark(D.secretary, D.s, { auditorName: ' CA ' }), /Enter the auditor's name/);
  await assert.rejects(mark(D.secretary, D.s, { auditorName: 'x'.repeat(121) }), /Enter the auditor's name/);
  await assert.rejects(mark(D.secretary, D.s, { auditDate: FY }), /The audit date must be after 31 Mar 2026 and not in the future/);
  const later = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  await assert.rejects(mark(D.secretary, D.s, { auditDate: later }), /must be after 31 Mar 2026 and not in the future/);
  assert.deepEqual(await audits(D.s), []);
  assert.deepEqual(await proposals(D.s), []);

  // the checklist clear and everything given: marked; a second mark waits on the first
  await mark(D.secretary, D.s);
  await assert.rejects(mark(D.secretary, D.s), /The audit for FY 2025-26 is already waiting for the committee/);
});

test('a sole Secretary (one approver, no auditor) marks and approves the lock; it is recorded as self-approved', async () => {
  const E = await society('Solo Heights', { sole: true });
  await letGoAll(db, E.secretary, E.s, FY);
  // the app shows them Approve on their own lock
  assert.equal((await checklist(E.secretary, E.s)).can.self_approve_lock, true);
  const r = await mark(E.secretary, E.s);
  // their own lock waits on them
  assert.ok((await inbox(E.secretary, E.s)).items.some((i) => i.kind === 'adjustment' && i.id === r.proposal_id));
  assert.equal((await decide(E.secretary, r.proposal_id)).status, 'approved');
  assert.equal((await locks(E.s)).length, 1);
  assert.equal((await audits(E.s))[0].status, 'locked');
  const [self] = await logs(E.s, 'adjustment.self_approved');
  assert.equal(self.user_id, E.secretary);
  assert.equal((await logs(E.s, 'adjustment.approved')).length, 0);
  assert.equal((await logs(E.s, 'books.year_locked'))[0].new_value.self_approved, true);
  // the lock record says so (Locked years: self-approved)
  assert.equal((await locks(E.s))[0].self_approved, true);
  assert.equal((await checklist(E.secretary, E.s)).lock.self_approved, true);

  // once a second committee member joins, whoever marked can no longer approve
  const F = await society('Duo Heights', { sole: true });
  await letGoAll(db, F.secretary, F.s, FY);
  const rf = await mark(F.secretary, F.s);
  assert.ok((await inbox(F.secretary, F.s)).items.some((i) => i.id === rf.proposal_id));
  const treasurer = await join(db, F.secretary, F.s, `tre@${F.tag}.test`, 'treasurer');
  assert.ok(!(await inbox(F.secretary, F.s)).items.some((i) => i.id === rf.proposal_id));
  await assert.rejects(decide(F.secretary, rf.proposal_id), /another committee member must decide/);
  await decide(treasurer, rf.proposal_id);
  assert.equal((await locks(F.s)).length, 1);

  // with an auditor, the sole Secretary approves the auditor's mark (no self-approval)
  const G = await society('Solo Audit Heights', { sole: true });
  const auditor = await createUser(db, 'aud@solo.test');
  await grantPro(db, G.s, auditor, 'auditor', ['view_expenses']);
  await letGoAll(db, G.secretary, G.s, FY);
  assert.equal((await checklist(G.secretary, G.s)).can.self_approve_lock, false);
  const rg = await mark(auditor, G.s);
  await decide(G.secretary, rg.proposal_id);
  assert.equal((await logs(G.s, 'adjustment.approved')).length, 1);
  assert.equal((await logs(G.s, 'books.year_locked'))[0].new_value.self_approved, false);
});

test('a direct lock_financial_year without Audit complete is refused', async () => {
  const H = await society('Direct Heights');
  const lock = (user) => q(user, `SELECT public.lock_financial_year($1,$2,'Audited')`, [H.s, FY]);
  await assert.rejects(lock(H.secretary), /Mark the audit complete for FY 2025-26 first/);
  await assert.rejects(lock(H.resident), /Only the committee or the society's CA can propose a year lock/);

  // a year-lock proposal from before 053 (no audit) cannot be approved; it can still be rejected
  const old = (await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'AP-0001','year_lock',$2,'Lock the books up to 31 Mar 2026','[]',$3) RETURNING id`, [H.s, FY, H.secretary])).rows[0].id;
  await assert.rejects(decide(H.treasurer, old),
    /^error: This lock was proposed before Audit complete — reject it, then mark the audit complete\.$/);
  // the Audit & Year Close screen shows it waiting
  assert.deepEqual((await checklist(H.secretary, H.s)).legacy_lock, { id: old, proposal_number: 'AP-0001' });
  await letGoAll(db, H.secretary, H.s, FY);
  // while it waits, the audit cannot be marked
  await assert.rejects(mark(H.secretary, H.s), /A lock for this year is already waiting for the committee.$/);
  await decide(H.treasurer, old, false, 'Goes through Audit complete now');
  assert.equal((await checklist(H.secretary, H.s)).legacy_lock, null);

  const r = await mark(H.secretary, H.s);
  assert.equal(r.proposal_number, 'AP-0002');
  await assert.rejects(lock(H.secretary), /A lock for this year is already waiting for the committee/);
  await decide(H.treasurer, r.proposal_id);
  await assert.rejects(lock(H.secretary), /This year is already locked/);
  assert.equal((await proposals(H.s)).length, 2); // it never proposed anything
});

test('something reopens after marking: approval refused, nothing locked', async () => {
  const K = await society('Reopen Heights');
  await letGoAll(db, K.secretary, K.s, FY);
  const r = await mark(K.secretary, K.s);

  // a member submits a payment dated in the year
  const pay = (await val(K.resident, 'SELECT public.submit_payment($1,$2,$3,$4,$5::jsonb)',
    [K.u101, 'upi', 1000, '2026-02-10', JSON.stringify({ reference: '123456789012' })])).payment_id;
  await assert.rejects(decide(K.treasurer, r.proposal_id), /The year-end checklist has open items again: Payments verified$/);
  assert.deepEqual(await locks(K.s), []);
  assert.equal((await audits(K.s))[0].status, 'waiting');
  assert.equal((await proposals(K.s))[0].status, 'pending');

  // the payment is decided; then the Secretary withdraws the bank let-go
  await q(K.treasurer, 'SELECT public.verify_payment($1, false, $2)', [pay, 'Not received in the bank']);
  const bank = (await checklist(K.secretary, K.s)).items.find((i) => i.key === 'bank');
  await q(K.secretary, 'SELECT public.withdraw_let_go($1)', [bank.let_go.id]);
  await assert.rejects(decide(K.treasurer, r.proposal_id), /open items again: Bank reconciled$/);
  assert.deepEqual(await locks(K.s), []);

  // let go again with a new reason: the lock carries the let-go active at approval
  await q(K.secretary, 'SELECT public.let_go_year_end_item($1,$2,$3,$4)', [K.s, FY, 'bank', 'Bank certificate seen by the auditor']);
  await decide(K.treasurer, r.proposal_id);
  assert.deepEqual((await locks(K.s))[0].let_goes.map((l) => [l.item, l.reason]), [['bank', 'Bank certificate seen by the auditor']]);
  assert.equal((await audits(K.s))[0].let_goes[0].reason, 'Checked outside Sahvaas for the test'); // the snapshot at marking
});

test('rejected or withdrawn: the audit can be marked again', async () => {
  const L = await society('Again Heights');
  await letGoAll(db, L.secretary, L.s, FY);
  const r1 = await mark(L.secretary, L.s);
  await decide(L.treasurer, r1.proposal_id, false, 'The report is not signed');
  assert.deepEqual((await notes(L.secretary, 'adjustment_result')).map((x) => x.title), ['Rejected: Lock the books up to 31 Mar 2026']);
  const r2 = await mark(L.secretary, L.s, { reportPath: `${L.s}/audit/signed.pdf` });
  assert.equal(r2.proposal_number, 'AP-0002');
  await q(L.secretary, 'SELECT public.withdraw_adjustment($1)', [r2.proposal_id]);
  const r3 = await mark(L.secretary, L.s);
  assert.deepEqual((await audits(L.s)).map((a) => [a.id, a.status]),
    [[r1.audit_id, 'rejected'], [r2.audit_id, 'withdrawn'], [r3.audit_id, 'waiting']]);
  const c = await checklist(L.treasurer, L.s);
  assert.deepEqual([c.audit.id, c.audit.status, c.audit.proposal_number], [r3.audit_id, 'waiting', 'AP-0003']);
  assert.equal(c.locked, false);
  assert.deepEqual(await locks(L.s), []);
});

test('the committee inbox shows the audit report as the lock\'s attachment', async () => {
  const M = await society('Inbox Heights');
  await letGoAll(db, M.secretary, M.s, FY);
  const report = `${M.s}/audit/signed-report.pdf`;
  const r = await mark(M.secretary, M.s, { reportPath: report, auditDate: '2026-09-12' });
  const item = (await inbox(M.treasurer, M.s)).items.find((i) => i.id === r.proposal_id);
  assert.deepEqual([item.kind, item.title, item.subtitle, item.attachment, item.made_by],
    ['adjustment', 'Lock the books up to 31 Mar 2026', 'Audit complete for FY 2025-26 — CA Priya Iyer, audited on 12 Sep 2026',
      report, `Secretary ${M.tag}`]);
  // the Secretary who marked does not see it waiting on them
  assert.ok(!(await inbox(M.secretary, M.s)).items.some((i) => i.id === r.proposal_id));
  // any other adjustment still has no attachment
  await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'AP-0900','journal','2026-05-01','Reclass garden','[]',$2)`, [M.s, M.secretary]);
  assert.equal((await inbox(M.treasurer, M.s)).items.find((i) => i.title === 'AP-0900 · Adjustment').attachment, null);
});

test('storage: the auditor uploads only into <society>/audit/; a marked report is readable by committee and auditor', async () => {
  const S = await society('Storage Heights');
  const other = await society('Faraway Heights');
  const auditor = await createUser(db, 'aud@storage.test');
  await grantPro(db, S.s, auditor, 'auditor', ['view_expenses']);
  const ca = await createUser(db, 'ca@storage.test');
  await grantPro(db, S.s, ca, 'ca', ['view_reports', 'manage_accounts']);
  const reader = await createUser(db, 'reader@storage.test'); // a CA who only reads the reports
  await grantPro(db, S.s, reader, 'ca', ['view_reports']);
  const manager = await join(db, S.secretary, S.s, `mgr@${S.tag}.test`, 'manager');

  const put = (user, name) => q(user, `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('society-files',$1,$2)`, [name, user]);
  const del = async (user, name) => (await asUser(db, user, (tx) => tx.query(
    `DELETE FROM storage.objects WHERE bucket_id='society-files' AND name=$1`, [name]))).affectedRows;
  const rename = async (user, name) => (await asUser(db, user, (tx) => tx.query(
    `UPDATE storage.objects SET name = name || '.old' WHERE bucket_id='society-files' AND name=$1`, [name]))).affectedRows;
  const exists = async (name) => (await db.query(`SELECT 1 FROM storage.objects WHERE name=$1`, [name])).rows.length;
  const sees = async (user, name) => (await q(user,
    `SELECT name FROM storage.objects WHERE bucket_id='society-files' AND name=$1`, [name])).length;

  const report = `${S.s}/audit/r.pdf`;
  await put(auditor, report);
  for (const name of [`${S.s}/expenses/r.pdf`, `${other.s}/audit/r.pdf`, `${S.s}/r.pdf`]) {
    await assert.rejects(put(auditor, name), /row-level security/, name);
  }
  // whoever keeps the books uploads a 26Q return: the CA with books access, the Manager
  const q3 = `${S.s}/tds-returns/q3.pdf`;
  await put(ca, q3);
  await put(manager, `${S.s}/tds-returns/q4.pdf`);
  await assert.rejects(put(ca, `${S.s}/bills/x.pdf`), /row-level security/);
  await assert.rejects(put(ca, `${other.s}/tds-returns/x.pdf`), /row-level security/);
  await assert.rejects(put(reader, `${S.s}/tds-returns/x.pdf`), /row-level security/);
  await assert.rejects(put(S.resident, `${S.s}/audit/x.pdf`), /row-level security/);

  // a file not on record yet: the committee (011's rule) and whoever uploaded it, to preview before marking
  assert.equal(await sees(reader, report), 0);
  assert.equal(await sees(ca, report), 0);
  assert.equal(await sees(auditor, report), 1);
  assert.equal(await sees(S.treasurer, report), 1);
  assert.equal(await sees(ca, q3), 1);
  assert.equal(await sees(auditor, q3), 0);
  // its own upload, outside the year-close folders, is not readable through this rule
  await assert.rejects(put(auditor, `${S.s}/notices/x.pdf`), /row-level security/);

  // an upload not on record yet can still be deleted by the committee
  const draft = `${S.s}/audit/draft.pdf`;
  await put(S.secretary, draft);
  assert.equal(await del(S.secretary, draft), 1);

  await letGoAll(db, S.secretary, S.s, FY);
  await mark(auditor, S.s, { reportPath: report });
  for (const user of [S.secretary, S.treasurer, manager, auditor, reader]) assert.equal(await sees(user, report), 1);
  for (const user of [S.resident, other.secretary]) assert.equal(await sees(user, report), 0);
  // a report on record cannot be deleted or overwritten through storage
  for (const user of [S.secretary, manager, auditor]) {
    assert.equal(await del(user, report), 0);
    assert.equal(await rename(user, report), 0);
  }
  assert.equal(await exists(report), 1);

  // a recorded TDS return file
  await q(ca, 'SELECT public.save_tds_return($1,$2,3,$3,$4,$5)', [S.s, FY, '2026-01-20', 'ACK123456', q3]);
  for (const user of [auditor, reader, ca]) assert.equal(await sees(user, q3), 1);
  assert.equal(await sees(S.resident, q3), 0);
});

test('an earlier year locked through a later lock says "already locked"', async () => {
  const P = await society('Later Heights');
  const EARLIER = '2025-03-31';
  await letGoAll(db, P.secretary, P.s, EARLIER);
  const r = await markAuditComplete(db, P.secretary, P.s, EARLIER, { auditDate: '2025-09-01' });
  await db.query(`INSERT INTO financial_year_locks (society_id, fy_end, note) VALUES ($1,$2,'Locked for the test')`, [P.s, FY]);
  await assert.rejects(decide(P.treasurer, r.proposal_id), /This year is already locked/);
  await assert.rejects(q(P.secretary, `SELECT public.lock_financial_year($1,$2)`, [P.s, EARLIER]), /This year is already locked/);
  // and with no audit at all for that year
  await assert.rejects(q(P.secretary, `SELECT public.lock_financial_year($1,'2024-03-31')`, [P.s]), /This year is already locked/);
  const legacy = (await db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES ($1,'AP-0900','year_lock','2024-03-31','Lock the books up to 31 Mar 2024','[]',$2) RETURNING id`, [P.s, P.secretary])).rows[0].id;
  await assert.rejects(decide(P.treasurer, legacy), /This year is already locked/);
});

test('whoever marked withdraws their own waiting mark, even an auditor without proposal rights', async () => {
  const W = await society('Withdraw Heights');
  const auditor = await createUser(db, 'aud@withdraw.test');
  await grantPro(db, W.s, auditor, 'auditor', ['view_expenses']);
  await letGoAll(db, W.secretary, W.s, FY);
  const r = await mark(auditor, W.s);
  const withdraw = (user, id) => q(user, 'SELECT public.withdraw_audit_complete($1)', [id]);
  assert.equal((await checklist(auditor, W.s)).audit.mine, true);
  assert.equal((await checklist(W.treasurer, W.s)).audit.mine, false);

  await assert.rejects(q(auditor, 'SELECT public.withdraw_adjustment($1)', [r.proposal_id]), /Proposal not found/);
  await assert.rejects(withdraw(W.treasurer, r.audit_id), /Only whoever marked the audit complete can withdraw it/);
  await assert.rejects(withdraw(W.resident, r.audit_id), /Audit not found/);
  await withdraw(auditor, r.audit_id);
  assert.deepEqual((await audits(W.s)).map((a) => a.status), ['withdrawn']);
  assert.equal((await proposals(W.s))[0].status, 'withdrawn');
  const [log] = await logs(W.s, 'year_end.audit_withdrawn');
  assert.deepEqual([log.user_id, log.entity_id, log.new_value.proposal], [auditor, r.audit_id, 'AP-0001']);
  await assert.rejects(withdraw(auditor, r.audit_id), /This audit is already withdrawn/);
  // nobody was told of a decision
  assert.deepEqual(await notes(auditor, 'adjustment_result'), []);

  // marked again and approved: no longer withdrawable
  const r2 = await mark(auditor, W.s);
  await decide(W.secretary, r2.proposal_id);
  await assert.rejects(withdraw(auditor, r2.audit_id), /This audit is already locked/);

  // a Secretary who marked (no auditor) withdraws the same way
  const X = await society('Withdraw Two Heights');
  await letGoAll(db, X.secretary, X.s, FY);
  const rx = await mark(X.secretary, X.s);
  await withdraw(X.secretary, rx.audit_id);
  assert.deepEqual((await audits(X.s)).map((a) => a.status), ['withdrawn']);
});

test('an earlier year with entries after the lock (and the opening / import cut-off) is closed first', async () => {
  const post = (s, date) => db.query(`SELECT public.post_journal($1,$2,'test.entry',gen_random_uuid(),'An entry',$3)`,
    [s, date, JSON.stringify([{ code: '5100', amount: 100 }, { code: '1000', amount: -100 }])]);

  // FY 2024-25 has an entry and is not locked: marking FY 2025-26 would lock it unaudited
  const Q = await society('Earlier Heights');
  await post(Q.s, '2024-11-10');
  await letGoAll(db, Q.secretary, Q.s, FY);
  await assert.rejects(mark(Q.secretary, Q.s), /^error: Close FY 2024-25 first\.$/);
  assert.deepEqual(await proposals(Q.s), []);
  // the books start from an approved opening balance as on 31 Mar 2025: that year is not this society's to close
  await db.query(`INSERT INTO opening_balances (society_id, audited_as_of, live_on, status) VALUES ($1,'2025-03-31','2025-04-01','approved')`,
    [Q.s]);
  assert.equal((await mark(Q.secretary, Q.s)).proposal_number, 'AP-0001');

  // the earliest open year is named; a locked year is not
  const R = await society('Older Heights');
  await post(R.s, '2023-06-01');
  await post(R.s, '2024-11-10');
  await letGoAll(db, R.secretary, R.s, FY);
  await assert.rejects(mark(R.secretary, R.s), /Close FY 2023-24 first\./);
  await lockYear(db, R.s, '2024-03-31');
  await assert.rejects(mark(R.secretary, R.s), /Close FY 2024-25 first\./);
  await lockYear(db, R.s, '2025-03-31');
  assert.equal((await mark(R.secretary, R.s)).proposal_number, 'AP-0001');
});

test('an auditor grant without expense access sees the locked years', async () => {
  const V = await society('Seen Heights');
  const auditor = await createUser(db, 'aud@seen.test');
  await grantPro(db, V.s, auditor, 'auditor', []);
  await lockYear(db, V.s, '2025-03-31');
  const rows = await q(auditor, 'SELECT fy_end::text AS fy_end FROM financial_year_locks WHERE society_id=$1', [V.s]);
  assert.deepEqual(rows.map((r) => r.fy_end), ['2025-03-31']);
  assert.deepEqual(await q(V.resident, 'SELECT fy_end FROM financial_year_locks WHERE society_id=$1', [V.s]), []);
});

test('storage: whoever uploaded reads it back when Supabase records them in owner_id', async () => {
  const U = await society('Owner Heights');
  const auditor = await createUser(db, 'aud@owner.test');
  await grantPro(db, U.s, auditor, 'auditor', ['view_expenses']);
  const name = `${U.s}/audit/fresh.pdf`;
  await db.query(`INSERT INTO storage.objects (bucket_id, name, owner, owner_id) VALUES ('society-files',$1,NULL,$2)`, [name, auditor]);
  const sees = async (user) => (await q(user, `SELECT name FROM storage.objects WHERE bucket_id='society-files' AND name=$1`, [name])).length;
  assert.equal(await sees(auditor), 1);
  const other = await createUser(db, 'aud2@owner.test');
  await grantPro(db, U.s, other, 'auditor', ['view_expenses']);
  assert.equal(await sees(other), 0);
});

test('with no Secretary, the Chairman (else the Treasurer) lets go and marks the audit complete', async () => {
  const N = await society('Chair Heights');
  const chair = await join(db, N.secretary, N.s, `chair@${N.tag}.test`, 'chairman');
  // with a Secretary, the Chairman cannot
  assert.deepEqual([(await checklist(chair, N.s)).can.let_go, (await checklist(chair, N.s)).can.mark], [false, false]);
  await assert.rejects(q(chair, 'SELECT public.let_go_year_end_item($1,$2,$3,$4)', [N.s, FY, 'bank', 'Checked outside Sahvaas']),
    /Only the Secretary can let an item go/);
  await letGoAll(db, N.secretary, N.s, FY);
  await assert.rejects(mark(chair, N.s), /Only the Secretary can mark the audit complete/);

  // the Secretary steps down: the Chairman takes the Secretary's part
  await db.query('UPDATE society_memberships SET is_active = false WHERE society_id = $1 AND user_id = $2', [N.s, N.secretary]);
  let c = await checklist(chair, N.s);
  assert.deepEqual([c.can.let_go, c.can.mark], [true, true]);
  c = await checklist(N.treasurer, N.s);
  assert.deepEqual([c.can.let_go, c.can.mark], [false, false]);
  await assert.rejects(mark(N.treasurer, N.s), /Only the Secretary can mark the audit complete/);
  const bank = (await checklist(chair, N.s)).items.find((i) => i.key === 'bank');
  await q(chair, 'SELECT public.withdraw_let_go($1)', [bank.let_go.id]);
  await letGoAll(db, chair, N.s, FY);
  const r = await mark(chair, N.s);
  assert.equal((await audits(N.s))[0].marked_by, chair);
  await assert.rejects(decide(chair, r.proposal_id), /another committee member must decide/);
  await decide(N.treasurer, r.proposal_id);
  assert.equal((await locks(N.s)).length, 1);

  // no Secretary and no Chairman: the Treasurer
  const T = await society('Treasurer Heights');
  await db.query('UPDATE society_memberships SET is_active = false WHERE society_id = $1 AND user_id = $2', [T.s, T.secretary]);
  c = await checklist(T.treasurer, T.s);
  assert.deepEqual([c.can.let_go, c.can.mark, c.can.self_approve_lock], [true, true, true]);
  await letGoAll(db, T.treasurer, T.s, FY);
  const rt = await mark(T.treasurer, T.s);
  await decide(T.treasurer, rt.proposal_id);
  assert.equal((await locks(T.s))[0].self_approved, true);
});

test('at lock approval, decisions still waiting in the year are rejected: the year was locked after audit', async () => {
  const Z = await society('Sweep Heights');
  const insert = (number, date) => db.query(`INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines,
    proposed_by) VALUES ($1,$2,'journal',$3,'Reclass garden','[]',$4) RETURNING id`, [Z.s, number, date, Z.secretary]);
  const inYear = (await insert('AP-0901', '2026-03-15')).rows[0].id;
  const after = (await insert('AP-0902', '2026-04-10')).rows[0].id;
  await db.query(`INSERT INTO opening_balances (society_id, audited_as_of, live_on, status, submitted_by, submitted_at)
    VALUES ($1,'2025-03-31','2025-04-01','submitted',$2,now())`, [Z.s, Z.treasurer]);
  assert.deepEqual((await letGoAll(db, Z.secretary, Z.s, FY)).sort(), ['bank', 'decisions']);
  const r = await mark(Z.secretary, Z.s);
  await decide(Z.treasurer, r.proposal_id);
  assert.equal((await locks(Z.s)).length, 1);

  const row = async (id) => (await db.query('SELECT status, decided_by, decision_note FROM adjustment_proposals WHERE id=$1', [id])).rows[0];
  assert.deepEqual(await row(inYear), { status: 'rejected', decided_by: Z.treasurer, decision_note: 'The year was locked after audit.' });
  assert.equal((await row(after)).status, 'pending');
  const ob = (await db.query('SELECT status, decision_note, decided_by FROM opening_balances WHERE society_id=$1', [Z.s])).rows[0];
  assert.deepEqual(ob, { status: 'draft', decision_note: 'The year was locked after audit.', decided_by: Z.treasurer });
  // the proposer hears it; the trail has both
  assert.ok((await notes(Z.secretary, 'adjustment_result'))
    .some((x) => x.title === 'Rejected: AP-0901 · Adjustment' && x.body === 'The year was locked after audit.'));
  const rejected = await logs(Z.s, 'adjustment.rejected');
  assert.deepEqual(rejected.map((l) => l.entity_id), [inYear]);
  assert.equal((await logs(Z.s, 'opening_balance.rejected')).length, 1);
});

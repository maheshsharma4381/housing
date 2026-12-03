// Shared steps for the year-close tests (053): societies on a plan, members, CA / auditor grants, a locked year,
// letting every Open checklist item go, and marking the audit complete.
import { createUser, asUser } from './harness.mjs';

const q = async (db, user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;

/** Put the society on a paid plan (`basic` / `pro`), out of its trial. */
export const setPlan = (db, societyId, tierCode) => db.query(
  `UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = $2), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1,
     current_period_end = CASE WHEN $2 = 'free' THEN NULL ELSE current_date + 300 END
   WHERE society_id = $1`, [societyId, tierCode]);

/** The secretary creates a society with flats 101 and 102; returns its id. */
export const newSociety = async (db, secretaryId, email, name) => asUser(db, secretaryId, async (tx) => {
  const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
    [name, email])).rows[0].id;
  await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }])]);
  return id;
});

/** The committee member `by` invites `email` as `role`; they sign up and accept. Returns the new user's id. */
export const join = async (db, by, societyId, email, role, unitNumber = null) => {
  await q(db, by, `INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
    VALUES ($1,$2,$3,(SELECT id FROM units WHERE society_id=$1 AND unit_number=$4),$5)`, [societyId, email, role, unitNumber, by]);
  const user = await createUser(db, email);
  await q(db, user, 'SELECT public.claim_my_invites()');
  return user;
};

/** An active CA-portal grant for `userId` (superuser insert). Returns the grant id. */
export const grantPro = async (db, societyId, userId, role, permissions, { expiresAt = null, status = 'active' } = {}) => {
  const grantedBy = (await db.query(
    `SELECT user_id FROM society_memberships WHERE society_id = $1 AND role IN ('secretary','society_admin','chairman','treasurer')
     ORDER BY created_at LIMIT 1`, [societyId])).rows[0].user_id;
  return (await db.query(
    `INSERT INTO society_professional_access (society_id, professional_user_id, role, status, permissions, granted_by, expires_at,
       revoked_at)
     VALUES ($1,$2,$3,$4::text,$5,$6,$7, CASE WHEN $4::text = 'revoked' THEN now() END) RETURNING id`,
    [societyId, userId, role, status, JSON.stringify(permissions), grantedBy, expiresAt])).rows[0].id;
};

/** Lock the books up to `fyEnd` (superuser insert, as support would). */
export const lockYear = (db, societyId, fyEnd) => db.query(
  `INSERT INTO financial_year_locks (society_id, fy_end, note) VALUES ($1,$2,'Locked for the test')`, [societyId, fyEnd]);

/** The report file in storage, as `user` uploaded it (superuser insert; kept if it is there already). */
export const putReport = (db, user, name) => db.query(
  `INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('society-files',$1,$2) ON CONFLICT (bucket_id, name) DO NOTHING`,
  [name, user]);

/** As `user` (the auditor, or the Secretary), mark the audit of the year complete; the report is uploaded first
 *  unless `upload` is false. Returns `{ audit_id, proposal_id, proposal_number }`. */
export const markAuditComplete = async (db, user, societyId, fyEnd, {
  auditorName = 'CA Priya Iyer',
  auditDate = new Date().toISOString().slice(0, 10),
  reportPath = `${societyId}/audit/report.pdf`,
  upload = true,
} = {}) => {
  if (upload && reportPath) await putReport(db, user, reportPath);
  return (await q(db, user, 'SELECT public.mark_audit_complete($1,$2,$3,$4,$5) AS r',
    [societyId, fyEnd, auditorName, auditDate, reportPath]))[0].r;
};

/** As `user` (the Secretary), let every Open item of the year go. Returns the keys let go. */
export const letGoAll = async (db, user, societyId, fyEnd) => {
  const checklist = (await q(db, user, 'SELECT public.year_end_checklist($1,$2) AS c', [societyId, fyEnd]))[0].c;
  const open = checklist.items.filter((i) => i.state === 'open').map((i) => i.key);
  for (const key of open) {
    await q(db, user, 'SELECT public.let_go_year_end_item($1,$2,$3,$4)', [societyId, fyEnd, key, 'Checked outside Sahvaas for the test']);
  }
  return open;
};

// Shared steps for the books import (046) tests: a society, the sample workbook rows, upload, submit, approve.
import { createUser, asUser } from './harness.mjs';
import { inviteProfessional } from './opening-helpers.mjs';

const call = async (db, user, sql, params) =>
  Object.values((await asUser(db, user, (tx) => tx.query(sql, params))).rows[0])[0];

/** Flats 101, 102 and 103 (owners on 101 and 102), a secretary, a treasurer, a CA with manage_accounts and the vendor Shiv Lifts. */
export async function makeImportSociety(db, tag) {
  const secretary = await createUser(db, `sec@${tag}.bi.test`);
  const societyId = await asUser(db, secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society($1,'Road','Pune','Maharashtra','411001',$2,'9876543210') AS id`,
      [`Import Heights ${tag}`, `sec@${tag}.bi.test`])).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify([{ unit_number: '101' }, { unit_number: '102' }, { unit_number: '103' }])]);
    for (const flat of ['101', '102']) {
      await tx.query(`INSERT INTO member_invites (society_id,email,role,unit_id,invited_by)
        SELECT $1,$2,'resident_owner',id,$3 FROM units WHERE society_id=$1 AND unit_number=$4`, [id, `r${flat}@${tag}.bi.test`, secretary, flat]);
    }
    await tx.query(`INSERT INTO member_invites (society_id,email,role,invited_by) VALUES ($1,$2,'treasurer',$3)`, [id, `tre@${tag}.bi.test`, secretary]);
    return id;
  });
  const r101 = await createUser(db, `r101@${tag}.bi.test`);
  const r102 = await createUser(db, `r102@${tag}.bi.test`);
  const treasurer = await createUser(db, `tre@${tag}.bi.test`);
  for (const u of [r101, r102, treasurer]) await asUser(db, u, (tx) => tx.query('SELECT public.claim_my_invites()'));
  const ca = await inviteProfessional(db, { societyId, inviter: secretary, email: `ca@${tag}.bi.test`,
    permissions: ['view_reports', 'manage_accounts'] });
  const unit = async (n) => (await db.query('SELECT id FROM units WHERE society_id=$1 AND unit_number=$2', [societyId, n])).rows[0].id;
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Shiv Lifts','9000000000','ABCPP1234K') RETURNING id`,
    [societyId])).rows[0].id;
  return { societyId, secretary, treasurer, r101, r102, ca, u101: await unit('101'), u102: await unit('102'), u103: await unit('103'), vendor };
}

// ---------------------------------------------------------------- the sample workbook, in the parser's row shapes

const ledger = (name, head, opening = 0, extra = {}) =>
  ({ name, head, flat: null, asset_type: null, put_to_use: null, acc_dep: 0, opening, ...extra });

const voucher = (date, type, no, narration, lines) =>
  lines.map(([name, amount]) => ({ date, voucher_type: type, voucher_no: no, ledger: name, amount, narration, reference: null }));

const numbered = (rows, first) => rows.map((r, i) => ({ row: first + i, ...r }));

const frozen = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === 'object') frozen(v);
  return Object.freeze(o);
};

/** Openings as on 31-03-2026, vouchers from 01-04-2026 and the old trial balance as on 30-09-2026. */
export const SAMPLE = frozen({
  asOf: '2026-09-30',
  ledgers: numbered([
    ledger('HDFC Bank', 'bank', 80000),
    ledger('Cash in Hand', 'cash', 2000),
    ledger('Sinking Fund', 'fund', -60000),
    ledger('Income & Expenditure Account', 'fund', -217000),
    ledger('Maintenance Charges', 'income'),
    ledger('Security Charges', 'expense'),
    ledger('Lift AMC', 'expense'),
    ledger('TDS Payable', 'duties_taxes'),
    ledger('Sharma 101', 'member', 4000, { flat: '101' }),
    ledger('Patil 102', 'member', -1000, { flat: '102' }),
    ledger('Shiv Lifts', 'vendor', -8000),
    ledger('Om Electricals', 'vendor'),
    ledger('Lift', 'fixed_asset', 300000,
      { asset_type: 'Plant & Machinery', put_to_use: '2020-04-01', acc_dep: 100000 }),
    ledger('Accumulated Depreciation', 'acc_dep', -100000),
  ], 2),
  lines: numbered([
    ...voucher('2026-05-01', 'Bill', 'B-1', 'Maintenance for May', [['Sharma 101', 2000], ['Maintenance Charges', -1800], ['Sinking Fund', -200]]),
    ...voucher('2026-05-01', 'Bill', 'B-2', 'Maintenance for May', [['Patil 102', 2000], ['Maintenance Charges', -1800], ['Sinking Fund', -200]]),
    ...voucher('2026-05-08', 'Receipt', 'R-1', 'Maintenance received', [['HDFC Bank', 2000], ['Sharma 101', -2000]]),
    ...voucher('2026-06-10', 'Journal', 'J-1', 'Lift AMC for the year', [['Lift AMC', 10000], ['Om Electricals', -10000]]),
    ...voucher('2026-06-20', 'Payment', 'P-2', 'Paid Om Electricals less TDS', [['Om Electricals', 10000], ['HDFC Bank', -9000], ['TDS Payable', -1000]]),
    ...voucher('2026-07-01', 'Payment', 'P-3', 'Security for June', [['Security Charges', 5000], ['HDFC Bank', -5000]]),
    ...voucher('2026-08-15', 'Journal', 'J-2', 'Lift motor replaced', [['Lift', 50000], ['HDFC Bank', -50000]]),
  ], 2),
  tb: numbered([
    ['HDFC Bank', 18000], ['Cash in Hand', 2000], ['Sinking Fund', -60400], ['Income & Expenditure Account', -217000],
    ['Maintenance Charges', -3600], ['Security Charges', 5000], ['Lift AMC', 10000], ['TDS Payable', -1000],
    ['Sharma 101', 4000], ['Patil 102', 1000], ['Shiv Lifts', -8000], ['Lift', 350000], ['Accumulated Depreciation', -100000],
  ].map(([name, amount]) => ({ name, amount })), 4),
});

/** A changeable copy of a fixture */
export const copyOf = (data = SAMPLE) => structuredClone(data);

const shiftDate = (d, years) => (d ? `${Number(d.slice(0, 4)) + years}${d.slice(4)}` : d);

/** The same books `years` financial years away, cut off at the end of that financial year (shiftYear(SAMPLE, -1): as on 31-03-2026). */
export function shiftYear(data, years) {
  const d = copyOf(data);
  const asOf = shiftDate(d.asOf, years);
  const fyEndYear = Number(asOf.slice(0, 4)) + (Number(asOf.slice(5, 7)) >= 4 ? 1 : 0);
  d.asOf = `${fyEndYear}-03-31`;
  for (const l of d.ledgers) l.put_to_use = shiftDate(l.put_to_use, years);
  for (const l of d.lines) l.date = shiftDate(l.date, years);
  return d;
}

// ---------------------------------------------------------------- steps

const CHUNK = 5000;

/** The preparer uploads a workbook's rows: the draft, then its lines in chunks. Returns the import id. */
export async function uploadImport(db, ca, societyId, data = SAMPLE) {
  const id = await call(db, ca, 'SELECT public.save_books_import($1,$2,$3,$4,$5)',
    [societyId, data.asOf, data.fileName ?? 'books.xlsx', JSON.stringify(data.ledgers), JSON.stringify(data.tb)]);
  for (let i = 0; i < data.lines.length; i += CHUNK) {
    await call(db, ca, 'SELECT public.add_books_import_lines($1,$2)', [id, JSON.stringify(data.lines.slice(i, i + CHUNK))]);
  }
  return id;
}

/** Upload and submit; returns books_import(). */
export async function submitImport(db, ca, societyId, data = SAMPLE) {
  await uploadImport(db, ca, societyId, data);
  return call(db, ca, 'SELECT public.submit_books_import($1)', [societyId]);
}

/**
 * What a function sees locked when it runs. PGlite runs one session, so two transactions cannot race in a test;
 * instead the function `fn(args)` is wrapped so that, each time it runs, it records whether this transaction already
 * holds every row of `tables` ({what: SQL giving the rows' xmax}): a row this transaction locked carries its id in
 * xmax. Runs `run`, puts the function back and returns {what: held}.
 */
export async function lockProbe(db, fn, args, returns, tables, run) {
  await db.exec('CREATE TABLE probe_locks (what TEXT, held BOOLEAN)');
  await db.exec(`ALTER FUNCTION public.${fn}(${args}) RENAME TO ${fn}_probed`);
  const records = Object.entries(tables).map(([what, sql]) =>
    `INSERT INTO probe_locks SELECT '${what}', coalesce(bool_and(x.xmax::text = txid_current()::text), true) FROM (${sql}) x;`).join('\n');
  const params = args.split(',').map((_, i) => `$${i + 1}`).join(', ');
  const body = returns.startsWith('TABLE') ? `RETURN QUERY SELECT * FROM ${fn}_probed(${params});` : `RETURN ${fn}_probed(${params});`;
  await db.exec(`CREATE FUNCTION public.${fn}(${args}) RETURNS ${returns} AS $probe$
    BEGIN
      ${records}
      ${body}
    END $probe$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public`);
  try {
    await run();
  } finally {
    await db.exec(`DROP FUNCTION public.${fn}(${args})`);
    await db.exec(`ALTER FUNCTION public.${fn}_probed(${args}) RENAME TO ${fn}`);
  }
  const held = (await db.query('SELECT what, bool_and(held) AS held FROM probe_locks GROUP BY what ORDER BY what')).rows;
  await db.exec('DROP TABLE probe_locks');
  return Object.fromEntries(held.map((r) => [r.what, r.held]));
}

/** Upload, submit as `ca` and approve as `approver`; returns books_import(). */
export async function approveImport(db, ca, approver, societyId, data = SAMPLE) {
  await submitImport(db, ca, societyId, data);
  return call(db, approver, 'SELECT public.decide_books_import($1,true)', [societyId]);
}

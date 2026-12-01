// 048: the bank statement import matches a credit to its flat by the flat's pay code in the narration (a pending
// payment the committee verifies with "Verify all matched"), and suggests a flat by the sender's name. The UTR,
// cheque and vendor / TDS matches keep their order and win first.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, createUser, asUser } from './harness.mjs';
import { submitPayment, utr12 } from './payment-helpers.mjs';

let db;
const ids = {};
const code = {}; // flat number -> pay code
let today; // the society's today (India), as YYYY-MM-DD
let files = 0;

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const q = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const val = async (user, sql, params = []) => Object.values((await q(user, sql, params))[0])[0];
const payment = async (id) => (await db.query('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
const paymentsOf = async (unit) => (await db.query('SELECT * FROM payments WHERE unit_id = $1 ORDER BY created_at', [unit])).rows;
const lineByAmount = async (amount) => (await db.query(
  'SELECT * FROM bank_transactions WHERE bank_account_id = $1 AND amount = $2', [ids.bank, amount])).rows[0];
const statement = (user, lines) => {
  files += 1;
  return val(user, `SELECT public.import_bank_statement($1,$2,'hdfc',$3)`,
    [ids.bank, `stmt-${files}.csv`, JSON.stringify(lines.map((l) => ({ debit: 0, credit: 0, date: today, ...l })))]);
};
const member = async (email, role, unit, name) => {
  const id = await createUser(db, email, { fullName: name });
  await db.query('INSERT INTO society_memberships (society_id, user_id, role, unit_id) VALUES ($1,$2,$3,$4)',
    [ids.societyId, id, role, unit]);
  return id;
};

const FLATS = ['T-101', 'T-102', 'T-103', 'T-104', 'T-105', 'T-106', 'T-107', 'T-108', 'T-109', 'T-110'];

before(async () => {
  db = await createDb();
  today = (await db.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d;
  ids.secretary = await createUser(db, 'sec@paycode.test', { fullName: 'Society Secretary' });
  ids.societyId = await asUser(db, ids.secretary, async (tx) => {
    const id = (await tx.query(`SELECT public.create_society('Code Towers','Road','Pune','Maharashtra','411001','sec@paycode.test','9876500001') AS id`)).rows[0].id;
    await tx.query('SELECT public.bulk_upsert_units($1,$2)', [id, JSON.stringify(
      FLATS.map((n) => ({ unit_number: n, unit_type: '2BHK', carpet_area_sqft: 650 })))]);
    await tx.query('UPDATE society_settings SET require_two_step_expense_approval = false WHERE society_id = $1', [id]);
    return id;
  });
  for (const n of FLATS) {
    const r = (await db.query('SELECT id, pay_code FROM units WHERE society_id=$1 AND unit_number=$2', [ids.societyId, n])).rows[0];
    ids[n] = r.id;
    code[n] = r.pay_code;
  }
  ids.o101 = await member('anil@paycode.test', 'resident_owner', ids['T-101'], 'Anil Mehta');
  ids.o102 = await member('sunita@paycode.test', 'resident_owner', ids['T-102'], 'Sunita Rao');
  ids.o103 = await member('ravi@paycode.test', 'resident_owner', ids['T-103'], 'Ravi Kumar');
  ids.o104 = await member('neha@paycode.test', 'resident_owner', ids['T-104'], 'Neha Joshi');
  ids.o105 = await member('priya1@paycode.test', 'resident_owner', ids['T-105'], 'Priya Shah');
  ids.t106 = await member('priya2@paycode.test', 'resident_tenant', ids['T-106'], 'Priya Shah');
  ids.o107 = await member('vikram@paycode.test', 'resident_owner', ids['T-107'], 'Vikram Desai');
  ids.o108 = await member('om@paycode.test', 'resident_owner', ids['T-108'], 'Om');
  ids.treasurer = await member('tre@paycode.test', 'treasurer', null, 'Treasurer Person');
  // T-109 and T-110: nobody joined yet

  await db.query(`UPDATE subscriptions SET plan_id = (SELECT id FROM subscription_plans WHERE tier_code = 'pro'), status = 'active',
     trial_ends_on = current_date - 1, current_period_start = current_date - 1, current_period_end = current_date + 300
   WHERE society_id = $1`, [ids.societyId]);
  ids.bank = await val(ids.secretary, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary)
    VALUES ($1,'HDFC Bank','50100077770000','HDFC0000123','Baner',true) RETURNING id`, [ids.societyId]);
});

// ---------------------------------------------------------------- the flat code
test('a credit whose narration carries a flat code is matched to that flat as a pending payment', async () => {
  const r = await statement(ids.secretary, [{ description: `UPI/123456789012/${code['T-101']} Flat T-101/RAVI`, credit: 1501 }]);
  assert.equal(r.matched, 1);
  const l = await lineByAmount(1501);
  assert.deepEqual([l.match_kind, l.match_method, l.is_reconciled, l.suggested_kind], ['payment', 'flat_code', true, null]);
  const p = await payment(l.reconciled_payment_id);
  assert.deepEqual(
    [p.unit_id, p.status, p.transaction_reference_utr, p.entered_as, p.entered_by, p.user_id, p.payment_method, Number(p.amount), p.bank_account_id],
    [ids['T-101'], 'pending_verification', '123456789012', 'committee', ids.secretary, ids.o101, 'upi', 1501, ids.bank]);
  assert.equal(p.payment_date.toISOString().slice(0, 10), today);
  assert.match(p.payment_number, new RegExp(`^BNK-${today.replaceAll('-', '')}-[0-9a-f]{6}$`));
  ids.codePayment = p.id;
});

test('the code is found with spaces, dashes or other text glued to it', async () => {
  const c = code['T-102'];
  const r = await statement(ids.secretary, [
    { description: `NEFT CR ${c.slice(0, 2)} ${c.slice(2)} SUNITA`, credit: 1601 },
    { description: `IMPS/${c.slice(0, 2)}-${c.slice(2)}/MAINT`, credit: 1602 },
    { description: `UPI${c}FLATT102`, credit: 1603 },
  ]);
  assert.equal(r.matched, 3);
  for (const amount of [1601, 1602, 1603]) {
    const l = await lineByAmount(amount);
    assert.deepEqual([l.match_kind, l.match_method], ['payment', 'flat_code'], `credit ${amount}`);
    const p = await payment(l.reconciled_payment_id);
    assert.equal(p.unit_id, ids['T-102']);
    // no 12-digit UTR in the narration: the reference is BANK- and the line id
    assert.equal(p.transaction_reference_utr, `BANK-${l.id.slice(0, 8)}`);
  }
});

test('a flat nobody has joined yet gets the payment with no payer', async () => {
  await statement(ids.secretary, [{ description: `UPI/223456789012/${code['T-109']}`, credit: 1701 }]);
  const l = await lineByAmount(1701);
  assert.equal(l.match_method, 'flat_code');
  const p = await payment(l.reconciled_payment_id);
  assert.deepEqual([p.unit_id, p.user_id], [ids['T-109'], null]);
});

test('verify all matched verifies a flat-code payment', async () => {
  const r = await val(ids.secretary, 'SELECT public.verify_matched_payments($1)', [ids.societyId]);
  assert.ok(r.payment_ids.includes(ids.codePayment));
  const p = await payment(ids.codePayment);
  assert.equal(p.status, 'verified');
  assert.match(p.receipt_number, /^RCPT-/);
  assert.equal(p.verified_by, ids.secretary);
});

test('a credit already matched by the member UTR makes no second payment', async () => {
  const mine = await submitPayment(db, ids.o104, { unitId: ids['T-104'], amount: 1801, date: today, details: { reference: utr12(1801) } });
  const r = await statement(ids.secretary, [{ description: `UPI/${utr12(1801)}/${code['T-104']} Flat T-104`, credit: 1801 }]);
  assert.equal(r.matched, 1);
  const l = await lineByAmount(1801);
  assert.deepEqual([l.match_method, l.reconciled_payment_id], ['utr', mine]);
  assert.deepEqual((await paymentsOf(ids['T-104'])).map((p) => p.id), [mine]);
});

test('two codes in one narration do not auto-match', async () => {
  const before = (await paymentsOf(ids['T-105'])).length + (await paymentsOf(ids['T-107'])).length;
  const r = await statement(ids.secretary, [{ description: `NEFT ${code['T-105']} ${code['T-107']} MAINT`, credit: 1901 }]);
  assert.equal(r.matched, 0);
  const l = await lineByAmount(1901);
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id, l.suggested_kind], [null, null, null, null]);
  assert.equal((await paymentsOf(ids['T-105'])).length + (await paymentsOf(ids['T-107'])).length, before);
});

test('a UTR already used by another active payment does not abort the import', async () => {
  // the member typed this UTR for 500; the bank shows it for 900 with the flat code
  await submitPayment(db, ids.o104, { unitId: ids['T-104'], amount: 500, date: today, details: { reference: utr12(2001) } });
  const before = (await paymentsOf(ids['T-104'])).length;
  const r = await statement(ids.secretary, [
    { description: `UPI/${utr12(2001)}/${code['T-104']} Flat T-104`, credit: 900 },
    { description: `UPI/323456789012/${code['T-107']} Flat T-107`, credit: 2002 },
  ]);
  assert.equal(r.rows, 2);
  const l = await lineByAmount(900);
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id], [null, null, null]);
  assert.equal((await paymentsOf(ids['T-104'])).length, before);
  // the rest of the statement is still matched
  assert.equal((await lineByAmount(2002)).match_method, 'flat_code');
});

// ---------------------------------------------------------------- the sender's name
test('no code: a sender name matching one flat becomes a suggestion', async () => {
  const r = await statement(ids.secretary, [{ description: 'NEFT RAVI KUMAR S', credit: 2101 }]);
  assert.deepEqual([r.matched, r.suggested], [0, 1]);
  const l = await lineByAmount(2101);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, 'flat', ids['T-103']]);
  // a part of a word is not the word; a name with no word of 3 letters never matches
  await statement(ids.secretary, [
    { description: 'NEFT RAVIK KUMARI', credit: 2102 },
    { description: 'NEFT OM', credit: 2103 },
  ]);
  for (const amount of [2102, 2103]) {
    assert.equal((await lineByAmount(amount)).suggested_kind, null, `credit ${amount}`);
  }
});

test('a name shared by two flats is not suggested', async () => {
  // Priya Shah owns T-105 and rents T-106
  await statement(ids.secretary, [{ description: 'IMPS PRIYA SHAH', credit: 2201 }]);
  const l = await lineByAmount(2201);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, null, null]);
});

test('a tenant\'s name suggests the flat', async () => {
  await db.query('UPDATE society_memberships SET is_active = false WHERE user_id = $1', [ids.o105]);
  await statement(ids.secretary, [{ description: 'IMPS PRIYA SHAH RENT', credit: 2202 }]);
  const l = await lineByAmount(2202);
  assert.deepEqual([l.suggested_kind, l.suggested_id], ['flat', ids['T-106']]);
  await db.query('UPDATE society_memberships SET is_active = true WHERE user_id = $1', [ids.o105]);
});

test('confirming a flat suggestion records and verifies the payment', async () => {
  const l = await lineByAmount(2101);
  const r = await val(ids.secretary, 'SELECT public.confirm_bank_suggestion($1)', [l.id]);
  assert.equal(r.status, 'verified');
  const p = await payment(r.payment_id);
  assert.deepEqual([p.unit_id, p.status, p.user_id, Number(p.amount)], [ids['T-103'], 'verified', ids.o103, 2101]);
  const after = await lineByAmount(2101);
  assert.deepEqual([after.match_kind, after.match_method, after.reconciled_payment_id, after.suggested_kind],
    ['payment', 'recorded', p.id, null]);
});

// ---------------------------------------------------------------- the order is unchanged
test('match_bank_lines still matches UTRs, cheques and vendor debits as before', async () => {
  // A member's UTR wins over another flat's code in the same narration
  const upi = await submitPayment(db, ids.o107, { unitId: ids['T-107'], amount: 2301, date: today, details: { reference: utr12(2301) } });
  // A pending cheque, number and amount in the narration, wins over a code
  const chq = await submitPayment(db, ids.o107, { unitId: ids['T-107'], method: 'cheque', amount: 2302, date: addDays(today, -2),
    details: { cheque_number: '004512', cheque_bank: 'HDFC Bank', cheque_date: addDays(today, -2) } });
  // Same amount, no UTR, no code, no name: still suggested
  const near = await submitPayment(db, ids.o107, { unitId: ids['T-107'], amount: 2303, date: today, details: { reference: utr12(2303) } });
  // A vendor payment by its reference
  const vendor = (await db.query(`INSERT INTO vendors (society_id, name, phone, pan) VALUES ($1,'Ramesh Plumbing','9000000000','ABCPP1234K') RETURNING id`,
    [ids.societyId])).rows[0].id;
  const expense = await val(ids.treasurer, `INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, invoice_number, invoice_date)
    VALUES ($1,$2,'plumbing','Pipe repair',2304,'RP-9',$3) RETURNING id`, [ids.societyId, vendor, addDays(today, -5)]);
  await val(ids.secretary, 'SELECT public.decide_expense($1, true)', [expense]);
  // A day back: record_vendor_payment (022) checks the server's UTC date, which is a day behind India from 00:00 to 05:30 IST
  await val(ids.secretary, `SELECT public.record_vendor_payment($1,2304,NULL,'neft','UTRVEND12345',$2::date)`, [expense, addDays(today, -1)]);
  const vp = (await db.query('SELECT id FROM vendor_payments WHERE expense_id = $1', [expense])).rows[0].id;
  const t108 = (await paymentsOf(ids['T-108'])).length;

  const r = await statement(ids.secretary, [
    { description: `UPI/${utr12(2301)}/${code['T-108']} Flat T-108`, credit: 2301 },
    { description: `CHQ DEP 004512 ${code['T-108']}`, credit: 2302 },
    { description: 'CLEARING CREDIT BRANCH', credit: 2303 },
    { description: 'NEFT/UTRVEND12345/Ramesh Plumbing', reference: 'UTRVEND12345', debit: 2304 },
  ]);
  assert.deepEqual([r.matched, r.suggested], [3, 1]);
  const a = await lineByAmount(2301);
  assert.deepEqual([a.match_kind, a.match_method, a.reconciled_payment_id], ['payment', 'utr', upi]);
  const b = await lineByAmount(2302);
  assert.deepEqual([b.match_kind, b.match_method, b.reconciled_payment_id], ['payment', 'cheque', chq]);
  const c = await lineByAmount(2303);
  assert.deepEqual([c.match_kind, c.suggested_kind, c.suggested_id], [null, 'payment', near]);
  const d = await lineByAmount(2304);
  assert.deepEqual([d.match_kind, d.match_method, d.reconciled_vendor_payment_id], ['vendor_payment', 'reference', vp]);
  assert.equal((await paymentsOf(ids['T-108'])).length, t108, 'no code-match payment for the other flat');
});

test('the helpers are not callable by signed-in users', async () => {
  for (const sql of [
    `SELECT public.flats_by_code('${ids.societyId}', 'X')`,
    `SELECT public.flats_by_name('${ids.societyId}', 'X')`,
    `SELECT public.statement_payment(b, '${ids['T-101']}') FROM bank_transactions b LIMIT 1`,
    `SELECT public.flat_open_payments('${ids['T-101']}', b) FROM bank_transactions b LIMIT 1`,
    `SELECT public.match_bank_lines('${ids.societyId}')`,
  ]) {
    await assert.rejects(q(ids.secretary, sql), /permission denied/, sql);
  }
});

// ---------------------------------------------------------------- S5: the member's own entry first
test('a code credit links the member\'s pending entry of the same amount instead of making a second payment', async () => {
  // the member typed a wrong UTR, so the UTR match misses it
  const mine = await submitPayment(db, ids.o105, { unitId: ids['T-105'], amount: 2401, date: addDays(today, -2), details: { reference: utr12(2401) } });
  const before = (await paymentsOf(ids['T-105'])).length;
  const r = await statement(ids.secretary, [{ description: `UPI/423456789012/${code['T-105']} Flat T-105`, credit: 2401 }]);
  assert.equal(r.matched, 1);
  const l = await lineByAmount(2401);
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id], ['payment', 'flat_code', mine]);
  assert.equal((await paymentsOf(ids['T-105'])).length, before, 'no new payment');
});

test('a name credit suggests the member\'s pending entry of the same amount instead of the flat', async () => {
  const mine = await submitPayment(db, ids.o101, { unitId: ids['T-101'], amount: 2402, date: today, details: { reference: utr12(2402) } });
  // (the counts also take in older open lines, which every import looks at again)
  await statement(ids.secretary, [{ description: 'NEFT ANIL MEHTA', credit: 2402 }]);
  const l = await lineByAmount(2402);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, 'payment', mine]);
});

// ---------------------------------------------------------------- S6: unlinking
test('a line whose payment was made from the statement cannot be unlinked', async () => {
  const l = await lineByAmount(1501);
  await assert.rejects(q(ids.secretary, 'SELECT public.unlink_bank_line($1)', [l.id]),
    (e) => e.message === 'This payment was recorded from the statement; void or reject it in Payments instead');
  assert.equal((await lineByAmount(1501)).match_method, 'flat_code');
});

test('a code line linked to the member\'s own entry can be unlinked', async () => {
  const l = await lineByAmount(2401);
  const r = await val(ids.secretary, 'SELECT public.unlink_bank_line($1)', [l.id]);
  assert.equal(r.status, 'open');
  const after = await lineByAmount(2401);
  assert.deepEqual([after.match_kind, after.match_method, after.reconciled_payment_id], [null, null, null]);
});

// ---------------------------------------------------------------- fix round 1 (S9 to S12)
test('S9: a code credit links the flat\'s verified entry of the same amount; nothing is counted twice', async () => {
  ids.o110 = await member('kiran@paycode.test', 'resident_owner', ids['T-110'], 'Kiran Bose');
  // the member typed a wrong UTR and the committee verified it from its bank app
  const mine = await submitPayment(db, ids.o110, { unitId: ids['T-110'], amount: 2501, date: addDays(today, -1), details: { reference: utr12(2501) } });
  await q(ids.secretary, `SELECT public.verify_payment($1, true, 'Seen in the bank app')`, [mine]);
  await val(ids.secretary, 'SELECT public.verify_matched_payments($1)', [ids.societyId]); // clear what was waiting
  await statement(ids.secretary, [{ description: `UPI/523456789012/${code['T-110']} Flat T-110`, credit: 2501 }]);
  const l = await lineByAmount(2501);
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id], ['payment', 'flat_code', mine]);
  assert.deepEqual((await paymentsOf(ids['T-110'])).map((p) => p.id), [mine]);
  // (the S5 line unlinked earlier is matched again by this import; nothing of T-110 is verified twice)
  const r = await val(ids.secretary, 'SELECT public.verify_matched_payments($1)', [ids.societyId]);
  const units = (await db.query('SELECT DISTINCT unit_id FROM payments WHERE id = ANY($1::uuid[])', [r.payment_ids])).rows.map((x) => x.unit_id);
  assert.ok(!units.includes(ids['T-110']));
  assert.deepEqual((await paymentsOf(ids['T-110'])).map((p) => [p.id, p.status]), [[mine, 'verified']]);
});

test('S10: confirming a flat suggestion links the entry the member made since', async () => {
  await statement(ids.secretary, [{ description: 'NEFT RAVI KUMAR JAN', credit: 2601 }]);
  const l = await lineByAmount(2601);
  assert.deepEqual([l.suggested_kind, l.suggested_id], ['flat', ids['T-103']]);
  const before = (await paymentsOf(ids['T-103'])).length;
  const mine = await submitPayment(db, ids.o103, { unitId: ids['T-103'], amount: 2601, date: today, details: { reference: utr12(2601) } });
  await val(ids.secretary, 'SELECT public.confirm_bank_suggestion($1)', [l.id]);
  const after = await lineByAmount(2601);
  assert.deepEqual([after.match_kind, after.reconciled_payment_id], ['payment', mine]);
  assert.equal((await paymentsOf(ids['T-103'])).length, before + 1, 'only the member\'s entry');
});

test('S10: confirming a flat suggestion is refused when the flat has two such entries', async () => {
  await statement(ids.secretary, [{ description: 'NEFT RAVI KUMAR FEB', credit: 2602 }]);
  const l = await lineByAmount(2602);
  assert.equal(l.suggested_kind, 'flat');
  await submitPayment(db, ids.o103, { unitId: ids['T-103'], amount: 2602, date: today, details: { reference: utr12(26021) } });
  await submitPayment(db, ids.o103, { unitId: ids['T-103'], amount: 2602, date: today, details: { reference: utr12(26022) } });
  const before = (await paymentsOf(ids['T-103'])).length;
  await assert.rejects(val(ids.secretary, 'SELECT public.confirm_bank_suggestion($1)', [l.id]),
    (e) => e.message === 'This flat has more than one payment of this amount; link the right one by hand');
  assert.equal((await lineByAmount(2602)).match_kind, null);
  assert.equal((await paymentsOf(ids['T-103'])).length, before);
});

test('S11: a code match to the wrong flat is rejected, unlinked and recorded for the right flat', async () => {
  await statement(ids.secretary, [{ description: `NEFT ${code['T-108']} WRONG FLAT`, credit: 2701 }]);
  const l = await lineByAmount(2701);
  assert.equal(l.match_method, 'flat_code');
  const wrong = l.reconciled_payment_id;
  assert.equal((await payment(wrong)).unit_id, ids['T-108']);
  await assert.rejects(val(ids.secretary, 'SELECT public.unlink_bank_line($1)', [l.id]), /recorded from the statement/);
  await q(ids.secretary, `SELECT public.verify_payment($1, false, 'Wrong flat code')`, [wrong]);
  assert.equal((await val(ids.secretary, 'SELECT public.unlink_bank_line($1)', [l.id])).status, 'open');
  const r = await val(ids.secretary, 'SELECT public.record_bank_receipt($1,$2)', [l.id, ids['T-107']]);
  assert.equal(r.status, 'verified');
  const after = await lineByAmount(2701);
  assert.deepEqual([after.match_method, after.reconciled_payment_id], ['recorded', r.payment_id]);
  assert.equal((await payment(r.payment_id)).unit_id, ids['T-107']);
  assert.equal((await payment(wrong)).status, 'rejected');
});

test('S12: once the code names a flat, a name in the narration does not suggest another flat', async () => {
  // the UTR is held by Sunita's entry of another amount, so the code step makes nothing
  await submitPayment(db, ids.o102, { unitId: ids['T-102'], amount: 300, date: today, details: { reference: utr12(2801) } });
  await statement(ids.secretary, [{ description: `UPI/${utr12(2801)}/${code['T-102']} VIKRAM DESAI`, credit: 2801 }]);
  const l = await lineByAmount(2801);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, null, null]);
});

// ---------------------------------------------------------------- fix round 2 (S13): the line's own bank only
test('S13: a verified entry booked under another bank is not the credit in this bank', async () => {
  // bank B has its own ledger in the books
  const group = (await db.query(`SELECT id FROM account_groups WHERE society_id=$1 AND system_key='bank_accounts'`, [ids.societyId])).rows[0].id;
  await q(ids.secretary, 'SELECT public.set_accountant($1,$2,true)', [ids.societyId, ids.treasurer]);
  const codeB = await val(ids.treasurer, 'SELECT public.create_ledger($1,$2,$3)', [ids.societyId, group, 'ICICI Current']);
  ids.ledgerB = (await db.query('SELECT id FROM accounts WHERE society_id=$1 AND code=$2', [ids.societyId, codeB])).rows[0].id;
  await val(ids.secretary, `INSERT INTO bank_accounts (society_id, bank_name, account_number, ifsc_code, branch_name, is_primary, ledger_id)
    VALUES ($1,'ICICI Bank','000405001234','ICIC0000004','Aundh',false,$2) RETURNING id`, [ids.societyId, ids.ledgerB]);
  const ledgerA = (await db.query('SELECT ledger_id FROM bank_accounts WHERE id = $1', [ids.bank])).rows[0].ledger_id;
  assert.notEqual(ids.ledgerB, ledgerA);
  const mine = await submitPayment(db, ids.o110, { unitId: ids['T-110'], amount: 2901, date: today, details: { reference: utr12(2901) } });
  await q(ids.secretary, 'SELECT public.set_payment_bank($1,$2)', [mine, ids.ledgerB]);
  await q(ids.secretary, `SELECT public.verify_payment($1, true, 'Seen in the ICICI app')`, [mine]);
  assert.equal((await payment(mine)).bank_ledger_id, ids.ledgerB);
  const before = (await paymentsOf(ids['T-110'])).length;

  await statement(ids.secretary, [{ description: `UPI/623456789012/${code['T-110']} Flat T-110`, credit: 2901 }]);
  const l = await lineByAmount(2901);
  // S17 (changed from fix round 2, which made a second payment here): the flat's money of this amount is already in the
  // books under bank B, so the code makes no new payment; the line stays open for the committee
  assert.deepEqual([l.match_kind, l.match_method, l.reconciled_payment_id], [null, null, null]);
  assert.notEqual(l.suggested_id, mine);
  assert.equal((await paymentsOf(ids['T-110'])).length, before);
});

test('S13: the same entry booked under this bank still links', async () => {
  const ledgerA = (await db.query('SELECT ledger_id FROM bank_accounts WHERE id = $1', [ids.bank])).rows[0].ledger_id;
  const mine = await submitPayment(db, ids.o110, { unitId: ids['T-110'], amount: 2902, date: today, details: { reference: utr12(2902) } });
  await q(ids.secretary, 'SELECT public.set_payment_bank($1,$2)', [mine, ledgerA]);
  await q(ids.secretary, `SELECT public.verify_payment($1, true, 'Seen in the HDFC app')`, [mine]);
  const before = (await paymentsOf(ids['T-110'])).length;
  await statement(ids.secretary, [{ description: `UPI/723456789012/${code['T-110']} Flat T-110`, credit: 2902 }]);
  const l = await lineByAmount(2902);
  assert.deepEqual([l.match_method, l.reconciled_payment_id], ['flat_code', mine]);
  assert.equal((await paymentsOf(ids['T-110'])).length, before);
});

// ---------------------------------------------------------------- Task 3: no second record of a statement payment
const REFUSED = 'The bank statement already shows this payment for your flat';
test('a member entry after a flat-code match with no UTR is refused', async () => {
  await statement(ids.secretary, [{ description: `NEFT ${code['T-101']} MAINT`, credit: 3001 }]);
  const l = await lineByAmount(3001);
  assert.equal(l.match_method, 'flat_code');
  const made = await payment(l.reconciled_payment_id);
  assert.match(made.transaction_reference_utr, /^BANK-/);
  const before = (await paymentsOf(ids['T-101'])).length;
  await assert.rejects(
    submitPayment(db, ids.o101, { unitId: ids['T-101'], amount: 3001, date: addDays(today, -2), details: { reference: utr12(3001) } }),
    (e) => e.message === REFUSED);
  assert.equal((await paymentsOf(ids['T-101'])).length, before);
});

test('a different amount or a date 4+ days away is accepted', async () => {
  const a = await submitPayment(db, ids.o101, { unitId: ids['T-101'], amount: 3099, date: today, details: { reference: utr12(3099) } });
  const b = await submitPayment(db, ids.o101, { unitId: ids['T-101'], amount: 3001, date: addDays(today, -4), details: { reference: utr12(30011) } });
  assert.ok(a && b);
});

test('a member UTR entry after a UTR-bearing flat-code match is refused as a duplicate reference', async () => {
  await statement(ids.secretary, [{ description: `UPI/${utr12(3004)}/${code['T-101']} Flat T-101`, credit: 3004 }]);
  const l = await lineByAmount(3004);
  assert.equal(l.match_method, 'flat_code');
  await assert.rejects(
    submitPayment(db, ids.o101, { unitId: ids['T-101'], amount: 3004, date: today, details: { reference: utr12(3004) } }),
    /already been submitted/);
});

// ---------------------------------------------------------------- final fix wave (S16, S17, M3, M4, M8)
const lineByText = async (description) => (await db.query(
  'SELECT * FROM bank_transactions WHERE bank_account_id = $1 AND description = $2', [ids.bank, description])).rows[0];

test('S16: a one-word name is never suggested', async () => {
  ids.t108 = await member('meera@paycode.test', 'resident_tenant', ids['T-108'], 'Meera');
  await statement(ids.secretary, [{ description: 'NEFT MEERA', credit: 3101 }]);
  const l = await lineByAmount(3101);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, null, null]);
});

test('S16: one same-amount entry of another flat outranks a name match', async () => {
  // Sunita Rao (T-102) has no entry of this amount; Neha (T-104) has exactly one
  const neha = await submitPayment(db, ids.o104, { unitId: ids['T-104'], amount: 3102, date: today, details: { reference: utr12(3102) } });
  await statement(ids.secretary, [{ description: 'NEFT SUNITA RAO', credit: 3102 }]);
  const l = await lineByAmount(3102);
  assert.deepEqual([l.match_kind, l.suggested_kind, l.suggested_id], [null, 'payment', neha]);
});

test('S17: the same credit imported twice in two formats makes only one payment', async () => {
  const c = code['T-105'];
  const before = (await paymentsOf(ids['T-105'])).length;
  await statement(ids.secretary, [{ description: `NEFT ${c} MAINT DEC`, credit: 3201 }]);
  // the other export of the same statement spaces the narration differently, so the line is new to the import
  await statement(ids.secretary, [{ description: `NEFT  ${c}  MAINT DEC`, credit: 3201 }]);
  const first = await lineByText(`NEFT ${c} MAINT DEC`);
  const second = await lineByText(`NEFT  ${c}  MAINT DEC`);
  assert.ok(first && second, 'both lines imported');
  assert.equal(first.match_method, 'flat_code');
  assert.deepEqual([second.match_kind, second.match_method, second.reconciled_payment_id], [null, null, null]);
  const made = (await paymentsOf(ids['T-105'])).filter((p) => Number(p.amount) === 3201);
  assert.deepEqual(made.map((p) => p.id), [first.reconciled_payment_id]);
  assert.equal((await paymentsOf(ids['T-105'])).length, before + 1);
});

test('M3: cash of the same amount after a statement payment is accepted', async () => {
  await statement(ids.secretary, [{ description: `NEFT ${code['T-107']} CASHCHK`, credit: 3301 }]);
  assert.equal((await lineByAmount(3301)).match_method, 'flat_code');
  const cash = await submitPayment(db, ids.o107, { unitId: ids['T-107'], method: 'cash', amount: 3301, date: today,
    details: { received_by_name: 'Ramesh the guard' } });
  assert.ok(cash);
  // a UPI entry of the same amount is still refused
  await assert.rejects(
    submitPayment(db, ids.o107, { unitId: ids['T-107'], amount: 3301, date: today, details: { reference: utr12(3301) } }),
    (e) => e.message === REFUSED);
});

test('M4: a pending cheque of the same amount is not linked by a code credit', async () => {
  const chq = await submitPayment(db, ids.o107, { unitId: ids['T-107'], method: 'cheque', amount: 3401, date: today,
    details: { cheque_number: '004513', cheque_bank: 'HDFC Bank', cheque_date: today } });
  await statement(ids.secretary, [{ description: `NEFT ${code['T-107']} MAINT`, credit: 3401 }]);
  const l = await lineByAmount(3401);
  assert.notEqual(l.reconciled_payment_id, chq);
  assert.equal(await val(ids.secretary, 'SELECT count(*)::int FROM bank_transactions WHERE reconciled_payment_id = $1', [chq]), 0);
});

test('M8: confirming a name suggestion whose bank reference is on another payment gives a plain message', async () => {
  // Ravi entered this UTR for 350; the bank shows it for 3501 with his name and no code
  await submitPayment(db, ids.o103, { unitId: ids['T-103'], amount: 350, date: today, details: { reference: utr12(3501) } });
  await statement(ids.secretary, [{ description: `UPI/${utr12(3501)}/RAVI KUMAR`, credit: 3501 }]);
  const l = await lineByAmount(3501);
  assert.deepEqual([l.suggested_kind, l.suggested_id], ['flat', ids['T-103']]);
  const before = (await paymentsOf(ids['T-103'])).length;
  await assert.rejects(val(ids.secretary, 'SELECT public.confirm_bank_suggestion($1)', [l.id]),
    (e) => e.message === 'This bank reference is already on another payment; link it by hand');
  assert.equal((await lineByAmount(3501)).match_kind, null);
  assert.equal((await paymentsOf(ids['T-103'])).length, before);
});

test('S11: a rejected and unlinked statement payment is not made again by the next import', async () => {
  await statement(ids.secretary, [{ description: `NEFT ${code['T-109']} REJ`, credit: 3601 }]);
  const l = await lineByAmount(3601);
  assert.equal(l.match_method, 'flat_code');
  await q(ids.secretary, `SELECT public.verify_payment($1, false, 'Not this flat')`, [l.reconciled_payment_id]);
  assert.equal((await val(ids.secretary, 'SELECT public.unlink_bank_line($1)', [l.id])).status, 'open');
  const before = (await paymentsOf(ids['T-109'])).length;
  // the next import looks at the open line again: its payment number is taken, so it falls through
  await statement(ids.secretary, [{ description: 'BANK INTEREST', credit: 3602 }]);
  const after = await lineByAmount(3601);
  assert.deepEqual([after.match_kind, after.reconciled_payment_id], [null, null]);
  assert.equal((await paymentsOf(ids['T-109'])).length, before);
});

test('a member entry linked by the statement does not refuse the member\'s next entry', async () => {
  // Kiran typed a wrong UTR; the code credit links his entry (S5); his next entry of the same amount is his own business
  const mine = await submitPayment(db, ids.o110, { unitId: ids['T-110'], amount: 3701, date: today, details: { reference: utr12(3701) } });
  await statement(ids.secretary, [{ description: `UPI/823456789012/${code['T-110']} Flat T-110`, credit: 3701 }]);
  const l = await lineByAmount(3701);
  assert.deepEqual([l.match_method, l.reconciled_payment_id], ['flat_code', mine]);
  const next = await submitPayment(db, ids.o110, { unitId: ids['T-110'], amount: 3701, date: today, details: { reference: utr12(37011) } });
  assert.ok(next);
});

test('050: the deposit of a cheque already marked Cleared links to that cheque, never a second payment', async () => {
  // the committee enters Neha's cheque and clears it by hand; the bank shows the deposit days later
  const byName = (await val(ids.secretary, `SELECT public.record_payment($1,'cheque',3801,$2::date,$3::jsonb)`, [ids['T-104'], addDays(today, -5),
    JSON.stringify({ cheque_number: '774411', cheque_bank: 'SBI', cheque_date: addDays(today, -5) })])).payment_id;
  await q(ids.secretary, 'SELECT public.verify_payment($1, true)', [byName]);
  const byCode = (await val(ids.secretary, `SELECT public.record_payment($1,'cheque',3802,$2::date,$3::jsonb)`, [ids['T-104'], addDays(today, -5),
    JSON.stringify({ cheque_number: '774412', cheque_bank: 'SBI', cheque_date: addDays(today, -5) })])).payment_id;
  await q(ids.secretary, 'SELECT public.verify_payment($1, true)', [byCode]);
  const before = (await paymentsOf(ids['T-104'])).length;

  await statement(ids.secretary, [
    { description: 'CLG/NEHA JOSHI/SBI', credit: 3801 },
    { description: `CLG/${code['T-104']}/SBI`, credit: 3802 },
  ]);
  const n = await lineByAmount(3801);
  assert.deepEqual([n.suggested_kind, n.suggested_id], ['payment', byName], 'suggested as the cheque, not "record for the flat"');
  const c = await lineByAmount(3802);
  assert.deepEqual([c.match_method, c.reconciled_payment_id], ['flat_code', byCode]);
  assert.equal((await paymentsOf(ids['T-104'])).length, before, 'no new payment');
});

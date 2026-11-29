# Payment Details Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Members record how they paid (UPI, net banking, cheque, cash) with amount, date and details. The committee records a flat's cash or cheque. Cheques count only when cleared. Late fees follow the payment date. The society's Accountant verifies every flat's payment.

**Architecture:** One migration, `047_payment_details.sql`, extends `payments` and moves all member writes behind `submit_payment` / `withdraw_payment`. The committee gets `record_payment`. `verify_payment` widens to the Accountant and learns cheques and late fee waivers. `run_late_fees` and the waiver share one coverage helper. Bank match learns cheque numbers. The UI adds a pure helper module (`src/lib/payment-details.ts`) and reworks the resident pay dialog, the committee Payments screen and the receipt.

**Tech Stack:** Supabase Postgres (plpgsql, RLS), Next.js 15 / React 19, Tailwind v4, PGlite DB tests (`node --test`), Node 24 unit tests.

**Spec:** `docs/superpowers/specs/2026-11-30-payment-details-design.md`

## Global Constraints

- UI copy is English only; amounts use `formatINR` (Indian grouping); dates show DD-MM-YYYY.
- Migration `src/db/migrations/047_payment_details.sql` must be re-runnable: `IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP ... IF EXISTS`. Never edit 001–046.
- After every SQL change run `bun run db:bundle` and commit `ALL_MIGRATIONS_CONSOLIDATED.sql` with it.
- Run DB tests one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs`. Never run the whole DB suite in one process (low RAM).
- Unit tests: `node --test tests/unit/payment-details.test.ts`. Typecheck: `bun run typecheck`. Lint: `npx eslint <files>` (`bun run lint` crashes here). Build: `bun run build`.
- Commit with `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit`. Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Never run `bun run db:migrate --apply`.
- Every SECURITY DEFINER function sets `search_path = public`. Internal helpers get `REVOKE ALL ... FROM PUBLIC, anon, authenticated`. RPCs get `GRANT EXECUTE ... TO authenticated`.
- "Who may verify" everywhere means `can_keep_books(society_id)`: the committee, the committee member made Accountant, or a CA with `manage_accounts` (spec 5.9).
- Methods are stored as `upi`, `neft_rtgs`, `cheque`, `cash` (existing CHECK). UI labels: `UPI`, `Net banking (NEFT / RTGS / IMPS)`, `Cheque`, `Cash`.
- Exact rules from the spec:
  - UPI UTR: exactly 12 digits.
  - Net banking reference: 6–22 letters or digits.
  - Cheque number: 6 digits. Bank: 2–80 characters. Cheque date: at most 3 months before the date paid; post-dated allowed.
  - Date paid: not in the future and not more than 365 days back.
  - Cheque reference: `CHQ <no> <cheque date YYYYMMDD> <amount with 2 decimals>`.
  - Cash reference: `CASH-<YYYYMMDD>-<6 chars>`.
  - Bank match: a cheque matches on number **and** amount, from the payment date to 15 days after it; other methods keep 3 days.

## Choices (decided here; the spec leaves them open or is out of date)

- **Flat with no owner.** Spec 5.3 says that recording a payment for a flat with no owner fails. Migration 033 since made `payments.user_id` nullable: "the owner who joins takes the payment". `record_payment` follows 033: `user_id` is the active `resident_owner`, else NULL, as `record_bank_receipt` (no `units.current_owner_id` fallback: that is the seller while an owner change waits; final review M3).
- **Function arguments.** Member and committee entries take method details as one JSONB argument, `p_details`, with keys `reference`, `cheque_number`, `cheque_bank`, `cheque_date`, `received_by_user_id`, `received_by_name`.
- **Cleared and Bounced.** These are `verify_payment` on a cheque: approve means Cleared, reject means Bounced. The function sets `cleared_at` / `cleared_by` on approve. On reject it prefixes the notes with `Cheque bounced: `.
- **Withdraw.** Withdrawing sets `status = 'rejected'` and `verification_notes = 'Withdrawn by member'`, with no notification.
- **Waiver arguments.** `verify_payment` gains `p_waive_late_fee BOOLEAN DEFAULT true`. The old 3-argument function is dropped first, so 3-argument calls in SQL and in the app keep working through the default.
- **Who gets notified.** A new helper `payment_verifier_ids(society)` returns the committee admins, plus active members with `is_accountant`, plus professionals holding `manage_accounts`. It replaces `committee_admin_ids` in the payment notification only.

## Review Focus

1. The same cheque entered by the member and again by the committee must be refused as a duplicate (same number, cheque date and amount). Test in Task 2.
2. Pending payments made through the old UPI form before 047 must still verify and keep `entered_as = 'member'`. Test in Task 1.
3. A read-only committee member who is the Accountant must see and verify payments: RLS select plus `verify_payment`. Test in Task 2.
4. A payment dated on or before a year lock or a books-import cut-off must still verify. The ledger re-dates it as today, with no error. Test in Task 3.
5. The committee records cash for a flat with no owner: payment verified, `user_id` NULL, nobody notified, no error. Test in Task 5.

---

### Task 1: Payment details columns, `submit_payment`, `withdraw_payment`, no direct insert

**Files:**
- Create: `src/db/migrations/047_payment_details.sql`
- Create: `tests/db/payment-helpers.mjs`
- Create: `tests/db/payment-entry.test.mjs`
- Modify: every test in `tests/db` that inserts into `payments` inside `asUser(...)` as a resident. They are: bank-ledgers, bank-move, billing, ca-workspace, chart-of-accounts, home, integrity, launch, ledger, notifications, opening-legacy, rls, plus any others `grep -l "INSERT INTO payments" tests/db` shows inside `asUser`. Inserts done with a plain `db.query` (superuser) stay as they are.
- Modify: `src/types/database.ts` (`Payment` gains the new columns)
- Modify: `docs/superpowers/specs/2026-11-23-gate-lite-design.md`, `docs/superpowers/plans/2026-11-23-gate-lite.md` (migration 047 becomes 048; "Never edit 001–046" becomes "Never edit 001–047")

**Interfaces:**
- Produces, on `payments`:
  - `cheque_number VARCHAR(6)`, `cheque_bank VARCHAR(80)`, `cheque_date DATE`
  - `received_by_user_id UUID REFERENCES profiles(id) ON DELETE SET NULL`, `received_by_name VARCHAR(120)`
  - `entered_by UUID REFERENCES profiles(id) ON DELETE SET NULL`
  - `entered_as VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (entered_as IN ('member','committee'))`
  - `cleared_at TIMESTAMPTZ`, `cleared_by UUID REFERENCES profiles(id) ON DELETE SET NULL`
  - `late_fee_waived NUMERIC(12,2) NOT NULL DEFAULT 0`
- Produces, internal: `payment_details_check(p_method TEXT, p_amount NUMERIC, p_payment_date DATE, p_details JSONB, p_society_id UUID) RETURNS TEXT`. It raises the spec's messages and returns the reference to store (UTR, net banking reference, cheque reference or new cash reference).
- Produces, RPC: `submit_payment(p_unit_id UUID, p_method TEXT, p_amount NUMERIC, p_payment_date DATE, p_details JSONB, p_bill_id UUID DEFAULT NULL) RETURNS JSONB` → `{payment_id, payment_number, reference}`.
- Produces, RPC: `withdraw_payment(p_payment_id UUID) RETURNS VOID`.
- Produces: policy `payments_resident_insert` dropped. `payments_select` re-created with `OR can_keep_books(society_id)` added.
- Produces: `tests/db/payment-helpers.mjs` exporting `submitPayment(db, userId, { unitId, method = 'upi', amount, date, details, billId })`, which calls `submit_payment` as that user and returns `payment_id`, and `utr12(n)`, which returns a 12-digit UTR string unique per `n`.

- [ ] **Step 1: Write the failing tests** in `tests/db/payment-entry.test.mjs`. Set up a society with flats 101 and 102, an owner of 101 and a secretary.

```js
test('a member records UPI, net banking, cheque and cash for their flat', ...)
//  upi:       details {reference:'123456789012'} → reference '123456789012', status 'pending_verification', entered_as 'member', entered_by = owner
//  neft_rtgs: details {reference:'HDFCN52026112900001'} → stored as given
//  cheque:    amount 5000, date today, details {cheque_number:'004512', cheque_bank:'HDFC Bank', cheque_date:today}
//             → reference `CHQ 004512 ${yyyymmdd(today)} 5000.00`, cheque columns set
//  cash:      details {received_by_user_id: secretary} → reference matches /^CASH-\d{8}-[A-Z0-9]{6}$/, received_by_user_id set
test('the member may change the amount and pick an earlier date', ...)
//  amount 750 on a 2,685 bill accepted; payment_date = today-10 stored
test('wrong details are refused with the spec messages', ...)
//  UPI 'ABC' → /UTR must be exactly 12 digits/
//  neft 'X1' → /6 to 22 letters or digits/
//  cheque '12' → /Cheque number must be 6 digits/
//  cheque date 4 months before date paid → /cannot be more than 3 months before the date paid/
//  cash with neither received_by → /Choose who received the cash/
//  amount 0 → /more than 0/
//  date tomorrow → /cannot be in the future/
//  date 366 days ago → /more than 365 days ago/
//  method 'bitcoin' → /Choose UPI, Net banking, Cheque or Cash/
test('a member cannot record a payment for a flat that is not theirs', ...)   // unit 102 → /your own flat/
test('the same UTR twice is refused while the first is pending', ...)          // /already been submitted/
test('direct inserts into payments are refused for members', ...)              // asUser INSERT → rejects (RLS)
test('a member withdraws their own pending payment, and only that', ...)
//  withdraw → status 'rejected', verification_notes 'Withdrawn by member'; second withdraw → /Only a pending payment/
//  secretary withdrawing the owner's payment → /only your own payment/
//  the UTR can be submitted again after withdrawing
test('a pending payment made before 047 still verifies and reads as a member entry', ...)
//  insert a pending row with db.query (superuser, no new columns) → entered_as 'member'; verify_payment as secretary → 'verified'
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/payment-entry.test.mjs`. Expected: FAIL (`function submit_payment does not exist`).

- [ ] **Step 3: Write `047_payment_details.sql` part 1.**
  - Columns.
  - Backfill: `entered_by = user_id` where it is NULL.
  - `payment_details_check`.
  - `submit_payment`:
    - The caller needs an active membership on the unit. Otherwise: `You can only record payments for your own flat`.
    - Store `user_id = auth.uid()` and `entered_as = 'member'`.
    - `payment_number` is `PAY-` plus 8 upper-case hex characters.
    - Map the unique violation on `uq_payment_utr_active` to `This reference has already been submitted`.
  - `withdraw_payment`: refuse with `You can withdraw only your own payment` unless `user_id = auth.uid()` and `entered_as = 'member'`. Refuse with `Only a pending payment can be withdrawn` unless the status is pending.
  - Drop the insert policy and re-create `payments_select`.
  - Add a header comment listing what 047 does, in the style of 046.

- [ ] **Step 4: Move the old tests onto `submitPayment` from `payment-helpers.mjs`.** Where a test's UTR is not 12 digits, use `utr12(n)`. Update assertions that read the old UTR text. Keep each test's amounts and bills.

- [ ] **Step 5: Run** `bun run db:bundle`. Then run `payment-entry` and every test file changed in Step 4, one at a time. Expected: all PASS. Also run `consolidated.test.mjs` and `rls.test.mjs`.

- [ ] **Step 6: Update the `Payment` type and the Gate Lite references.** Run `bun run typecheck`. Expected: errors only in `ResidentDashboardPage.tsx`, from its direct insert, which Task 7 replaces. If so, move that insert onto `supabase.rpc('submit_payment', …)` with method `upi` now, so typecheck is clean.

- [ ] **Step 7: Commit** `feat(payments): members record UPI, net banking, cheque or cash with their details (047)`.

### Task 2: Committee records cash or cheque; the Accountant verifies; Cleared and Bounced

**Files:**
- Modify: `src/db/migrations/047_payment_details.sql`
- Create: `tests/db/payment-verify.test.mjs`

**Interfaces:**
- Consumes: Task 1 columns, `payment_details_check`, `tests/db/payment-helpers.mjs`.
- Produces, RPC: `record_payment(p_unit_id UUID, p_method TEXT, p_amount NUMERIC, p_payment_date DATE, p_details JSONB) RETURNS JSONB`.
  - Cash → `{payment_id, status:'verified', receipt_number}`. Cheque → `{payment_id, status:'pending_verification'}`.
  - Requires `can_keep_books`, else `Only the committee or the Accountant can record payments`.
  - Method must be cash or cheque, else `The committee records cash or cheques; UPI and net banking come from the member or the bank statement`.
  - Sets `entered_as = 'committee'` and `entered_by = auth.uid()`. For cash, `received_by_user_id = auth.uid()`.
  - `user_id` comes from Choices ("Flat with no owner").
- Produces: `verify_payment(p_payment_id UUID, p_approve BOOLEAN, p_notes TEXT DEFAULT NULL, p_waive_late_fee BOOLEAN DEFAULT true) RETURNS JSONB`.
  - Drop the 3-argument version first.
  - Permission becomes `can_keep_books`, with the message `Only the committee or the Accountant can verify payments`.
  - On a cheque, approve sets `cleared_at = now()` and `cleared_by = auth.uid()`, and reject stores `Cheque bounced: <reason>`.
  - `p_waive_late_fee` is accepted and ignored until Task 3.
- Produces: `verify_matched_payments` widened to `can_keep_books`, same message.

- [ ] **Step 1: Write the failing tests** in `tests/db/payment-verify.test.mjs`.

```js
test('the treasurer records cash for a flat: verified at once, receipt, Cash in Hand', ...)
//  record_payment(u101,'cash',2685,today,{}) → status 'verified', receipt_number /^RCPT-/, received_by_user_id = treasurer,
//  entered_as 'committee'; ledger: 1100 +2685 for event payment.verified
test('cash above the dues goes to Advance', ...)          // 3000 on 2685 → 2300 credit 315
test('the committee records a cheque: waiting until Cleared', ...)
//  status 'pending_verification'; bill still unpaid; verify_payment(id,true) → 'verified', cleared_at/cleared_by set, bill paid
test('a bounced cheque closes with the reason and leaves the bill unpaid', ...)
//  verify_payment(id,false,'Insufficient funds') → status 'rejected', notes 'Cheque bounced: Insufficient funds'; bill balance unchanged
test('one cheque entered by the member and again by the committee is refused', ...)
//  member submits cheque 004512 / date / 5000; record_payment same → /already been submitted/
test('UPI and net banking cannot be recorded by the committee', ...)   // /The committee records cash or cheques/
test('a resident cannot record or verify payments', ...)              // record → /committee or the Accountant/; verify → same
test('a read-only committee member who is the Accountant sees and verifies payments', ...)
//  committee_member + set_accountant on → SELECT payments returns the pending row; verify_payment → 'verified'
test('a CA with manage_accounts verifies payments', ...)
test('the 3-argument verify_payment call still works', ...)          // SELECT verify_payment(id,true,NULL)
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/payment-verify.test.mjs`. Expected: FAIL (`function record_payment does not exist`).
- [ ] **Step 3: Implement it in 047.** Copy `verify_payment`'s body from 006 and keep its allocation and receipt numbering unchanged.
- [ ] **Step 4: Run** `bun run db:bundle`, then one at a time: `payment-verify`, `payment-entry`, `billing`, `bank-reconciliation`, `ledger`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): the committee records cash or cheques; the Accountant verifies; cheques clear or bounce`.

### Task 3: Late fees follow the payment date; waiver on verify

**Files:**
- Modify: `src/db/migrations/047_payment_details.sql`
- Create: `tests/db/late-fee-cover.test.mjs`

**Interfaces:**
- Consumes: Task 2 `verify_payment`.
- Produces, internal: `payment_cover(p_unit_id UUID, p_payment_ids UUID[]) RETURNS TABLE (bill_id UUID, covered NUMERIC)`.
- Produces, internal: `late_fee_amount(p_society_id UUID, p_uncovered NUMERIC) RETURNS NUMERIC`. A flat fee is the full amount if `p_uncovered > 0`, else 0. A percentage fee is `round(p_uncovered * rate / 100, 2)`. `none` gives 0.
- Produces, RPC: `payment_late_fee_waiver(p_payment_id UUID) RETURNS JSONB` → `[{bill_id, bill_number, amount}]`, with amounts > 0 only. Requires `can_keep_books`.
- Produces: `run_late_fees(p_society_id UUID, p_as_of DATE)` re-created with coverage. Same signature, so `apply_late_fees` and the cron job are untouched.
- Produces: `verify_payment` applies the waiver when `p_waive_late_fee` and the payment is approved. It returns `late_fee_waived` in its JSON and stores it on the payment.
- Produces, journal: event `bill.late_fee_waived` (event id = bill id), Dr 4100 / Cr 1200, with the flat as party, in the same way `ledger_post_late_fee` posts the fee.

`payment_cover` algorithm (both callers use it):

```
need(b) = greatest(b.balance_due - b.interest_or_late_fee, 0)   -- what the bill owes before its fee
bills   = the unit's bills with status in ('issued','partially_paid','overdue'), not cancelled
for each payment p in p_payment_ids ordered by payment_date, created_at:
    remaining = p.amount
    for each bill b ordered by (b.id = p.bill_id) DESC, due_date, bill_date, bill_number:
        exit when remaining <= 0
        give = least(remaining, need(b) - covered(b))
        if give <= 0: continue
        remaining -= give            -- the rupee is spent here even if it does not count as on time
        if p.payment_date <= b.due_date: covered(b) += give
return (bill_id, covered) for covered > 0
```

- Nightly: for each bill the loop is about to charge, `covered` comes from `payment_cover(unit, <all pending payments of the unit>)`. The fee is `late_fee_amount(society, need(b) - covered)`. The bill is still marked overdue as today. If the fee is 0, `late_fee_applied_at` stays NULL, so a later rejection lets the next night charge it.
- Waiver: for each bill with `late_fee_applied_at IS NOT NULL` and `interest_or_late_fee > 0`, compute `covered` from `payment_cover(unit, ARRAY[this payment])`. The waiver is `greatest(b.interest_or_late_fee - late_fee_amount(society, need(b) - covered), 0)`. Apply it before allocation: reduce `interest_or_late_fee`, `total_amount` and `balance_due`, post the journal, and add it to the audit log.

- [ ] **Step 1: Write the failing tests** in `tests/db/late-fee-cover.test.mjs`. Use a society with a 10% late fee, a bill of 2,685 due D, and `run_late_fees(society, D+1)` called directly as superuser.

```js
test('a pending payment dated on or before the due date stops the late fee', ...)       // fee 0, late_fee_applied_at NULL
test('a payment dated after the due date does not', ...)                                // fee 268.50
test('part of the bill covered: the percentage fee is on the rest', ...)                // 1000 on time → fee 168.50
test('a flat fee is charged in full when anything is uncovered', ...)                   // settings flat 100; 1000 on time → 100
test('one payment is not counted twice across two bills', ...)
//  bills 2685 (due D) and 2685 (due D+5); one on-time payment 2685 → first bill no fee, second charged when overdue
test('a rejected on-time payment lets the next night charge the fee', ...)
test('verifying a late-reported on-time payment offers and applies the waiver', ...)
//  fee charged first; then member submits payment dated D-1; payment_late_fee_waiver → [{amount: 268.50}];
//  verify_payment(id,true) → late_fee_waived 268.50; bill paid in full; ledger 4100 net 0 for the bill; payment.late_fee_waived 268.50
test('the waiver can be refused', ...)                                                  // p_waive_late_fee false → fee stays, late_fee_waived 0
test('a payment dated after the due date gets no waiver', ...)                          // payment_late_fee_waiver → []
test('a payment dated inside a locked year still verifies', ...)
//  lock the year (or approved import cut-off) covering the payment date → verify succeeds; journal re-dated with the lock note
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/late-fee-cover.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement it in 047.** Copy `run_late_fees` from 010 and change only how the fee is computed.
- [ ] **Step 4: Run** `bun run db:bundle`, then one at a time: `late-fee-cover`, `payment-verify`, `billing`, `launch`, `ledger`, `party-ledgers`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): late fees follow the payment date; the committee can waive a fee charged before an on-time payment was reported`.

### Task 4: Bank statement match for cheques; bank paths verify for the Accountant

**Files:**
- Modify: `src/db/migrations/047_payment_details.sql`
- Create: `tests/db/payment-bank-match.test.mjs`

**Interfaces:**
- Consumes: Tasks 2–3 (`verify_payment`, `payment_cover`).
- Produces: `match_bank_lines(p_society_id UUID)` re-created from 023.
  - A credit matches a pending **cheque** payment whose `cheque_number` appears in `bank_line_text`, with the same amount, when `transaction_date` falls between `payment_date` and `payment_date + 15`. It sets `match_method = 'cheque'`.
  - The same-amount suggestion window is 15 days for cheques and stays 3 days otherwise.
- Produces, internal: `payment_verify(p_payment_id UUID, p_notes TEXT, p_waive BOOLEAN, p_paid_on DATE) RETURNS JSONB`. This is the approve path of `verify_payment`, moved out. The waiver uses `p_paid_on` in place of the payment's date. `verify_payment` calls it with `payment_date`.
- Produces: `verify_matched_payments(p_society_id UUID)`.
  - Each matched pending payment goes through `payment_verify(..., true, <bank line transaction_date>)`. A matched cheque also gets `cleared_at` / `cleared_by`.
  - The JSON result keeps its keys and adds `late_fee_waived`.
- Produces: `record_bank_receipt` re-created from 033. It verifies at once when `can_keep_books`, with the same note text. The "waiting for the committee to verify" branch remains only for callers who may match but not verify.

- [ ] **Step 1: Write the failing tests** in `tests/db/payment-bank-match.test.mjs`.

```js
test('a statement credit with the cheque number and amount matches the cheque', ...)
//  member cheque 004512 5000 dated today-2; statement line 'CHQ DEP 004512 RAVI' 5000 dated today → match_kind 'payment', match_method 'cheque'
test('the number without the amount does not match', ...)
test('a cheque credit 20 days later is not matched or suggested', ...)
test('verify all matched clears the cheque', ...)                // status verified, cleared_at set
test('verify all matched waives a late fee by the bank date', ...)  // bank date <= due date → waiver applied
test('the Accountant (committee member) verifies all matched', ...)
test('the Accountant records an unknown credit for a flat and it is verified at once', ...)
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/payment-bank-match.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement it in 047**, copying from 023 / 017 / 033.
- [ ] **Step 4: Run** `bun run db:bundle`, then one at a time: `payment-bank-match`, `bank-reconciliation`, `bank-ledgers`, `flat-bills`, `ca-workspace`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): bank match finds cheques; the Accountant verifies from the statement`.

### Task 5: Notifications per method

**Files:**
- Modify: `src/db/migrations/047_payment_details.sql`
- Modify: `tests/db/notifications.test.mjs` (add tests at the end)

**Interfaces:**
- Produces, internal: `payment_verifier_ids(p_society_id UUID) RETURNS UUID[]` (see Choices).
- Produces: `trg_notify_payment()` re-created from 030. Titles:

| Event | To | Title | Body |
|---|---|---|---|
| member's pending UPI / net banking | verifiers except `entered_by` | `Payment to verify: Flat <no> · <₹>` | NULL |
| member's pending cheque, or committee cheque | verifiers except `entered_by` | `Cheque to clear: Flat <no> · <₹>` | NULL |
| member's pending cash | verifiers except `entered_by` and the named person | `Cash to confirm: Flat <no> · <₹>` | NULL |
| member's pending cash naming someone | `received_by_user_id` | `Cash from Flat <no>: <₹>` | `Did you receive it? Verify it in Payments.` |
| committee cash, verified at insert | `user_id` (if not NULL) | `Payment recorded` | `<₹> for Flat <no> · receipt <RCPT>` |
| cheque verified | `user_id` | `Cheque cleared` | `<₹> for Flat <no> · receipt <RCPT>` |
| other verified | `user_id` | `Payment verified` | as today |
| cheque rejected | `user_id` | `Cheque bounced` | the reason after `Cheque bounced: ` |
| rejected `Withdrawn by member` | nobody | | |
| other rejected | `user_id` | `Payment rejected` | as today |

All of them use kind `payment_to_verify` / `payment_result` and link `payments`, as today.

- [ ] **Step 1: Add failing tests** to `notifications.test.mjs`, one per table row. One of them is the Review Focus 5 case: committee cash for a flat with no owner verifies with `user_id` NULL and creates no member notification.
- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/notifications.test.mjs`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement it in 047.**
- [ ] **Step 4: Run** `bun run db:bundle`, then one at a time: `notifications`, `payment-verify`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): notifications say how the flat paid`.

### Task 6: `src/lib/payment-details.ts` (pure helpers)

**Files:**
- Create: `src/lib/payment-details.ts`
- Create: `tests/unit/payment-details.test.ts`

**Interfaces:**
- Produces:
  - `PAYMENT_METHODS: { key: PaymentMethod; label: string }[]`, with `PaymentMethod = 'upi' | 'neft_rtgs' | 'cheque' | 'cash'` and the labels from Global Constraints.
  - `interface PaymentForm { method: PaymentMethod; amount: string; date: string /* YYYY-MM-DD */; reference: string; chequeNumber: string; chequeBank: string; chequeDate: string; receivedByUserId: string; receivedByName: string }`
  - `paymentFormProblem(f: PaymentForm, today: string): string | null` returns the same messages as `payment_details_check`, so the form stops before the server does.
  - `paymentDetails(f: PaymentForm): Record<string, string>` returns the `p_details` JSON with empty keys left out.
  - `methodLine(p: Pick<Payment, 'payment_method' | 'transaction_reference_utr' | 'cheque_number' | 'cheque_bank' | 'cheque_date' | 'received_by_name'> & { receivedBy?: string | null }): string`:
    - `UPI · UTR 123456789012`
    - `Net banking · UTR HDFC…`
    - `Cheque no. 004512 · HDFC Bank · dated 29-11-2026`
    - `Cash · received by Asha Secretary`
  - `paymentStatusLabel(p: Pick<Payment, 'status' | 'payment_method' | 'verification_notes'>): string`:
    - pending cheque → `Waiting to clear`
    - pending other → `Waiting for verification`
    - verified → `Verified`
    - rejected with `Cheque bounced: …` → `Cheque bounced`
    - `Withdrawn by member` → `Withdrawn`
    - other rejected → `Rejected`
  - `extraNote(amount: number, outstanding: number): string | null` → `₹X more than due will be kept as an advance for future bills` when amount > outstanding.

- [ ] **Step 1: Write failing unit tests.** Cover every message, every `methodLine` and `paymentStatusLabel` case, `paymentDetails` leaving out empty keys, and `extraNote`.
- [ ] **Step 2: Run** `node --test tests/unit/payment-details.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the unit test, `bun run typecheck` and `npx eslint src/lib/payment-details.ts tests/unit/payment-details.test.ts`. Expected: PASS and clean.
- [ ] **Step 5: Commit** `feat(payments): form rules, receipt line and status labels for payment details`.

### Task 7: Member screens — record a payment, withdraw, receipt, Committee link

**Files:**
- Modify: `src/views/resident/ResidentDashboardPage.tsx`
- Modify: `src/views/receipt/ReceiptPage.tsx`
- Create: `src/components/PaymentDetailsForm.tsx` (shared by Tasks 7 and 8)

**Interfaces:**
- Consumes: Task 6 helpers; RPCs `submit_payment` and `withdraw_payment`.
- Produces: `PaymentDetailsForm` props: `{ value: PaymentForm; onChange: (f: PaymentForm) => void; methods: PaymentMethod[]; committee: { user_id: string; name: string }[]; showUpiButton?: { upiLink: string } }`.
  - The form renders the method choice, amount, date and the method's fields.
  - Cash shows a "Handed to" select listing the committee plus `Someone else`, which reveals a name field.

- [ ] **Step 1: Pay dialog.** The resident pay dialog becomes "Record a payment" using `PaymentDetailsForm` with all four methods.
  - Amount is prefilled with the outstanding total, or the chosen bill's balance. Date is prefilled with today.
  - UPI keeps the existing "Pay via UPI" link (`buildUpiLink` with the entered amount).
  - `extraNote` shows under the amount.
  - Submit calls `submit_payment`. Server errors show inside the dialog.
- [ ] **Step 2: Payment list.** Each row shows `paymentStatusLabel` and `methodLine`. A pending member entry gets a **Withdraw** button, with confirmation via the existing `confirmDialog`/`promptDialog` pattern, that calls `withdraw_payment`.
- [ ] **Step 3: Committee link.** Add a **Committee** link to `/society` in the resident header, shown when the user has a committee role (`COMMITTEE_ROLES`) in the active society.
- [ ] **Step 4: Receipt page.**
  - The "Mode" row uses `methodLine`.
  - Add a `Recorded by the committee` row when `entered_as = 'committee'`.
  - Add a `Late fee waived` row when `late_fee_waived > 0`.
  - Select the new columns, and for cash the receiver's name (`received_by_name`, or the profile name of `received_by_user_id`).
- [ ] **Step 5: Run** `bun run typecheck`, `npx eslint` on the changed files, `node --test tests/unit/payment-details.test.ts` and `bun run build`. Expected: clean.
- [ ] **Step 6: Commit** `feat(payments): members record any payment method, withdraw a pending entry, and see it on the receipt`.

### Task 8: Committee and Accountant screens — record payment, Cleared/Bounced, waiver, My flat

**Files:**
- Modify: `src/views/society/tabs/PaymentsTab.tsx`
- Modify: `src/views/society/SocietyDashboardPage.tsx`
- Modify: `src/views/professional/ProfessionalDashboardPage.tsx`
- Modify: `src/lib/society-nav.ts` only if the My flat link is added through the nav. A sidebar footer link is preferred, so this file may stay untouched.

**Interfaces:**
- Consumes: Task 6 helpers, `PaymentDetailsForm` (Task 7), and the RPCs `record_payment`, `verify_payment(…, p_waive_late_fee)` and `payment_late_fee_waiver`.
- Produces: `PaymentsTab` prop `canVerify: boolean`.
  - Society dashboard passes `!readOnly || isAccountant`.
  - Professional dashboard passes `permissions.includes('manage_accounts')`.

- [ ] **Step 1: Record payment.** Add a **Record payment** button and dialog to `PaymentsTab`.
  - Flat select, then `PaymentDetailsForm` with methods `['cash','cheque']`. For cash, "Handed to" is hidden, because the recorder is the receiver.
  - Before saving, list the flat's pending payments (amount, date, `methodLine`), each with **Verify this one**. That runs the normal verify flow and closes the dialog.
  - Save calls `record_payment`. Cash shows the receipt link on success.
- [ ] **Step 2: Verify buttons.** Pending cheque rows show **Cleared** / **Bounced** instead of **Verify** / **Reject**. Bounced asks for a reason, using the existing reject prompt.
  - Before approving any pending row, call `payment_late_fee_waiver`. If it returns bills, show "Remove ₹X of the late fee on bill B-…", one tick-box for all, ticked by default. Pass the box's value as `p_waive_late_fee`.
  - Keep the existing bank-account step (`asksBank` / `set_payment_bank`) before approving.
- [ ] **Step 3: Accountant access.** Hide the Verify / Cleared / Record buttons when `!canVerify`.
  - In `SocietyDashboardPage`, pass `canVerify`, and pass `canVerify={!readOnly || isAccountant}` to `BankReconciliation`.
  - In `ProfessionalDashboardPage`, add a `payments` tab ("Payments received") that renders `PaymentsTab` with `canVerify` for `manage_accounts`.
  - Its `BankReconciliation` gets `canVerify={permissions.includes('manage_accounts')}`.
- [ ] **Step 4: My flat link.** In the society sidebar footer, add a **My flat** link to `/resident`. Show it when the user has an active membership with a `unit_id` in the active society.
- [ ] **Step 5: Run** `bun run typecheck`, `npx eslint` on the changed files, `node --test tests/unit/payment-details.test.ts` and `bun run build`. Expected: clean.
- [ ] **Step 6: Commit** `feat(payments): committee and Accountant record cash and cheques, clear or bounce cheques, waive late fees; My flat link`.

### Task 9: Whole-branch check

- [ ] **Step 1:** Run every `tests/db/*.test.mjs` file one at a time with `TZ=UTC`, then `node --test "tests/unit/*.test.ts"`, `bun run typecheck`, `npx eslint .` and `bun run build`. Expected: all pass. Lint should show 0 errors; the 4 old `img` warnings are allowed.
- [ ] **Step 2:** If anything fails, fix it with a failing test first, then commit `fix(payments): …`.

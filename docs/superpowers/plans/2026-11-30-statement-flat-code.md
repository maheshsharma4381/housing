# Statement Flat Code Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every flat gets a permanent pay code that travels in the app's UPI note, so a bank statement import can tell which flat a credit belongs to without a payment gateway.

**Architecture:** One migration, `048_statement_flat_code.sql`, adds the work in four parts:
- `units.pay_code`, with a trigger that issues codes and a backfill for existing flats;
- `bill_document` and the UPI-note builders, which put the code in the note;
- `match_bank_lines`, which learns a flat-code match (auto) and a sender-name match (suggestion);
- `submit_payment`, which refuses a member entry that duplicates a statement payment.

Each part is re-created from the latest version of the function it changes.

**Tech Stack:** Supabase Postgres (plpgsql, RLS), Next.js 15 / React 19, PGlite DB tests (`node --test`), Node 24 unit tests.

**Spec:** `docs/superpowers/specs/2026-11-30-statement-flat-code-design.md`

## Global Constraints

- **Migration:** `src/db/migrations/048_statement_flat_code.sql` must be re-runnable (`IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP ... IF EXISTS`). Never edit 001–047.
- **Copied functions:** copy each changed function verbatim from its latest migration, then change only what the task says. The latest versions are:
  - `match_bank_lines`, `submit_payment`, `record_bank_receipt`: 047
  - `bill_document`: 038
  - `confirm_bank_suggestion`: 017
- **Bundle:** after every SQL change, run `bun run db:bundle` and commit `ALL_MIGRATIONS_CONSOLIDATED.sql`.
- **Running tests:**
  - DB tests run one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs`.
  - Unit tests: `node --test tests/unit/<file>.test.ts`.
  - Typecheck: `bun run typecheck`. Lint: `npx eslint <files>` (`bun run lint` crashes). Build: `bun run build`.
- **Commits:** use `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit`. End the message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Never run `bun run db:migrate --apply`.
- **Pay code format:** `SV` + 4 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`. It is unique on `(society_id, pay_code)` and never changes.
- **UPI note:** `"<code> Flat <flat no>"`, plus `" <bill no>"` when a bill is chosen. Cut it to 50 characters; the code always survives the cut.
- **Narration normalisation:** `regexp_replace(bank_line_text(line), '[^A-Z0-9]', '', 'g')`. `bank_line_text` is already upper case.
- **Exact strings:**
  - `match_method = 'flat_code'`
  - `suggested_kind = 'flat'`
  - the refusal message `The bank statement already shows this payment for your flat`
  - the label `auto (flat code)`
  - the name-match condition: every word of 3 or more letters of one name, exactly one flat.
- **Copy:** UI copy is English only.

## Review Focus

1. A narration that splits or wraps the code ("SV 7K3Q", "SV-7K3Q", "UPI/SV7K3QFLATT101/…") still matches the right flat. Tested in Task 2.
2. A credit already matched by the member's UTR never also creates a code-match payment. Tested in Task 2.
3. A narration with a 12-digit UTR that a member already used for a different amount must not abort the whole import with a unique-violation error. That line falls through to the next step. Tested in Task 2.
4. Two flats' codes in one narration, or a sender name shared by two flats, never auto-match or suggest. Tested in Task 2.
5. A flat transfer (043) or an owner change keeps the flat's pay code. Re-running 048 keeps existing codes. Tested in Task 1.

---

### Task 1: Pay code on every flat, on the bill, and Gate Lite to 049

**Files:**
- Create: `src/db/migrations/048_statement_flat_code.sql` (section 1)
- Create: `tests/db/flat-code.test.mjs`
- Modify: `src/types/database.ts` (`Unit.pay_code: string`)
- Modify: `docs/superpowers/specs/2026-11-23-gate-lite-design.md`, `docs/superpowers/plans/2026-11-23-gate-lite.md`. Change every `048_gate_lite.sql` to `049_gate_lite.sql`, and "Never edit 001–047" to "Never edit 001–048".

**Interfaces:**
- **Produces:**
  - Column `units.pay_code VARCHAR(6)` and unique index `uq_units_pay_code ON units (society_id, pay_code)`.
  - Internal `new_pay_code(p_society_id UUID) RETURNS TEXT`. It returns a code not yet used in that society, retrying random picks.
  - Trigger `trg_unit_pay_code` BEFORE INSERT OR UPDATE OF pay_code ON units:
    - On INSERT with NULL, set the code from `new_pay_code`.
    - On UPDATE that changes a non-NULL code, raise `A flat's pay code never changes`.
  - Backfill: every unit with NULL `pay_code` gets one, through a loop that calls `new_pay_code`.
  - `bill_document(p_bill_id UUID)`, re-created from 038, adds `'pay_code', v_unit.pay_code` to its `flat` object.

- [ ] **Step 1: Write the failing tests** in `tests/db/flat-code.test.mjs`. Set up a society with 3 flats through `bulk_upsert_units`.

```js
test('every flat gets a pay code: SV plus 4 safe characters, unique in the society', ...)
//  all three match /^SV[2-9A-HJ-NP-Z]{4}$/ and are distinct
test('a flat added later gets its own code', ...)
test('a pay code never changes', ...)          // UPDATE units SET pay_code='SVAAAA' → /never changes/
test('a flat transfer keeps the code', ...)    // run the 043 transfer flow (see tests/db/transfer.test.mjs) → code unchanged
test('re-running 048 keeps existing codes', ...) // applyMigration(db, '048_statement_flat_code.sql') again → same codes
test('the bill document carries the flat pay code', ...) // generate a bill, bill_document(id) -> flat.pay_code equals the unit's code
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/flat-code.test.mjs`. Expected: FAIL, because column `pay_code` does not exist.
- [ ] **Step 3: Implement section 1 of 048.** Write a header comment in the style of 047. Then the column, index, function, trigger and backfill, and `bill_document`.
- [ ] **Step 4: Run** `bun run db:bundle`, then each of these one at a time: `flat-code`, `flat-bills`, `transfer`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** with the message `feat(payments): every flat gets a permanent pay code (048)`.

### Task 2: Statement match by flat code and by sender name

**Files:**
- Modify: `src/db/migrations/048_statement_flat_code.sql` (section 2)
- Create: `tests/db/statement-flat-code.test.mjs`

**Interfaces:**
- **Consumes:** `units.pay_code` (Task 1).
- **Produces:**
  - Internal `flats_by_code(p_society_id UUID, p_text TEXT) RETURNS UUID[]`: the unit ids whose `pay_code` appears in the normalised text.
  - Internal `flats_by_name(p_society_id UUID, p_text TEXT) RETURNS UUID[]`: the unit ids with at least one active `resident_owner` or `resident_tenant` member whose `profiles.full_name` has every word of 3 or more letters present as a word in `upper(p_text)`. Names with no such word never match.
  - Internal `statement_payment(p_line bank_transactions, p_unit_id UUID) RETURNS UUID`. It inserts a **pending** payment and returns its id, or NULL when the line's 12-digit UTR is already held by an active payment. The payment has:
    - method `upi`;
    - reference = the line's 12-digit UTR, else `'BANK-' || left(p_line.id::text, 8)`;
    - `payment_number` in `record_bank_receipt`'s `BNK-` form;
    - `user_id` = the active `resident_owner`, else NULL;
    - `entered_as` = 'committee', `entered_by` = `auth.uid()`;
    - `payment_date` = the line's `transaction_date`;
    - `bank_account_id` = the line's account.
  - CHECK `bank_transactions_match_method_check` re-added with `'flat_code'`.
  - CHECK `bank_transactions_suggested_kind_check` re-added with `'flat'`.
  - `match_bank_lines(p_society_id UUID)`, re-created from 047. For an unmatched credit, after the UTR and cheque blocks and before the same-amount suggestion:
    1. If `flats_by_code` returns exactly one unit and `statement_payment` returns an id, link the line the way the UTR block does, but with `match_method = 'flat_code'`, then count it as matched.
    2. Otherwise, if `flats_by_name` returns exactly one unit, set `suggested_kind = 'flat'` and `suggested_id = <unit>`, then count it as suggested.
    3. Otherwise, continue to the existing same-amount suggestion.
  - `confirm_bank_suggestion(p_line_id UUID)`, re-created from 017. When `suggested_kind = 'flat'` it returns `record_bank_receipt(p_line_id, suggested_id)`. Other kinds behave as before.

- [ ] **Step 1: Write the failing tests** in `tests/db/statement-flat-code.test.mjs`. Build the society, flats and members as `tests/db/payment-bank-match.test.mjs` does, and import statement lines with `import_bank_statement`. Use dates relative to India's today.

```js
test('a credit whose narration carries a flat code is matched to that flat as a pending payment', ...)
//  narration `UPI/123456789012/${code} Flat T-101/RAVI` → match_kind 'payment', match_method 'flat_code';
//  the payment: unit = that flat, status pending_verification, reference '123456789012', entered_as 'committee'
test('the code is found with spaces, dashes or other text glued to it', ...)
//  'SV 7K3Q' style split, `${code.slice(0,2)}-${code.slice(2)}`, and `UPI${code}FLATT101` all match
test('verify all matched verifies a flat-code payment', ...)            // status verified, receipt issued
test('a credit already matched by the member UTR makes no second payment', ...)
test('two codes in one narration do not auto-match', ...)               // no flat_code match; falls through
test('a UTR already used by another active payment does not abort the import', ...)
//  member entered utr X for 500; statement credit 900 with utr X and flat code → import succeeds, line not flat_code-matched
test('no code: a sender name matching one flat becomes a suggestion', ...)
//  owner profile 'Ravi Kumar'; narration 'NEFT RAVI KUMAR S' → suggested_kind 'flat', suggested_id = unit
test('a name shared by two flats is not suggested', ...)
test('confirming a flat suggestion records and verifies the payment', ...) // confirm_bank_suggestion → status verified
test('match_bank_lines still matches UTRs, cheques and vendor debits as before', ...) // one each, unchanged results
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/statement-flat-code.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement section 2 of 048.**
- [ ] **Step 4: Run** `bun run db:bundle`, then each of these one at a time: `statement-flat-code`, `payment-bank-match`, `bank-reconciliation`, `bank-ledgers`, `ca-workspace-moves`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** with the message `feat(payments): bank statement matches a credit to its flat by pay code, and suggests by sender name`.

### Task 3: A member entry cannot duplicate a statement payment

**Files:**
- Modify: `src/db/migrations/048_statement_flat_code.sql` (section 3)
- Modify: `tests/db/statement-flat-code.test.mjs` (add tests)

**Interfaces:**
- **Consumes:** `statement_payment` (Task 2).
- **Produces:** `submit_payment(...)`, re-created from 047 with the same signature.
  - Before inserting, it raises `The bank statement already shows this payment for your flat` when another payment exists that has:
    - the same `unit_id` and `amount`;
    - `status IN ('pending_verification','verified')`;
    - `entered_as = 'committee'`;
    - a `bank_transactions` row with `reconciled_payment_id` pointing at it;
    - `abs(payment_date - p_payment_date) <= 3`.

- [ ] **Step 1: Add failing tests.**

```js
test('a member entry after a flat-code match with no UTR is refused', ...)
//  statement credit with code, no 12-digit number → BANK- reference payment; member submits same amount, date ±2 → /already shows this payment/
test('a different amount or a date 4+ days away is accepted', ...)
test('a member UTR entry after a UTR-bearing flat-code match is refused as a duplicate reference', ...) // /already been submitted/
```

- [ ] **Step 2: Run** the file. Expected: the new tests FAIL.
- [ ] **Step 3: Implement section 3.**
- [ ] **Step 4: Run** `bun run db:bundle`, then each of these one at a time: `statement-flat-code`, `payment-entry`, `consolidated`. Expected: PASS.
- [ ] **Step 5: Commit** with the message `feat(payments): a member cannot record again a payment the bank statement already gave the flat`.

### Task 4: UPI note carries the code; screens show it

**Files:**
- Create: `src/lib/upi-note.ts`
- Create: `tests/unit/upi-note.test.ts`
- Modify: `src/views/resident/ResidentDashboardPage.tsx` (the `upiNote` line, ~231)
- Modify: `src/views/bill/BillPage.tsx:55`
- Modify: `src/components/BankReconciliation.tsx`
- Modify: `src/views/society/tabs/UnitsTab.tsx`

**Interfaces:**
- **Consumes:** `units.pay_code`; `bill_document` → `flat.pay_code`; `match_method 'flat_code'`; `suggested_kind 'flat'`.
- **Produces:** `upiNote(o: { payCode?: string | null; flatNumber?: string | null; billNumber?: string | null }): string`.
  - The parts are joined with single spaces: `[payCode, flatNumber && 'Flat ' + flatNumber, billNumber]`, with empty parts left out.
  - The result is cut to 50 characters, keeping the code whole.

- [ ] **Step 1: Write failing unit tests.**

```ts
upiNote({ payCode: 'SV7K3Q', flatNumber: 'T-101', billNumber: 'B-12' }) === 'SV7K3Q Flat T-101 B-12'
upiNote({ payCode: 'SV7K3Q', flatNumber: 'T-101' }) === 'SV7K3Q Flat T-101'
upiNote({ flatNumber: 'T-101', billNumber: 'B-12' }) === 'Flat T-101 B-12'
upiNote({ payCode: 'SV7K3Q', flatNumber: 'A'.repeat(60) }).startsWith('SV7K3Q ') && length <= 50
```

- [ ] **Step 2: Run** `node --test tests/unit/upi-note.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Then wire it in:
  - **ResidentDashboardPage:** `upiNote({ payCode: myUnit?.pay_code, flatNumber: myUnit?.unit_number, billNumber: noteBill?.bill_number })`.
  - **BillPage:** `tn` uses `upiNote({ payCode: doc.flat.pay_code, flatNumber: doc.flat.number, billNumber: b.number })`.
  - **BankReconciliation:**
    - Add `'flat'` to the `suggested_kind` type.
    - Show `match_method 'flat_code'` as `auto (flat code)`.
    - Show a `'flat'` suggestion as `Suggested: Flat <unit number> (name)`, with the existing confirm button.
    - Unit numbers come from the flats list the screen already loads for recording a credit. Load units if it has none.
  - **UnitsTab:** each flat card shows `Pay code <code>` to anyone who sees the committee screens.
- [ ] **Step 4: Run** the unit test, `bun run typecheck`, `npx eslint` on the changed files, and `bun run build`. Expected: clean.
- [ ] **Step 5: Commit** with the message `feat(payments): the UPI note carries the flat's pay code; statement screens show code matches`.

### Task 5: Whole-branch check

- [ ] **Step 1: Run the full check.** Run every `tests/db/*.test.mjs` file one at a time with `TZ=UTC`. Then run `node --test "tests/unit/*.test.ts"`, `bun run typecheck`, `npx eslint .` and `bun run build`. Expected: all pass. Lint shows 0 errors.
- [ ] **Step 2: If anything fails,** write a failing test first, then fix it and commit with `fix(payments): …`.

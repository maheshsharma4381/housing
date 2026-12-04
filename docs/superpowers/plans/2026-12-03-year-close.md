# Closing a year — Implementation Plan (Part 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Manager sees one database-computed year-end checklist; the auditor (or the Secretary when no auditor is on Sahvaas) marks "Audit complete" with the report; another committee member approves; the year locks with the audit on record; a later correction lands in the next year as a "Prior period item".

**Architecture:** Migration `053_year_close.sql` adds the checklist (`year_end_items` internal, `year_end_checklist` readable), three small tables (TDS returns, bank confirmation, let-gos), the audit record `year_audits`, `mark_audit_complete` (which creates today's `year_lock` adjustment proposal), stricter `lock_financial_year` / `decide_adjustment`, and a `prior_period` adjustment kind posting as `adjustment.prior_period` against ledger 5950. The app replaces `YearLockPanel` with a `YearClosePanel` on the society "Audit & Year Close" tab and the CA portal's adjustments tab, adds a Prior period form to `AdjustmentsPanel`, a "Prior period" chip in the Day Book and a "Prior period items" line in the I&E. Pure helpers live in `src/lib/year-close.ts`.

**Tech Stack:** Next.js 15, React 19, Tailwind v4 tokens, Supabase Postgres + RLS, PGlite DB tests (`tests/db/harness.mjs`), `node --test` unit tests.

**Spec:** `docs/superpowers/specs/2026-12-03-year-close-design.md`

## Global Constraints

- New migration file `src/db/migrations/053_year_close.sql` (Free-plan removal is 054, Gate Lite 055; now 056). After every change to it run `node scripts/build-sql.mjs` to rebuild `ALL_MIGRATIONS_CONSOLIDATED.sql`. Never run `bun run db:migrate --apply`; the owner applies live SQL himself.
- Every function redefined in 053 starts from its latest body (search `ALL_MIGRATIONS_CONSOLIDATED.sql` for the last `CREATE OR REPLACE FUNCTION public.<name>`) with a `-- from 0NN_…; + <change>` comment, and changes only what the task names.
- Every DB function `SECURITY DEFINER SET search_path = public` with an explicit permission check (internal helpers: `REVOKE ALL … FROM PUBLIC, anon, authenticated`); every new table `ENABLE ROW LEVEL SECURITY` with a select policy and no direct write policy.
- DB tests one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs` (low RAM). Unit tests one at a time: `node --test tests/unit/<file>.test.ts`; lib files imported by node tests use explicit `.ts` import extensions and stay pure (no React, no supabase import).
- `bun run typecheck`; `npx eslint <changed files>` (never `bun run lint`).
- Commits: `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit …`, message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Do not switch branches.
- FY = 1 April – 31 March; `fy_end` is always a 31 March. "Today" is IST: `ist_today()` in SQL, `todayIST()` in the app. FY labels `FY 2025-26` (SQL helper `fy_label_of(DATE)`, app `fyLabel(fyFor(…))` from `src/lib/period.ts`).
- Roles: **Secretary** = active membership role `secretary` or `society_admin` (not Chairman / Treasurer). **Auditor** = `society_professional_access` row with role `auditor`, `status = 'active'`, `revoked_at IS NULL`, `expires_at IS NULL OR expires_at > now()`, on a society with `society_has_feature(…, 'ca_portal')`. **Keeps the books** = `can_keep_books()`. **Approver** = `is_society_approver()`.
- App UI English only. Copy verbatim from the spec: item names `Payments verified`, `Bank reconciled`, `Depreciation posted`, `TDS deposited`, `TDS returns filed`, `No vendor bill stuck`, `No decision pending`; states `Done` (green), `Open` (red), `Not needed` (grey), `Let go` (amber); manual bank button `Bank reconciled outside Sahvaas`; `Audit complete`; screen `Audit & Year Close`; I&E line `Prior period items`; Day Book chip `Prior period`; ledger `Prior Period Items`; TDS form `26Q`.
- Builder copy (keep identical across tasks): section headings `Year-end checklist`, `TDS returns (26Q)`, `Audit complete`, `Locked years`; buttons `Let go`, `Withdraw`, `Mark audit complete`, `Save`; let-go placeholder `Why can this go? (at least 10 characters)`; adjustment tab `Prior period`; proposal line `Corrects FY 2024-25`.
- The old "Propose locking FY…" button goes: `src/components/YearLockPanel.tsx` is deleted; the app never calls `lock_financial_year`.

## Review Focus

1. Something reopens between Audit complete and approval (a member submits a payment dated in the FY, or the Secretary withdraws a let-go) → the approval is refused naming the open items and no lock row is written. Test in Task 2.
2. The Secretary is the only committee approver and there is no auditor → marking would create a lock nobody may approve → `mark_audit_complete` refuses up front. Test in Task 2.
3. A Pro society that never imported a bank statement for the FY → `Bank reconciled` is Open (not silently Done) until someone confirms "Bank reconciled outside Sahvaas". Test in Task 1.
4. A prior period item is waiting when its own year gets locked → approval is refused by the lock trigger; nothing posts into a locked year. Test in Task 3.
5. An audit report path or TDS return file path pointing at another society's folder (or outside `audit/` / `tds-returns/`) → refused by the function and by storage RLS. Tests in Tasks 1 and 2.

---

### Task 1: Year-end checklist, TDS returns, bank confirmation, let go (053 part A)

**Files:**
- Create: `src/db/migrations/053_year_close.sql`, `tests/db/year-close-helpers.mjs`
- Test: `tests/db/year-end-checklist.test.mjs`

**Interfaces:**
- Produces (SQL):
  - `fy_label_of(p_fy_end DATE) RETURNS TEXT` IMMUTABLE — `'FY 2025-26'`.
  - `is_society_secretary(p_society_id UUID) RETURNS BOOLEAN` STABLE, granted.
  - `society_auditor_ids(p_society_id UUID) RETURNS UUID[]` STABLE, internal (Auditor rule in Global Constraints).
  - `is_society_auditor(p_society_id UUID) RETURNS BOOLEAN` STABLE, granted — `auth.uid() = ANY(society_auditor_ids(…))`.
  - Table `tds_returns (id UUID PK, society_id → societies ON DELETE CASCADE, fy_end DATE CHECK 31 Mar, quarter SMALLINT CHECK 1..4, form VARCHAR(4) NOT NULL DEFAULT '26Q' CHECK (form = '26Q'), filed_on DATE NOT NULL, ack_number VARCHAR(20) NOT NULL, file_path TEXT, recorded_by → profiles, recorded_at TIMESTAMPTZ, UNIQUE (society_id, fy_end, quarter))`.
  - Table `year_end_bank_confirmations (society_id, fy_end, confirmed_by → profiles, confirmed_at, PRIMARY KEY (society_id, fy_end))`.
  - Table `year_end_let_goes (id UUID PK, society_id, fy_end, item_key VARCHAR(16) CHECK IN the 7 keys, reason TEXT CHECK (length(trim(reason)) >= 10), let_go_by, let_go_at, withdrawn_by, withdrawn_at)`; unique index `(society_id, fy_end, item_key) WHERE withdrawn_at IS NULL`.
  - All three tables: select policy `can_view_financials(society_id) OR is_society_auditor(society_id)`; no write policies.
  - `year_end_items(p_society_id UUID, p_fy_end DATE) RETURNS TABLE (item_key TEXT, state TEXT, open_count INT, amount NUMERIC)` STABLE, internal; rows in the order below; `state` ∈ `done | open | not_needed | let_go` (an `open` item with an active let-go row is `let_go`).
  - `year_end_open_labels(p_society_id UUID, p_fy_end DATE) RETURNS TEXT` STABLE, internal — the spec names of the Open items joined with `', '`, NULL when none.
  - `year_end_checklist(p_society_id UUID, p_fy_end DATE) RETURNS JSONB` STABLE, granted; caller must pass `can_view_financials OR is_society_auditor` (else `'You do not have access to this society''s financial reports'`); a non-31-March date → `'Choose a financial year (it ends on 31 March)'`. Shape (Task 2 adds `audit` and `lock`):

```json
{ "fy_end": "2026-03-31", "ended": true, "locked": false, "clear": false,
  "items": [ { "key": "payments", "state": "open", "count": 2, "amount": null,
               "let_go": { "id": "uuid", "reason": "text", "by": "name", "at": "ts" } } ],
  "bank": { "statement_match": true, "lines": 14, "confirmed_by": null, "confirmed_at": null },
  "tds_returns": [ { "id": "uuid", "quarter": 1, "filed_on": "2025-07-28", "ack_number": "123456789012345", "file_path": null, "recorded_by": "name" } ],
  "auditor": { "name": "CA Priya Iyer" },
  "can": { "keep_books": true, "let_go": false, "mark": false } }
```

  `ended` = `fy_end < ist_today()`; `locked` = `fy_end <= books_locked_until`; `clear` = no item `open`; `auditor` = first active auditor by `granted_at` (null when none); `can.mark` = auditor exists ? `is_society_auditor` : `is_society_secretary`.
  - `save_tds_return(p_society_id UUID, p_fy_end DATE, p_quarter INT, p_filed_on DATE, p_ack_number TEXT, p_file_path TEXT DEFAULT NULL) RETURNS UUID` — upsert on `(society_id, fy_end, quarter)`; audit log `tds_return.saved`.
  - `set_bank_reconciled(p_society_id UUID, p_fy_end DATE, p_on BOOLEAN) RETURNS VOID` — audit log `year_end.bank_confirmed` / `year_end.bank_unconfirmed`.
  - `let_go_year_end_item(p_society_id UUID, p_fy_end DATE, p_item TEXT, p_reason TEXT) RETURNS UUID` — audit log `year_end.let_go` (reason in `reason`).
  - `withdraw_let_go(p_let_go_id UUID) RETURNS VOID` — sets `withdrawn_by/at`; audit log `year_end.let_go_withdrawn`.
- Item rules (FY = `fy_start_of(p_fy_end)` .. `p_fy_end`):

| key | Open when (count) | Not needed when | Done otherwise |
|---|---|---|---|
| `payments` | payments with `payment_date` in FY and `status = 'pending_verification'` (cheques waiting to clear are these) | never | |
| `bank` | `society_has_feature(…,'bank_match')` and statement lines in FY: count of `bank_transactions` with `transaction_date` in FY and `match_kind IS NULL`; otherwise (Basic, or Pro with no lines in FY): open (count 0) unless a `year_end_bank_confirmations` row exists | never | |
| `depreciation` | no `depreciation_runs` row with this `fy_end` (count 1) | no `fixed_assets` with `status <> 'voided'`, `put_to_use_date <= fy_end` and `(disposed_on IS NULL OR disposed_on >= fy_start)` | |
| `tds_deposit` | balance of ledger `2200` up to `fy_end` not within ₹0.005 of 0 (count 1, `amount` = payable) | no `2200` ledger line with `amount < 0` dated in FY | |
| `tds_returns` | fewer than 4 `tds_returns` rows for the FY (count = missing) | same as `tds_deposit` | |
| `vendor_bills` | expenses with `coalesce(invoice_date, approved_at::date, created_at::date)` in FY and `status IN ('pending_approval','rejected','approved')` | never | |
| `decisions` | pending `adjustment_proposals` with `kind <> 'year_lock'` and `entry_date <= fy_end`, plus 1 if an `opening_balances` row is `submitted` with `audited_as_of <= fy_end` | never | |

- Error texts (tests match them): not keeping books → `'Only whoever keeps the books can do this'`; locked FY → `'FY 2025-26 is locked'` (via `fy_label_of`); quarter → `'Choose a quarter (Q1 to Q4)'`; filed on → `'The filing date must be after the quarter ends and not in the future'` (quarter ends 30 Jun, 30 Sep, 31 Dec, 31 Mar); ack → `'Enter the acknowledgement number (6 to 20 letters or digits)'`; file path not starting `<society_id>/tds-returns/` → `'Attach a file of this society'`; manual bank on a Pro FY with lines → `'Match the bank statement lines in Bank Reconciliation instead'`; let go by non-Secretary → `'Only the Secretary can let an item go'`; unknown key → `'Unknown checklist item'`; not open → `'Only an open item can be let go'`; reason → `'Write why (at least 10 characters)'`.
- `tests/db/year-close-helpers.mjs` produces: `setPlan(db, societyId, tierCode)`, `newSociety(db, secretaryId, email, name)`, `join(db, by, societyId, email, role, unitNumber?)`, `grantPro(db, societyId, userId, role, permissions, { expiresAt?, status? })` (superuser INSERT into `society_professional_access`), `lockYear(db, societyId, fyEnd)` (superuser INSERT into `financial_year_locks`), `letGoAll(db, user, societyId, fyEnd)` (as `user`, lets every Open item go with reason `'Checked outside Sahvaas for the test'`), and in Task 2 `markAuditComplete(…)`. The file imports `createUser` / `asUser` from `./harness.mjs` itself; copy the society / invite pattern from `tests/db/manager-approvals.test.mjs`.

- [ ] **Step 1: Write the failing test** `tests/db/year-end-checklist.test.mjs` (society on Pro with secretary, treasurer, Manager, a CA grant with `manage_accounts`; FY `'2026-03-31'`, data dated in 2025):

```js
test('an empty society: payments, vendor bills and decisions Done; depreciation and TDS Not needed; bank Open until confirmed', ...)
  // states by key: payments done, bank open (count 0), depreciation not_needed, tds_deposit not_needed,
  // tds_returns not_needed, vendor_bills done, decisions done; clear = false
test('each Open item counts what is left', ...)
  // a pending payment dated 2025-06-10 → payments open count 1; a pending_approval bill invoice_date 2025-07-01 → vendor_bills 1;
  // a pending journal proposal dated 2025-08-01 → decisions 1; an active asset put to use 2025-05-01 → depreciation open;
  // a bill with TDS approved in FY → tds_deposit open with amount = TDS, tds_returns open count 4
test('Pro with statement lines counts unmatched lines; manual confirmation is refused there', ...)
  // 2 bank_transactions dated in FY, 1 matched → bank open count 1; set_bank_reconciled(true) → /Bank Reconciliation instead/
test('Basic, or Pro without lines: the Manager confirms "Bank reconciled outside Sahvaas"', ...)   // Review Focus 3
  // Pro, no lines → bank open; Manager set_bank_reconciled(true) → done, bank.confirmed_by = Manager's name; (false) → open again;
  // setPlan basic → statement_match false, bank open until confirmed
test('TDS returns: four quarters make it Done; saving a quarter again edits it; refused once locked', ...)  // Review Focus 5 (file path)
  // CA saves Q1..Q4 → done; save Q2 again with a new ack → still 4 rows, new ack; filed_on '2025-06-01' for Q1 → /after the quarter ends/;
  // file path '<other society>/tds-returns/x.pdf' → /Attach a file of this society/; resident → /keeps the books/;
  // lockYear → save → /FY 2025-26 is locked/
test('only the Secretary lets an Open item go, with a reason; it can be withdrawn until the lock', ...)
  // treasurer → /Only the Secretary/; reason 'short' → /at least 10/; a done item → /Only an open item/;
  // secretary ok → state let_go with reason and name; withdraw → open again; audit_logs has year_end.let_go and year_end.let_go_withdrawn
test('the checklist is readable by the committee, the Manager, a CA with report access and an auditor; not by a resident', ...)
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/year-end-checklist.test.mjs` → Expected: FAIL (`function public.year_end_checklist does not exist`).
- [ ] **Step 3: Write 053 part A** with the interfaces and rules above, plus the helpers file.
- [ ] **Step 4: Run** the test → PASS.
- [ ] **Step 5: Commit** `feat(db): year-end checklist, TDS returns, bank confirmation and let go (053)`.

### Task 2: Audit complete, the lock and its record (053 part B)

**Files:**
- Modify: `src/db/migrations/053_year_close.sql`, `tests/db/year-close-helpers.mjs`
- Test: `tests/db/year-close-lock.test.mjs`

**Interfaces:**
- Consumes: Task 1 helpers, `year_end_open_labels`, `is_society_secretary`, `society_auditor_ids`.
- Produces:
  - Table `year_audits (id UUID PK, society_id, fy_end DATE CHECK 31 Mar, auditor_name VARCHAR(120) NOT NULL, audit_date DATE NOT NULL, report_path TEXT NOT NULL, marked_by → profiles NOT NULL, marked_as VARCHAR(12) CHECK IN ('auditor','secretary'), marked_at, proposal_id → adjustment_proposals, status VARCHAR(12) NOT NULL DEFAULT 'waiting' CHECK IN ('waiting','locked','rejected','withdrawn'), let_goes JSONB NOT NULL DEFAULT '[]')`; unique index `(society_id, fy_end) WHERE status = 'waiting'` (a support unlock must not block a new audit); same select policy as Task 1.
  - `financial_year_locks` gains `audit_id UUID REFERENCES year_audits(id)`, `auditor_name TEXT`, `audit_date DATE`, `report_path TEXT`, `let_goes JSONB NOT NULL DEFAULT '[]'` (`[{ "item": "bank", "reason": "…", "by": "name", "at": "ts" }]`, active let-gos at approval).
  - `mark_audit_complete(p_society_id UUID, p_fy_end DATE, p_auditor_name TEXT, p_audit_date DATE, p_report_path TEXT) RETURNS JSONB` → `{ "audit_id", "proposal_id", "proposal_number" }`. Checks in this order:
    1. an auditor exists and caller is not one → `'The society''s auditor marks the audit complete in the CA portal'`; no auditor and caller not Secretary → `'Only the Secretary can mark the audit complete'`;
    2. not a 31 March before `ist_today()` → `'Only a financial year that has ended (31 March) can be marked'`;
    3. locked → `'FY 2025-26 is already locked'`; a `waiting` audit → `'The audit for FY 2025-26 is already waiting for the committee'`;
    4. `year_end_open_labels` not null → `'Finish the year-end checklist first: ' || labels`;
    5. `p_report_path NOT LIKE p_society_id || '/audit/%'` → `'Attach the audit report'`; `length(trim(p_auditor_name)) < 3` → `'Enter the auditor''s name'`; audit date not after `fy_end` or after today → `'The audit date must be after 31 Mar 2026 and not in the future'`;
    6. marked as Secretary and `array_remove(committee_admin_ids(society), auth.uid())` empty → `'Another committee member must approve the lock — add one first'`.
    Then insert the `year_lock` proposal (same numbering as `lock_financial_year` in 027; `reason` = `'Audit complete for FY 2025-26 — <auditor name>, audited on 12 Sep 2026'`, `lines '[]'`, `proposed_by = auth.uid()`) and the `year_audits` row (let-go snapshot); audit log `year_end.audit_complete`. The committee is notified by the existing `trg_notify_proposal` (marker excluded).
  - `lock_financial_year(p_society_id UUID, p_fy_end DATE, p_note TEXT DEFAULT NULL)` (from 027) — same signature and first checks; then no `year_audits` row in `waiting`/`locked` for that FY → `'Mark the audit complete for FY 2025-26 first'`; otherwise today's "already locked" / "already waiting" messages. It never creates a proposal.
  - `decide_adjustment` (from 052) year_lock branch, approve only: no `year_audits` row with `proposal_id = v_p.id AND status = 'waiting'` → `'Mark the audit complete for FY 2025-26 first'`; `year_end_open_labels` not null → `'The year-end checklist has open items again: ' || labels`; the lock row is written with `audit_id, auditor_name, audit_date, report_path, let_goes`. The maker check (`proposed_by = auth.uid()`) and `is_society_approver` stay as they are.
  - Trigger `trg_year_audit_follow` AFTER UPDATE OF status ON `adjustment_proposals` FOR EACH ROW WHEN `NEW.kind = 'year_lock'`: sets the linked `year_audits.status` to `locked` / `rejected` / `withdrawn`. The marker hears approve / reject through the existing `trg_notify_adjustment_decided`.
  - `committee_inbox` (from 052, last definition): the `adjustment` row's `attachment` = `(SELECT y.report_path FROM year_audits y WHERE y.proposal_id = a.id)`.
  - `year_end_checklist` gains `"audit": { id, status, auditor_name, audit_date, report_path, marked_by, marked_as, marked_at, proposal_number } | null` (latest by `marked_at`) and `"lock": { locked_at, auditor_name, audit_date, report_path, let_goes } | null`.
  - Storage (new policies, the 011 ones stay): `"society files: year close upload"` FOR INSERT TO authenticated — bucket `society-files`, `(storage.foldername(name))[2] IN ('audit','tds-returns')`, and `is_society_auditor(sid) OR can_keep_books(sid)` (sid = `storage_society_id(name)`); `"society files: year close read"` FOR SELECT — the object is a `year_audits.report_path` or `tds_returns.file_path` of a society where `can_view_financials OR is_society_auditor`.
  - Helper `markAuditComplete(db, user, societyId, fyEnd, { auditorName = 'CA Priya Iyer', auditDate = <UTC today>, reportPath = `${societyId}/audit/report.pdf` } = {})` in `tests/db/year-close-helpers.mjs`.

- [ ] **Step 1: Write the failing test** `tests/db/year-close-lock.test.mjs` (societies on Pro: secretary + treasurer; one with an auditor grant; checklist made clear with `letGoAll` or real data):

```js
test('no auditor: the Secretary marks, the treasurer approves, the year locks with the audit on record', ...)
  // mark → proposal kind year_lock pending, year_audits waiting; treasurer has an 'approval_needed' notification whose body contains 'Audit complete';
  // secretary decide_adjustment(approve) → /another committee member must decide/;
  // treasurer approves → financial_year_locks row has auditor_name, audit_date, report_path, let_goes length = let-gos made; year_audits locked;
  // secretary has 'adjustment_result' notification 'Approved: Lock the books up to 31 Mar 2026'
test('an active auditor marks from the CA portal; the Secretary cannot; an expired or revoked grant hands it back', ...)
  // secretary → /auditor marks the audit complete/; auditor → ok; (other society) expires_at = now() - 1 day → secretary ok;
  // status 'revoked' likewise; checklist.can.mark follows each case
test('refused while an item is Open, before the year ends, without a report, or with another society''s report', ...)  // Review Focus 5
  // open payment → /Finish the year-end checklist first: Payments verified/; fy_end = fy_end_of(ist_today()) → /has ended/;
  // report '' → /Attach the audit report/; report '<other society>/audit/r.pdf' → same; audit date = fy_end → /must be after/
test('a sole Secretary cannot mark: nobody could approve', ...)                         // Review Focus 2
test('a direct lock_financial_year without Audit complete is refused', ...)             // /Mark the audit complete for FY 2025-26 first/
test('something reopens after marking: approval refused, nothing locked', ...)         // Review Focus 1
  // mark; then a resident submits a payment dated 2026-02-10 → treasurer approve → /open items again: Payments verified/;
  // count(financial_year_locks) = 0; same after the Secretary withdraws a let-go
test('rejected or withdrawn: the audit can be marked again', ...)                       // year_audits rejected; a second mark succeeds
test('the committee inbox shows the audit report as the lock''s attachment', ...)
test('storage: the auditor uploads only into <society>/audit/; a marked report is readable by committee and auditor', ...)
  // as auditor INSERT storage.objects name '<s>/audit/r.pdf' ok, '<s>/expenses/r.pdf' → RLS error; after marking, treasurer SELECT returns 1 row
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/year-close-lock.test.mjs` → Expected: FAIL (`mark_audit_complete does not exist`).
- [ ] **Step 3: Implement** 053 part B and the helper.
- [ ] **Step 4: Run** this test and `tests/db/year-end-checklist.test.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(db): audit complete creates the year lock; approval re-checks the checklist (053)`.

### Task 3: Prior period adjustment (053 part C)

**Files:**
- Modify: `src/db/migrations/053_year_close.sql`, then `node scripts/build-sql.mjs`
- Test: `tests/db/prior-period.test.mjs`

**Interfaces:**
- Produces:
  - `adjustment_proposals_kind_check` → `kind IN ('journal','capitalise','year_lock','bank_move','prior_period')`; column `corrects_fy_end DATE` with `CHECK (kind <> 'prior_period' OR corrects_fy_end IS NOT NULL)`.
  - `ensure_prior_period_ledger(p_society_id UUID) RETURNS VOID` internal — inserts `('5950', 'Prior Period Items', 'expense', default_account_group(p_society_id, '5950', 'expense'), is_system true)` ON CONFLICT DO NOTHING.
  - `propose_prior_period(p_society_id UUID, p_corrects_fy_end DATE, p_entry_date DATE, p_reason TEXT, p_lines JSONB) RETURNS JSONB` → `{ "id", "proposal_number" }`; checks: `can_propose_adjustment` (else today's `'Only the committee or the society''s CA can propose adjustments'`); `books_locked_until` null → `'No year is locked yet — use a normal adjustment'`; `p_corrects_fy_end` not a 31 March ≤ the lock → `'Choose the locked year this corrects'`; `p_entry_date` not between lock + 1 and `fy_end_of(lock + 1)` or after today → `'Date it in FY 2025-26, the first open year'`; reason < 5 → `'Explain the adjustment (at least a few words)'`; then `ensure_prior_period_ledger`, `validate_adjustment_lines`, and: no `5950` line, or any other line on a ledger whose type is not `asset`/`liability`/`equity` → `'A prior period item uses Prior Period Items and balance-sheet ledgers only'`. Audit log `adjustment.proposed` with `corrects_fy_end`.
  - `propose_adjustment` (from 014): a `5950` line → `'Prior Period Items is used only by a prior period adjustment'`.
  - `decide_adjustment` (the 053 copy from Task 2): approving `prior_period` posts `post_journal(…, entry_date, 'adjustment.prior_period', id, '<AP-no> (<name>): Prior period item for FY 2024-25: <reason>', lines)`.
  - `trg_journal_respect_lock` (from 046): `'adjustment.prior_period'` added to both refuse lists.
  - Labels `'<AP-no> · Prior period item'` added to the CASE in `committee_inbox` and `trg_notify_adjustment_decided` (from 052).

- [ ] **Step 1: Write the failing test** `tests/db/prior-period.test.mjs` (Pro society; `lockYear(…, '2025-03-31')`; bank ledger `1000` and `5950`; dates in FY 2025-26):

```js
test('a prior period item names a locked year, is dated in the first open year, and posts as adjustment.prior_period', ...)
  // Manager proposes corrects '2025-03-31', date '2025-06-01', lines [{5950: 5000}, {1000: -5000}] → kind prior_period, corrects_fy_end set;
  // treasurer approves → journal reference_event_type 'adjustment.prior_period', entry_date '2025-06-01', narration contains 'Prior period item for FY 2024-25';
  // income_expenditure_compare(2025-04-01..2026-03-31) has code '5950' name 'Prior Period Items' current 5000
test('its lines are Prior Period Items and balance-sheet ledgers only', ...)        // 5950 + 5000 → refused; 1000 + 3200 (no 5950) → refused
test('refused with no lock, for an unlocked year, or dated outside the first open year', ...)
test('a plain journal cannot use Prior Period Items', ...)
test('the proposer and a Manager cannot approve it', ...)
test('a waiting prior period item whose year gets locked cannot post into it', ...)  // Review Focus 4
  // propose dated 2025-06-01; lockYear('2026-03-31'); treasurer approve → /locked after audit/; no journal with that reference_event_id
test('a waiting prior period item keeps "No decision pending" Open', ...)             // year_end_items decisions count 1 for FY 2025-26
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/prior-period.test.mjs` → Expected: FAIL (`propose_prior_period does not exist`).
- [ ] **Step 3: Implement** 053 part C; rebuild consolidated.
- [ ] **Step 4: Run** this test, `tests/db/year-close-lock.test.mjs` and `tests/db/consolidated.test.mjs` → PASS (older lock tests are fixed in Task 4).
- [ ] **Step 5: Commit** `feat(db): prior period adjustment into Prior Period Items (053)`.

### Task 4: Existing DB tests after 053, and the full suite

**Files:**
- Modify: `tests/db/ca-workspace.test.mjs`, `tests/db/ca-workspace-moves.test.mjs`, `tests/db/bank-move.test.mjs`, `tests/db/books-import-approval.test.mjs`, `tests/db/books-import-corrections.test.mjs`, `tests/db/books-import-undo.test.mjs`, `tests/db/opening-balance.test.mjs`

**Interfaces:**
- Consumes: `lockYear`, `letGoAll`, `markAuditComplete` from `tests/db/year-close-helpers.mjs`.

- [ ] **Step 1:** In each file, where a test is about what a locked year does, replace the `lock_financial_year` + `decide_adjustment` pair with `lockYear(…)`; where it is about proposing / approving the lock, use `markAuditComplete(…)` (after `letGoAll` when the test's own data leaves items open). Expected messages move: `/pending adjustment/` and `/opening balance first/` → `/Finish the year-end checklist first: .*No decision pending/`; a direct `lock_financial_year` now → `/Mark the audit complete/`. Change no assertion about anything else.
- [ ] **Step 2: Run** each of the 7 files one at a time with `TZ=UTC` → PASS.
- [ ] **Step 3: Run** every `tests/db/*.test.mjs` one at a time into `scratchpad/suite053.log` with a TOTAL line (background). Expected: all pass; a failure caused by 053 is fixed in 053 unless the spec changed that behaviour.
- [ ] **Step 4: Commit** `test(db): year-lock tests go through Audit complete (053)`.

### Task 5: Pure helpers — checklist text, quarters, prior period split, Day Book chip, menu

**Files:**
- Create: `src/lib/year-close.ts`, `tests/unit/year-close.test.ts`
- Modify: `src/lib/day-book.ts`, `tests/unit/day-book.test.ts`, `src/lib/society-nav.ts`, `tests/unit/society-nav.test.ts`

**Interfaces:**
- Produces in `src/lib/year-close.ts` (imports `./period.ts`):
  - `type ItemKey = 'payments' | 'bank' | 'depreciation' | 'tds_deposit' | 'tds_returns' | 'vendor_bills' | 'decisions'`; `type ItemState = 'done' | 'open' | 'not_needed' | 'let_go'`
  - `interface ChecklistItem`, `interface Checklist` — the Task 1 + 2 JSON shapes.
  - `ITEM_LABELS: Record<ItemKey, string>` (spec names); `STATE_LABELS: Record<ItemState, string>` = `Done / Open / Not needed / Let go`.
  - `openLine(item: ChecklistItem, fyEnd: string): string` — payments `'2 payments to verify'`; bank with lines `'1 bank line not matched'`, without `'Confirm the bank is reconciled'`; depreciation `'Depreciation for FY 2025-26 not posted'`; tds_deposit `'₹4,500 still in TDS payable'` (`formatINR`); tds_returns `'3 of 4 returns not recorded'`; vendor_bills `'2 vendor bills not settled'`; decisions `'1 waiting for a decision'` (singular / plural).
  - `itemTab(key: ItemKey, portal: 'society' | 'professional'): string | null` — payments `payments`, bank `bank`, depreciation `assets`, tds_deposit `expenses`, vendor_bills `expenses`, decisions society `approvals` / professional `adjustments`, tds_returns `null` (same screen).
  - `markBlock(c: Checklist): string | null` — first that applies: locked `'FY 2025-26 is locked'`; not ended `'FY 2026-27 ends on 31 Mar 2027'`; audit waiting `'Waiting for the committee to approve the lock'`; not clear `'Finish the checklist first'`; not `can.mark` → auditor ? `'The auditor marks this in the CA portal'` : `'Only the Secretary can mark this'`; else null.
  - `quarterEnd(fyEnd: string, q: 1 | 2 | 3 | 4): string`; `quarterLabel(q): string` — `'Q1 (Apr–Jun)'`, `'Q2 (Jul–Sep)'`, `'Q3 (Oct–Dec)'`, `'Q4 (Jan–Mar)'`.
  - `PRIOR_PERIOD_CODE = '5950'`; `splitPriorPeriod<T extends { code: string; current: number | string; previous: number | string }>(rows: T[]): { rest: T[]; prior: { cur: number; prev: number } | null }`.
- `src/lib/day-book.ts`: `isPriorPeriod(eventType: string | null | undefined): boolean` (`=== 'adjustment.prior_period'`); `voucherType('adjustment.prior_period')` stays `'Journal'`.
- `src/lib/society-nav.ts`: in `mode: 'approve'` the `audit` item (`Audit & Year Close`) is in the menu even when `isAccountant` is false, so the Secretary can let go and mark.

- [ ] **Step 1: Write the failing tests:**

```ts
test('open lines name what is left', () => {
  assert.equal(openLine({ key: 'payments', state: 'open', count: 2, amount: null, let_go: null }, '2026-03-31'), '2 payments to verify');
  assert.equal(openLine({ key: 'decisions', state: 'open', count: 1, amount: null, let_go: null }, '2026-03-31'), '1 waiting for a decision');
  assert.equal(openLine({ key: 'depreciation', state: 'open', count: 1, amount: null, let_go: null }, '2026-03-31'), 'Depreciation for FY 2025-26 not posted');
});
test('mark is blocked for the first reason that applies', () => {
  // locked → 'FY 2025-26 is locked'; ended false → 'FY 2026-27 ends on 31 Mar 2027'; clear false → 'Finish the checklist first';
  // auditor present, can.mark false → 'The auditor marks this in the CA portal'; all fine → null
});
test('quarters end on 30 Jun, 30 Sep, 31 Dec and 31 Mar', () => {
  assert.deepEqual([1, 2, 3, 4].map(q => quarterEnd('2026-03-31', q as 1)), ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31']);
});
test('prior period rows leave the expenditure list', () => {
  const r = splitPriorPeriod([{ code: '5000', current: 10, previous: 0 }, { code: '5950', current: '-2500', previous: 0 }]);
  assert.deepEqual(r.rest.map(x => x.code), ['5000']); assert.deepEqual(r.prior, { cur: -2500, prev: 0 });
  assert.equal(splitPriorPeriod([{ code: '5000', current: 1, previous: 1 }]).prior, null);
});
// day-book.test.ts
test('a prior period entry is a Journal with the chip', () => {
  assert.equal(voucherType('adjustment.prior_period'), 'Journal'); assert.equal(isPriorPeriod('adjustment.prior_period'), true);
  assert.equal(isPriorPeriod('adjustment.approved'), false); assert.equal(isPriorPeriod(null), false);
});
// society-nav.test.ts
test('the committee sees Audit & Year Close without the accountant tick', () => {
  assert.ok(societyNav({ isAccountant: false, mode: 'approve' }).some(i => i.id === 'audit'));
});
```

- [ ] **Step 2: Run** `node --test tests/unit/year-close.test.ts` (then `day-book`, `society-nav`) → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the three unit files one at a time → PASS; `npx eslint` on the changed files.
- [ ] **Step 5: Commit** `feat(app): year-close helpers, prior period split and chip, Audit & Year Close for the committee`.

### Task 6: The Audit & Year Close screen

**Files:**
- Create: `src/components/year-close/YearClosePanel.tsx`, `src/components/year-close/YearEndChecklist.tsx`, `src/components/year-close/TdsReturns.tsx`, `src/components/year-close/AuditCompleteBox.tsx`
- Modify: `src/lib/storage.ts` (`uploadSocietyFile` folder type adds `'audit' | 'tds-returns'`), `src/views/society/SocietyDashboardPage.tsx` (`audit` tab), `src/views/professional/ProfessionalDashboardPage.tsx` (`adjustments` tab; `allowed.adjustments` also true for a grant with role `auditor`)
- Delete: `src/components/YearLockPanel.tsx`

**Interfaces:**
- Consumes: `year_end_checklist`, `save_tds_return`, `set_bank_reconciled`, `let_go_year_end_item`, `withdraw_let_go`, `mark_audit_complete` (Tasks 1–2); `ITEM_LABELS`, `STATE_LABELS`, `openLine`, `itemTab`, `markBlock`, `quarterEnd`, `quarterLabel` (Task 5); `usePeriodOptional`, `fyFor`, `fyLabel`; `uploadSocietyFile`, `openSocietyFile`; `promptDialog` as used by the committee Home.
- Produces: `YearClosePanel: React.FC<{ societyId: string; portal: 'society' | 'professional'; readOnly: boolean; onOpenTab(tab: string): void }>` — FY = `fyFor(period.to).to` (no period → the last ended FY); loads `year_end_checklist` once per FY and after every action.
- Behaviour:
  - Heading `Audit & Year Close` · `FY 2025-26`. **Year-end checklist**: seven rows, each with its state chip (`Done` success, `Open` danger, `Not needed` muted, `Let go` warning), the `openLine` text when Open, a link to `itemTab` when not null (calls `onOpenTab`), the let-go reason / name / date when Let go. `can.let_go` → `Let go` on Open rows (reason via `promptDialog`, placeholder from Global Constraints, ≥ 10 characters) and `Withdraw` on Let go rows, hidden once locked. Bank row without statement match: `Bank reconciled outside Sahvaas` (when `can.keep_books && !readOnly`), and "Confirmed by {name} on {date}" once done.
  - **TDS returns (26Q)**: shown unless the TDS items are Not needed; four quarter rows (`quarterLabel`, filed on, ack number, optional file); editable when `can.keep_books && !readOnly && !locked`; file upload to folder `tds-returns`.
  - **Audit complete**: when `markBlock` is null, a form with auditor's name (prefilled with `auditor.name`), audit date, report file (PDF / image, `uploadSocietyFile(societyId, 'audit', file)`), `Mark audit complete`; otherwise the `markBlock` text. A waiting audit shows "Waiting for the committee to approve the lock ({proposal_number})" with the report link.
  - **Locked years**: from `financial_year_locks` (newest first) — "{FY} locked on {date} · audited by {auditor_name} on {audit_date}", report link, let-go count.
- Society dashboard `audit` tab: `<AdjustmentsPanel …/>`, `<YearClosePanel societyId portal="society" readOnly={!(isAccountant || !viewOnly)} onOpenTab={t => goTo(t as Tab)} />`, `<PriorYearEditor …/>`. CA portal `adjustments` tab: same with `portal="professional"`, `readOnly={!permissions.includes('manage_accounts')}`, `onOpenTab={t => setActiveTab(t as Tab)}`.

- [ ] **Step 1:** Build the four components and wire both pages; delete `YearLockPanel.tsx` and its imports.
- [ ] **Step 2: Run** `bun run typecheck`, `npx eslint` on the changed files, `node --test tests/unit/year-close.test.ts` → PASS.
- [ ] **Step 3: Commit** `feat(app): Audit & Year Close — checklist, let go, TDS returns, Audit complete, locked years`.

### Task 7: Prior period in Adjustments, the Day Book and the I&E

**Files:**
- Modify: `src/components/AdjustmentsPanel.tsx`, `src/components/DayBook.tsx`, `src/components/FinancialReports.tsx`

**Interfaces:**
- Consumes: `propose_prior_period` (Task 3), `PRIOR_PERIOD_CODE`, `splitPriorPeriod` (Task 5), `isPriorPeriod` (Task 5), `usePeriodOptional().locks` / `years`.
- Behaviour:
  - AdjustmentsPanel: a fourth kind tab `Prior period`, shown only when a year is locked. Form: "Corrects" select of locked FYs (status `locked` in `years`), date defaulting to the first day of the first open year (or today when inside it), reason, lines whose first line is fixed to `5950 · Prior Period Items` and the rest pick from active adjustable `asset` / `liability` / `equity` ledgers; submit calls `propose_prior_period`. The journal tab's ledger list drops `PRIOR_PERIOD_CODE`. A `prior_period` proposal row reads `{AP-no} · {date} · prior period` with `Corrects FY 2024-25`; `Proposal['kind']` adds `'prior_period'` and `corrects_fy_end: string | null` (selected).
  - DayBook: an entry where `isPriorPeriod(j.reference_event_type)` shows a `Prior period` chip (same chip style as `CA adjustment`); the `adjustment` chip stays for `adjustment.approved` only.
  - FinancialReports I&E: Expenditure is built from `splitPriorPeriod(expense).rest`; when `prior` is not null a row `Prior period items` (current, previous) sits between the Expenditure table and the Surplus / Deficit line; the surplus is `income − expenditure − prior`, unchanged in total. The Balance Sheet is untouched.

- [ ] **Step 1:** Implement the three changes.
- [ ] **Step 2: Run** `bun run typecheck`, `npx eslint` on the three files, `node --test tests/unit/day-book.test.ts` → PASS.
- [ ] **Step 3: Commit** `feat(app): prior period items — propose, Day Book chip and the I&E line`.

### Task 8: Final checks

- [ ] Unit tests: every `tests/unit/*.test.ts` one at a time → PASS.
- [ ] DB: `TZ=UTC node --test tests/db/year-end-checklist.test.mjs`, `year-close-lock`, `prior-period`, `consolidated` → PASS; the Task 4 suite log TOTAL all pass (rerun if 053 changed since).
- [ ] `node scripts/build-sql.mjs` leaves `git diff --stat src/db/migrations/ALL_MIGRATIONS_CONSOLIDATED.sql` empty (already rebuilt); `bun run typecheck`; `npx eslint` on every changed file; `bun run build` → PASS.
- [ ] Commit any fixes; leave the branch unmerged for the final review. Tell the owner: apply `053_year_close.sql` live himself.

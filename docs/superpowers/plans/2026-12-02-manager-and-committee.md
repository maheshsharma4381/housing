# Manager does the work, the committee approves — Implementation Plan (Part 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Manager role that does the society's work, give Secretary / Chairman / Treasurer a phone-first approve-and-pay Home, and make sure a Manager can never approve, pay, or change where money goes.

**Architecture:** Migration `052_manager_role.sql` adds the `manager` role and splits the committee check in two: `is_society_admin()` keeps meaning "may do the work" (committee roles, a valid Manager, or a ticked member), and a new `is_society_approver()` (the four committee roles only) guards every decide / pay / governance function and policy. Vendor bank details go through a pending-change table. The app reads one `committee_inbox()` RPC for the new Home; routing picks Home vs dashboard with a pure `committeeMode()` helper.

**Tech Stack:** Next.js 15, React 19, Tailwind v4, Supabase Postgres + RLS, PGlite DB tests (`tests/db/harness.mjs`), node:test unit tests.

**Spec:** `docs/superpowers/specs/2026-12-02-manager-and-committee-design.md`

## Global Constraints

- App UI is English only; the owner talks in Hinglish.
- Migration number **052**; Gate Lite moves to **053** (rename references in its spec and plan).
- Never run `bun run db:migrate --apply`; the owner runs live SQL. Rebuild `ALL_MIGRATIONS_CONSOLIDATED.sql` with `node scripts/build-sql.mjs`.
- DB tests one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs`. Unit tests: `node --test "tests/unit/*.test.ts"`. Lint with `npx eslint <files>`; typecheck `bun run typecheck`.
- Commits on branch `manager-role` with `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit`, message ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Lib files imported by node tests use explicit `.ts` extensions (`from './tds.ts'`).
- Committee roles = `society_admin`, `secretary`, `chairman`, `treasurer`. Plain `committee_member` never approves.
- Manager only on plans whose `feature_keys` include `'manager'` (Basic and Pro) or during the trial (`society_has_feature`).
- Copy fixed by the spec: tick label **"Does the society's work"**; Home sections **"Waiting for you · N"**, **"All caught up"**, footer **"See the whole society (view only) →"**; pay button **"I have paid"**; resubmit button **"Send again"**; plan-ended text **"Plan ended — ask the committee"**; To-pay warning **"Bank details changed {n} days ago by {name}"**; pending text **"Bank details waiting for approval"**.
- Buttons ≥ 44 px tall with text labels; body text 16 px on the Home.

## Review Focus

1. A Manager whose access-until date has passed, or whose society fell off Basic/Pro, mid-session → every write and read of that society refused; the society list says "Plan ended — ask the committee" (plan ended) or the society disappears (access ended). Test in Task 1.
2. A committee member who is also a flat owner (two memberships in one society) → role checks look at the committee row, Home shows, resident portal still reachable. Test in Task 6.
3. Approve tapped, then the tab is closed inside the Undo window → the approval is still sent (flushed on `pagehide`), never silently lost. Test in Task 7.
4. A vendor's bank details change while one of its bills sits in To pay → To pay hides the old account and shows "Bank details waiting for approval"; after approval shows the red changed warning for 30 days. Tests in Tasks 3 and 8.
5. Two approvers approving the same bill at the same moment → exactly two approval rows, status approved once, one journal. Test in Task 2.

---

### Task 1: Manager role, plan gate and the work / approve split helpers (052 part A)

**Files:**
- Create: `src/db/migrations/052_manager_role.sql`
- Modify: `docs/superpowers/specs/2026-11-23-gate-lite-design.md`, `docs/superpowers/plans/2026-11-23-gate-lite.md` (052 → 053)
- Test: `tests/db/manager-role.test.mjs`

**Interfaces:**
- Produces (SQL, all `STABLE SECURITY DEFINER SET search_path = public`, granted to `authenticated`):
  - `is_society_approver(p_society_id UUID) RETURNS BOOLEAN` — active membership with a committee role in an active society (today's `is_society_admin` body).
  - `is_valid_manager(p_society_id UUID) RETURNS BOOLEAN` — active `manager` membership, `access_until IS NULL OR access_until >= current_date`, and `society_has_feature(p_society_id, 'manager')`.
  - `society_has_worker(p_society_id UUID) RETURNS BOOLEAN` — an active valid manager exists, or an active membership with `is_accountant` (any user); callable by committee viewers.
  - `is_society_admin(target_society_id UUID)` redefined = `is_society_approver(x) OR is_valid_manager(x) OR <own active membership with is_accountant>`.
  - `is_committee_viewer` = `is_society_admin(x) OR has_society_role(x, ARRAY['committee_member'])` (unchanged text; now includes managers through `is_society_admin`).
  - `can_manage_accounts` gains `OR is_valid_manager(p_society_id)`.
  - Columns: `society_memberships.access_until DATE`, `member_invites.access_until DATE`; role checks on both tables allow `'manager'`; `chk_plan_feature_keys` allows `'manager'`; Basic and Pro plans get `'manager'` appended to `feature_keys`.
  - `claim_my_invites()` copies `access_until`; `can_invite_role(society, 'manager')` true only for `is_society_approver` and when `society_has_feature(society,'manager')`.

- [ ] **Step 1: Write the failing test** `tests/db/manager-role.test.mjs` (society on trial off, plan Basic via `subscriptions`; secretary, treasurer, a Manager invited with `access_until`):

```js
test('a Manager can only be invited on Basic or Pro, by the committee', ...)
  // Free: INSERT member_invites role 'manager' as secretary → error /Basic or Pro/
  // Basic: same insert succeeds; as the Manager (after claim) inserting a 'manager' invite → error
test('a Manager does the work: flats, vendor bills, payment verify, ledgers', ...)
  // as manager: bulk_upsert_units ok; INSERT expenses ok; verify_payment on a pending payment → 'verified';
  // can_manage_accounts(society) = true
test('a Manager whose access ended, or whose society left Basic/Pro, can do nothing', ...)
  // UPDATE society_memberships SET access_until = current_date - 1 → is_society_admin = false, units select returns 0 rows
  // reset date; switch plan to Free → same; assert.equal(await val(mgr,'SELECT is_valid_manager($1)'), false)
test('society_has_worker is false until a Manager or a ticked member exists', ...)
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/manager-role.test.mjs` → Expected: FAIL (role 'manager' violates check).
- [ ] **Step 3: Write 052 part A** with the interfaces above. Every redefined function copies its latest body from `ALL_MIGRATIONS_CONSOLIDATED.sql` and changes only the permission lines named here. Gate Lite docs: replace "052" with "053" where it names the Gate Lite migration.
- [ ] **Step 4: Run** the test → PASS; also `TZ=UTC node --test tests/db/committee-roles.test.mjs` and `tests/db/accountant-role.test.mjs` → PASS (no regressions).
- [ ] **Step 5: Commit** `feat(db): manager role, plan gate and the work/approve split helpers (052)`.

### Task 2: Every decision, payment and governance step is committee-only (052 part B)

**Files:**
- Modify: `src/db/migrations/052_manager_role.sql`
- Test: `tests/db/manager-approvals.test.mjs`

**Interfaces:**
- Consumes: `is_society_approver`, `is_valid_manager` (Task 1).
- Produces: these functions check `is_society_approver` (or platform admin) where they checked `is_society_admin`: `decide_expense, decide_join_request, decide_request, decide_adjustment, decide_opening_balance, decide_books_import, decide_import_correction, undo_books_import, void_expense, record_vendor_payment, mark_expense_paid, record_tds_challan, change_committee_role, set_accountant, choose_plan, attach_gateway_order, remove_member, transfer_flat_owner, set_transfer_settings, set_shifting_settings, set_reminder_schedule, new_join_code`; these policies use `is_society_approver` for writes: `professional_invites_admin_write, society_pro_access_write, societies_admin_modify, society_settings_admin_write, bank_accounts_admin_write, bank_accounts_policy (write side), memberships_admin_write`.
- Produces: `set_vendor_payment_reference(p_payment_id UUID, p_reference TEXT) RETURNS VOID` — `is_society_admin` (work), only when the payment's reference is empty; audit-logged.
- Produces: stuck rule in `decide_expense`: `v_required := greatest(1, least(<setting 1|2>, <count of distinct active approvers in the society other than the maker>))`; the existing sole-member self-approval stays.

- [ ] **Step 1: Write the failing test** — one table-driven test calls each listed function as a Manager with plausible arguments and expects an error matching `/committee/i`; plus:

```js
test('Secretary + Treasurer, two-step on: a bill the Treasurer made is approved by the Secretary alone', ...)
  // assert status 'approved' after one decide_expense by the secretary
test('two approvers deciding at once give two rows and one journal', ...)
  // Promise.all of two decide_expense calls (secretary, chairman) on a 2-step bill →
  // count(expense_approvals)=2, status approved, count(journal_entries where reference_event_id=bill)=1
test('a Manager can fill a missing UTR but not change one', ...)
```

- [ ] **Step 2: Run** → FAIL (Manager passes today's `is_society_admin`).
- [ ] **Step 3: Implement** in 052 by copying each latest body and swapping only the check; keep error texts, using "Only the society committee can …" where a function had no message.
- [ ] **Step 4: Run** the new test and, one at a time, `operations, accounting, joining-link, flat-requests, owner-change, ca-workspace, books-import-approval, payment-entry, committee-roles` DB tests → PASS.
- [ ] **Step 5: Commit** `feat(db): decisions, vendor payments and settings are committee-only; approvals cannot get stuck (052)`.

### Task 3: Vendor bank details need committee approval (052 part C)

**Files:**
- Modify: `src/db/migrations/052_manager_role.sql`
- Test: `tests/db/vendor-bank-changes.test.mjs`

**Interfaces:**
- Produces table `vendor_bank_changes (id UUID PK, society_id, vendor_id → vendors ON DELETE CASCADE, bank_name, account_number, ifsc, requested_by → profiles, requested_at, status 'pending'|'approved'|'rejected', decided_by, decided_at, reason)`; RLS select for `is_committee_viewer`; no direct writes.
- Produces columns `vendors.bank_changed_at TIMESTAMPTZ`, `vendors.bank_changed_by UUID`.
- Produces trigger `trg_vendor_bank_guard` BEFORE INSERT OR UPDATE on vendors: unless `current_setting('sahvaas.vendor_bank_apply', true) = 'on'`, any new non-null or changed `bank_name/account_number/ifsc` is moved into a pending `vendor_bank_changes` row (one pending per vendor; a newer request replaces the older pending one) and the vendor keeps its old values (NULL on insert); approvers are notified (`kind 'vendor_bank'`, link `'expenses'`, ref_id = change id).
- Produces `decide_vendor_bank_change(p_change_id UUID, p_approve BOOLEAN, p_reason TEXT DEFAULT NULL) RETURNS TEXT` — `is_society_approver`, requester excluded (error "You asked for this change; another committee member must approve it"), reject needs a reason; approve sets the session flag, copies the values, stamps `bank_changed_at/by` (= requester); notifies the requester either way.

- [ ] **Step 1: Write the failing test**:

```js
test('a Manager adding a vendor with bank details leaves them pending', ...)       // vendors.account_number IS NULL; one pending change
test('a committee member changing an account also needs another member', ...)      // treasurer edits → pending; treasurer decide → error; secretary approves → applied, bank_changed_by = treasurer
test('a rejected change leaves the old account and tells the requester why', ...)  // notification for requester contains the reason
test('name, phone and PAN edits are not held back', ...)
```

- [ ] **Step 2: Run** → FAIL. **Step 3:** implement. **Step 4:** run it and `tests/db/operations.test.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(db): vendor bank details wait for committee approval (052)`.

### Task 4: Send a rejected bill again, tell the maker, and the committee inbox (052 part D)

**Files:**
- Modify: `src/db/migrations/052_manager_role.sql`, then run `node scripts/build-sql.mjs`
- Test: `tests/db/committee-inbox.test.mjs`

**Interfaces:**
- Produces `expense_approvals.superseded_at TIMESTAMPTZ`; `uq_expense_approver` replaced by a unique index on `(expense_id, approver_id) WHERE superseded_at IS NULL`; `decide_expense` counts and "already decided" check only non-superseded rows.
- Produces `resubmit_expense(p_expense_id UUID) RETURNS VOID` — `is_society_admin` (work); only from `rejected`; sets `pending_approval`, supersedes the approvals; editing a `rejected` bill's fields is allowed (relax the status rule trigger for `rejected` only); approvers notified again.
- `decide_expense` notifies `created_by` on the final approve (`'Approved: <title>'`) and on reject (`'Rejected: <title>'`, body = reason).
- Produces `committee_inbox(p_society_id UUID) RETURNS JSONB` — `is_society_approver` only:

```json
{ "summary": { "collected_month": 0, "billed_month": 0, "bank_balance": 0 },
  "items": [ { "kind": "expense|join_request|flat_request|adjustment|opening_balance|books_import|vendor_bank|to_pay",
               "id": "uuid", "title": "text", "subtitle": "text", "amount": 0, "made_by": "name", "made_at": "ts",
               "attachment": "storage path or null", "approvals": 1, "required": 2,
               "pay": { "net": 0, "vendor": "", "bank_name": "", "account_number": "", "ifsc": "",
                        "bank_pending": false, "bank_changed_at": null, "bank_changed_by": "" } } ] }
```

  Items: everything waiting on this user (excluding what they made or already decided), then approved bills with money still owed as `to_pay`; oldest first within each kind; approvals before to-pay. `collected_month` = verified payments this calendar month; `billed_month` = bills dated this month; `bank_balance` = sum of bank ledger balances.

- [ ] **Step 1: Write the failing test**: inbox for the secretary lists a Manager's pending bill, a join request and a vendor bank change, not a bill the secretary made; after approval the bill moves to `to_pay` with the vendor's bank details; `bank_pending` true while a change waits; a Manager calling `committee_inbox` → error; reject then `resubmit_expense` by the Manager → pending again, old approval superseded, the maker got the reject notification with the reason.
- [ ] **Step 2: Run** → FAIL. **Step 3:** implement; rebuild consolidated. **Step 4:** run this test, `tests/db/consolidated.test.mjs`, `tests/db/notifications.test.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(db): send a rejected bill again, notify the maker, committee inbox (052)`.

### Task 5: Full DB suite on 052

- [ ] **Step 1:** Run every `tests/db/*.test.mjs` one at a time with `TZ=UTC` into `scratchpad/suite052.log` with a TOTAL line (background). Expected: all pass; fix any expectation that assumed a Manager-free world only where the spec says behaviour changed, otherwise fix 052.
- [ ] **Step 2: Commit** any test updates `test(db): expectations after 052`.

### Task 6: Roles and modes in the app

**Files:**
- Create: `src/lib/committee-mode.ts`, `tests/unit/committee-mode.test.ts`
- Modify: `src/types/database.ts` (`SocietyRole` adds `'manager'`; membership `access_until?: string | null`), `src/context/AuthContext.tsx` (`COMMITTEE_ROLES` adds `'manager'`; export `APPROVER_ROLES = ['society_admin','secretary','chairman','treasurer']`), `src/lib/society-nav.ts`, `src/views/society/SocietyDashboardPage.tsx`

**Interfaces:**
- Produces `committeeMode(input: { role: SocietyRole; ticked: boolean; societyHasWorker: boolean; planHasManager: boolean }): { landing: 'inbox' | 'dashboard'; canWork: boolean; canApprove: boolean; showSwitch: boolean; viewOnly: boolean }`:
  - approver, no worker → landing inbox, canWork, canApprove, showSwitch
  - approver, ticked → landing inbox, canWork, canApprove, showSwitch
  - approver, a worker exists, not ticked → landing inbox, canApprove, viewOnly (dashboard read-only), no switch
  - manager (planHasManager) → landing dashboard, canWork, no approve, no switch; manager without plan → `viewOnly` false and `canWork` false (page shows "Plan ended — ask the committee")
  - committee_member ticked → dashboard, canWork; not ticked → dashboard, viewOnly
- Produces `societyNav({ isAccountant, mode })`: Manager/Work mode hides `approvals`, `settings`, `professionals`, `plan`; Home in approver mode is the inbox.

- [ ] **Step 1:** unit tests for every row above plus the Review Focus case: a user with a resident row and a secretary row in the same society → `committeeMode` is fed the committee row (test the row-picking helper `committeeRow(memberships, societyId)` exported from the same file).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement; wire `SocietyDashboardPage` to read `society_has_worker` and `society_has_feature(…,'manager')` once per society and pass `mode` down (`readOnly` becomes `mode.viewOnly`). **Step 4:** unit tests, typecheck, eslint → PASS.
- [ ] **Step 5: Commit** `feat(app): manager role and the committee's approve/work modes`.

### Task 7: The committee Home (inbox, detail, approve with Undo, reject)

**Files:**
- Create: `src/components/committee/CommitteeHome.tsx`, `src/components/committee/InboxItem.tsx`, `src/components/committee/ItemDetail.tsx`, `src/lib/inbox.ts`, `tests/unit/inbox.test.ts`
- Modify: `src/views/society/SocietyDashboardPage.tsx` (Home tab renders `CommitteeHome` when `mode.landing === 'inbox'`)

**Interfaces:**
- Consumes `committee_inbox`, `decide_expense`, `decide_join_request`, `decide_request`, `decide_adjustment`, `decide_opening_balance`, `decide_books_import`, `decide_vendor_bank_change`, `openSocietyFile`.
- Produces in `src/lib/inbox.ts`: `itemLabel(item): { tag: 'Approve' | 'To pay'; title: string; line: string }`, `progressText(approvals, required): string` ("1 of 2 approved"), and `createUndoQueue(send: (key: string) => Promise<void>, delayMs = 5000): { approve(key: string): void; undo(key: string): boolean; flush(): Promise<void> }` (flush sends every waiting approval at once; wired to `pagehide` and `visibilitychange: hidden`).
- Behaviour: top two numbers ("Collected in {Mon}" with % of `billed_month`, "In bank"); "Waiting for you · N"; Approve → card shows "Approved · Undo" for 5 s then sends; Reject → `promptDialog` for a reason (required); card tap → `ItemDetail` with the attachment large (image inline, PDF opened via signed URL), amount, GST, TDS, made by/at; "All caught up" empty state with the month's collection; footer link to the dashboard in view-only.

- [ ] **Step 1:** unit tests for `itemLabel`, `progressText`, and the queue: `approve` then `undo` within the delay → `send` never called; `approve` then wait → called once; `approve` then `flush()` → called once immediately (Review Focus 3).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** unit tests, typecheck, eslint, `bun run build` → PASS.
- [ ] **Step 5: Commit** `feat(app): the committee Home — waiting items, approve with undo, reject with a reason`.

### Task 8: To pay — copy, "I have paid", and the bank-change warning

**Files:**
- Create: `src/components/committee/PaySheet.tsx`
- Modify: `src/lib/inbox.ts`, `tests/unit/inbox.test.ts`, `src/components/committee/CommitteeHome.tsx`

**Interfaces:**
- Produces `bankWarning(pay, now: Date): { pending: boolean; text: string | null }` — pending → "Bank details waiting for approval" (account and IFSC hidden, pay button disabled); changed within 30 days → "Bank details changed {n} days ago by {name}"; else null.
- PaySheet: amount, vendor, account, IFSC each with **Copy** (navigator.clipboard, "Copied" feedback); "I have paid" sheet with optional UTR, paid-on date (default today), bank (`fetchBankLedgers` default payment bank); calls `record_vendor_payment` with mode `'neft'` and TDS left as the bill's.

- [ ] **Step 1:** unit tests for `bankWarning` (pending; 3 days → "changed 3 days ago by Ravi"; 31 days → null). **Step 2:** FAIL. **Step 3:** implement. **Step 4:** tests, typecheck, eslint → PASS.
- [ ] **Step 5: Commit** `feat(app): pay a vendor from the committee Home with copy buttons and a bank-change warning`.

### Task 9: Deep links from notifications

**Files:**
- Modify: `src/components/NotificationBell.tsx` (`onOpen(link, refId)`; select `ref_id`), `src/views/society/SocietyDashboardPage.tsx`, `src/components/committee/CommitteeHome.tsx` (accept `openItemId`)

- [ ] **Step 1:** In approver mode a notification with `link 'expenses'|'approvals'|'requests'` and a `ref_id` opens `ItemDetail` for that item if it is in the inbox, else the tab as today. Manager mode keeps today's tab navigation and, for a rejected bill, opens Vendor bills filtered to it.
- [ ] **Step 2:** typecheck, eslint, build → PASS. **Step 3: Commit** `feat(app): a notification opens the item it is about`.

### Task 10: Members — invite a Manager, the tick, and Send again / pending bank details

**Files:**
- Modify: `src/views/society/tabs/MembersTab.tsx`, `src/components/VendorList.tsx`, `src/views/society/tabs/ExpenseBillForm.tsx`, `src/views/society/tabs/ExpensesTab.tsx`, `src/lib/vendor-edit.ts`, `tests/unit/vendor-edit.test.ts`

- [ ] **Step 1:** Members: "Invite a Manager" (email, optional "Access until" date) shown only when `planHasManager`, else a line "A Manager needs the Basic or Pro plan." with a link to Plan; manager rows show "Manager · until {date}" and Remove; the "Keeps the books" checkbox label becomes **"Does the society's work"** with help text "Gets the Manager's screens. What they make, the other committee members approve."
- [ ] **Step 2:** Vendors: a vendor with a pending change shows "Bank details waiting for approval" under its name; saving bank details shows "Saved. The committee must approve the new bank details." (`vendorPatch` unchanged; add a unit test that a bank-only patch is reported by a new `hasBankChange(patch): boolean`).
- [ ] **Step 3:** Vendor bills: a `rejected` bill shows the reason and, for workers, **Edit** + **Send again** (`resubmit_expense`).
- [ ] **Step 4:** unit tests, typecheck, eslint, build → PASS. **Step 5: Commit** `feat(app): invite a Manager, 'Does the society's work', send a rejected bill again`.

### Task 11: Final checks

- [ ] Unit tests all pass; DB suite log TOTAL all pass (Task 5 rerun if 052 changed since); `bun run typecheck`; eslint on changed files; `bun run build`.
- [ ] Commit any fixes; leave the branch unmerged for the final review.

# No Free plan — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the Free plan: a society pays (Basic / Pro), is in its trial, or is view-only ("lapsed") until the committee chooses and pays a plan.

**Architecture:** Migration `054_no_free_plan.sql` adds a `lapsed` subscription status and one guard, `society_is_writable(society_id)`, checked by a BEFORE INSERT OR UPDATE trigger (`a_plan_guard`) that a DO block attaches to every society-scoped table (and to child tables through their parent). The lifecycle lapses societies instead of moving them to Free; the paid-invoice path lifts the lapse at once. The app reads the lapse from `society_plan()` (committee) or `society_is_lapsed()` (residents) through one pure helper, `src/lib/plan-state.ts`.

**Tech Stack:** Next.js 15, React 19, Tailwind v4, Supabase Postgres + RLS, PGlite DB tests (`tests/db/harness.mjs`), node:test unit tests, Bun.

**Spec:** `docs/superpowers/specs/2026-12-03-no-free-plan-design.md`

## Global Constraints

- One new migration: `src/db/migrations/054_no_free_plan.sql` (053 is year close; Gate Lite becomes 055; now 056, after 055 Hisho names). Never edit 001–053. A redefined function is copied from its **latest** body in `ALL_MIGRATIONS_CONSOLIDATED.sql` and changed only where this plan says; grants re-stated.
- Rebuild the consolidated SQL with `node scripts/build-sql.mjs`. Never run `bun run db:migrate --apply`; the owner runs live SQL.
- DB tests one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs` (low RAM). Unit tests one file at a time: `node --test tests/unit/<file>.test.ts`. Lib files imported by node tests use explicit `.ts` extensions and stay pure (no supabase import).
- `bun run typecheck`; `npx eslint <files>` (never `bun run lint`).
- Commits: `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit …`, message ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Do not switch branches without the owner.
- App UI English only. Spec copy verbatim:
  - guard error: **"This society's Sahvaas plan has ended. The committee can choose a plan in Plan & billing."**
  - trial banner (≤ 7 days): **"Trial ends in N days. Choose a plan to keep using Sahvaas."**
  - renewal banner: **"Sahvaas renewal is unpaid — the society becomes view-only on <date>."**
  - view-only banner: **"This society's plan has ended. Sahvaas is view-only until the committee chooses a plan."** + **"See plans →"** (approvers only)
  - resident text: **"The society's Sahvaas plan has ended — you can view your bills but not pay through Sahvaas right now."**
- Guarded tables, by rule: **every table with a `society_id` column, plus `societies`, plus every table without `society_id` that has a foreign key to a guarded table**, except the exempt lists in Task 1. This automatically covers 053's year-close tables (054 runs after 053); `tests/db/plan-guard.test.mjs` enumerates them so a later migration (Gate Lite 055) cannot add an unguarded one silently.
- Data is never deleted because of the plan. DELETE is not guarded (the spec names inserts and updates).
- Existing DB tests that assume a Free plan are **updated, not deleted**: `saas-billing.test.mjs` (quote of `free`; "plans: Free and Basic differ…"; "trial over without paying: Free keeps…"; "renewal invoice, grace period, move to Free…"), `manager-role.test.mjs` (three `setPlan(…, 'free')` calls at lines ~44, ~112–114, ~178), `launch.test.mjs` (message text at ~134). `ads.test.mjs` keeps its direct `UPDATE … 'free'` fixture on purpose: the ads engine stays, dormant.

## Review Focus

1. A screen that writes while you only read (`mark_notices_seen` → `notice_reads`, `committee_inbox`, `home_cards`, `my_flat_statement`) in a lapsed society → it must still open without an error. Test in Task 1.
2. Signing in with a pending invite or a phone-matched flat in a lapsed society → sign-in succeeds, the invite stays pending and is claimed after renewal. Test in Task 3.
3. A lapsed society pays through the gateway webhook (no user session) → invoice paid, plan active, Sahvaas draft bill booked, writes open; nothing refused on the way. Test in Task 2.
4. The committee chooses again the plan it had before it lapsed (Basic → lapsed → Basic) → a new invoice from today, not "already on Basic"; the app does not mark it "Current plan". Tests in Tasks 2 and 5.
5. The nightly late-fee job meets one lapsed society among many → that society is skipped, every other society still gets its late fees (one exception must not abort the run). Test in Task 3.

---

### Task 1: Lapsed state and the one write guard (054 part A)

**Files:**
- Create: `src/db/migrations/054_no_free_plan.sql` (section A)
- Modify: `docs/superpowers/specs/2026-11-23-gate-lite-design.md`, `docs/superpowers/plans/2026-11-23-gate-lite.md` (Gate Lite migration number → 055 wherever it still says 053/054; add to the Gate Lite plan's Global Constraints: "Every new society table gets the plan guard `a_plan_guard` from 054; `tests/db/plan-guard.test.mjs` checks it.")
- Test: `tests/db/plan-guard.test.mjs`

**Interfaces:**
- Produces (all `SET search_path = public`; helpers `STABLE SECURITY DEFINER`, granted to `authenticated`, revoked from `PUBLIC, anon`):
  - CHECK constraints replaced: `subscriptions_status_check` = `('trial','active','past_due','suspended','lapsed')`; `societies_subscription_status_check` = `('trial','active','suspended','cancelled','lapsed')`. A lapsed society keeps `societies.is_active = true`.
  - `society_is_lapsed(p_society_id UUID) RETURNS BOOLEAN` — subscription `status = 'lapsed'`, **or** `status = 'trial' AND trial_ends_on < current_date` (trial over, nightly job not run yet); false when there is no subscription row.
  - `society_is_writable(p_society_id UUID) RETURNS BOOLEAN` — true when any of: `is_platform_admin()`; system call = `auth.uid() IS NULL AND coalesce(auth.jwt() ->> 'role', '') <> 'anon'` (cron, migrations, service role); `current_setting('sahvaas.plan_guard', true) = 'off'` (transaction-local flag set only by the exempt functions in Task 2); `NOT society_is_lapsed(p_society_id)`.
  - `trg_plan_guard() RETURNS TRIGGER` — society = `NEW.id` when `TG_TABLE_NAME = 'societies'`, else `NEW.society_id` (separate IF statements); NULL society passes; otherwise `RAISE EXCEPTION` with the guard error text unless `society_is_writable`.
  - `trg_plan_guard_via() RETURNS TRIGGER` — `TG_ARGV[0]` parent table, `TG_ARGV[1]` FK column; looks the society up with `EXECUTE format('SELECT society_id FROM %I WHERE id = $1', …) USING (to_jsonb(NEW) ->> TG_ARGV[1])::uuid`, then the same check.
  - Trigger name **`a_plan_guard`**, `BEFORE INSERT OR UPDATE … FOR EACH ROW` (the name sorts first, so the plan message wins over other BEFORE triggers and RLS checks).
  - A DO block attaches `a_plan_guard` to: `societies`; every public base table with `society_id` not in `EXEMPT_SOCIETY = {audit_logs, notifications, notification_log, access_logs, otp_log, setup_events, usage_metrics, ad_daily_stats, subscriptions, platform_invoices, society_pricing_overrides, support_access_sessions, support_sessions}`; every base table without `society_id` that has a FK to a guarded table and is not in `EXEMPT_CHILD = {notice_reads}`, using the first such FK by constraint name (today: `bill_items, book_import_*, poll_votes, request_documents, request_events, staff_flats`).
  - `society_has_feature` redefined: `NOT society_is_lapsed(x) AND (<015 body>)`.
  - `society_can_view_feature(p_society_id UUID, p_key TEXT) RETURNS BOOLEAN` — `society_has_feature(x, k) OR (society_is_lapsed(x) AND k <> 'manager' AND k = ANY(<feature_keys of subscriptions.plan_id>))`. Reading follows the last plan (a lapsed trial = Pro); writing is stopped by the guard.
  - `has_professional_permission` (latest: 015) uses `society_can_view_feature(target_society_id, 'ca_portal')`; `tds_register` (latest: 051) calls `require_feature` only when `NOT society_can_view_feature(p_society_id, 'tds_register')`.

- [ ] **Step 1: Write the failing test** `tests/db/plan-guard.test.mjs`. Fixture (pattern of `saas-billing.test.mjs`): platform owner; society on Basic via `subscriptions` (status active, period to `current_date + 300`) with secretary, a resident owner of flat 101 with one issued bill and one notice, a CA with `["view_expenses","view_reports"]`, a Manager; one expense. `const lapse = (sid) => db.query("UPDATE subscriptions SET status='lapsed' WHERE society_id=$1", [sid])`; `const GUARD = /This society's Sahvaas plan has ended\. The committee can choose a plan in Plan & billing\./`.

```js
test('every society table is guarded, except the platform and log tables', ...)
  // expected = tables with society_id − EXEMPT_SOCIETY, + 'societies', + child tables with an FK to an expected table − EXEMPT_CHILD
  // assert.deepEqual(sorted(tables having pg_trigger tgname='a_plan_guard'), sorted(expected))
  // assert every name in EXEMPT_SOCIETY/EXEMPT_CHILD exists (a renamed table must be re-decided)
test('a lapsed society refuses every write with the plan message', ...)
  // table-driven, each assert.rejects(..., GUARD): secretary bulk_upsert_units; INSERT notices; INSERT expenses;
  // generate_bills; UPDATE society_settings; INSERT member_invites; resident submit_payment; resident INSERT complaints
test('trial over yesterday, nightly job not run: already view-only', ...)
  // status 'trial', trial_ends_on = current_date - 1 → society_is_lapsed true; bulk_upsert_units rejects GUARD
test('reading still works for everyone in a lapsed society', ...)            // Review Focus 1
  // secretary: SELECT count(*) FROM bills = 1; society_plan, committee_inbox, home_cards return; resident: home_cards,
  // my_flat_statement(unit, current_date-30, current_date), mark_notices_seen(ARRAY[notice]) succeed;
  // CA: SELECT count(*) FROM expenses = 1 (society_can_view_feature)
test('features are off and the Manager is plan-ended', ...)
  // society_has_feature(sid,'ca_portal') = false; society_can_view_feature(sid,'ca_portal') = true; is_valid_manager = false
test('the platform admin and system jobs still write; un-lapsing opens writes', ...)
  // owner bulk_upsert_units ok; superuser db.query INSERT notices ok; set status 'active' → secretary bulk_upsert_units ok
```

- [ ] **Step 2: Run** `TZ=UTC node --test tests/db/plan-guard.test.mjs` → Expected: FAIL (`'lapsed'` violates `subscriptions_status_check`).
- [ ] **Step 3: Write section A of `054_no_free_plan.sql`** with the interfaces above; Gate Lite doc edits.
- [ ] **Step 4: Run** the test → PASS; then `saas-billing`, `manager-role`, `ca-workspace` DB tests one at a time → PASS or only the Free-plan cases listed in Global Constraints fail (they are fixed in Task 2/3).
- [ ] **Step 5: Commit** `feat(db): lapsed state and one plan guard on every society table (054)`.

### Task 2: Trial, lapse, choose and pay — no Free plan (054 part B)

**Files:**
- Modify: `src/db/migrations/054_no_free_plan.sql` (section B), `tests/db/saas-billing.test.mjs`
- Test: `tests/db/no-free-plan.test.mjs`, `tests/db/no-free-plan-upgrade.test.mjs`

**Interfaces:**
- Consumes `society_is_lapsed`, `society_is_writable`, the `sahvaas.plan_guard` flag (Task 1).
- Produces:
  - Data: `subscription_plans` `free` → `is_active = false` (row kept). Basic: `features_included = '["Billing & UPI collection","Receipts","Notices & tickets","Double-entry books","CA & auditor portal","Asset register & depreciation","Manager login (staff or agency)"]'`, `description = 'Everything to run the society, including the CA portal.'`. Pro unchanged.
  - Data fix: every subscription whose `plan_id` is `free` → `plan_id = plan_id_of('pro')`, `status = 'trial'`, `current_period_start = current_date`, `trial_ends_on = current_period_end = current_date + trial_days - 1`, `next_plan_id = NULL`, and `societies.subscription_status = 'trial'` (when `trial_days <= 0`: status `'lapsed'`, `trial_ends_on = current_date - 1`, period end NULL, society `'lapsed'`). Every `next_plan_id` pointing at `free` → NULL.
  - `start_trial(p_society_id)` (015): `trial_days <= 0` inserts status `'lapsed'`, `trial_ends_on = current_date - 1`, `current_period_end = NULL`, and sets `societies.subscription_status = 'lapsed'`.
  - `trg_society_start_trial()` (015): `PERFORM set_config('sahvaas.plan_guard', 'off', true)` before `start_trial`, so the society's own creation (membership, settings, accounts) is never refused.
  - `choose_plan(p_society_id, p_plan_code, p_term)` (latest: 052): the rate-0 / Free branch is removed; a rate-0 plan raises `'Choose Basic or Pro'`; an inactive plan keeps `'Unknown plan %'`; when `society_is_lapsed`, an issued `renewal` invoice is voided with the `new`/`upgrade` ones and the new period starts today.
  - `apply_platform_invoice_payment` (015): first statement `PERFORM set_config('sahvaas.plan_guard', 'off', true)`; the society mirror becomes `WHERE subscription_status IN ('trial', 'lapsed')` → `'active'`.
  - `run_subscription_lifecycle(p_today DATE)` (015) returns `{ trials_ended, renewal_invoices, in_grace, lapsed }`: (a) trial over → `status = 'lapsed'` (plan_id kept), society `'lapsed'`, audit `billing.trial_ended`; the old "scheduled switch to Free" step is deleted; (d) adds `AND s.status <> 'lapsed'` and, after `downgrade_days` from the renewal invoice, sets `status = 'lapsed'` (plan and period kept), society `'lapsed'`, audit `billing.lapsed`.
  - `society_plan(p_society_id)` (latest: 052): with `v_lapsed := society_is_lapsed(…)`: `plan_code 'lapsed'`, `plan_name 'Plan ended'`, `status 'lapsed'`, `in_trial false`, `features` = last plan's `feature_keys` minus `'manager'`, `show_ads false`; trial `plan_name` becomes `'Trial'`; `open_invoice.moves_to_free_on` is renamed **`view_only_on`** (same date: `issued_on + downgrade_days + 1`).

- [ ] **Step 1: Write the failing tests.** `tests/db/no-free-plan.test.mjs` (fixture as `saas-billing.test.mjs`: owner with gateway secret, societies via `create_society`, `runOn(d)` as owner, `sub(sid)`, the `GUARD` regex and `lapse(sid)` helper from Task 1):

```js
test('Free cannot be chosen, quoted or given; the row stays, inactive', ...)
  // choose_plan(s,'free') rejects /Unknown plan free/; subscription_quote(s,'free','annual') rejects /Unknown plan free/;
  // platform_assign_plan(s,'free') rejects /Unknown plan free/; SELECT is_active FROM subscription_plans WHERE tier_code='free' → false
test('trial over without paying: view-only; choosing and paying through the gateway opens everything at once', ...)  // Review Focus 3
  // trial_ends_on = current_date - 1; runOn(today).trials_ended = 1; sub → ['pro','lapsed']; societies.subscription_status 'lapsed'
  // society_plan → plan_code 'lapsed', plan_name 'Plan ended', show_ads false, features has 'tds_register' and not 'manager'
  // bulk_upsert_units rejects GUARD; choose_plan basic → period_start = today
  // anon gateway_record_payment(...) → status 'paid'; sub → ['basic','active']; bulk_upsert_units ok;
  // one 'software' expense 'pending_approval'; societies.subscription_status 'active'
test('a lapsed society can choose the plan it had before', ...)                // Review Focus 4
  // Basic paid → lapse via renewal path → choose_plan basic returns kind 'new', period_start today; the renewal invoice is 'void'
test('renewal unpaid: grace, then view-only after downgrade_days; paying the renewal opens it again', ...)
  // runOn(end+1) → 'past_due' (writes ok); runOn(renewDay+31).lapsed = 1 → status 'lapsed', tier still 'basic', pe = end;
  // society_plan.open_invoice.view_only_on = renewDay + 31; platform_mark_invoice_paid(renewal) → 'active', writes ok
test('trial_days 0: a new society starts view-only and its creator is still set up', ...)
  // UPDATE platform_settings SET value = value || '{"trial_days":0}' WHERE key='billing' (restore in finally);
  // create_society ok; creator membership active; sub status 'lapsed'; bulk_upsert_units rejects GUARD; choose_plan pro ok
test('the platform admin can give a lapsed society a complimentary plan', ...)
  // platform_assign_plan(s,'basic') → status 'active'; secretary bulk_upsert_units ok
```

`tests/db/no-free-plan-upgrade.test.mjs` (its own DB: `createDb({ upTo: '053' })`, then `applyMigration(db, '054_no_free_plan.sql')`):

```js
test('existing Free societies get a fresh trial from the migration date', ...)
  // before 054: F on free (status 'active', period_end NULL), S on pro with next_plan_id = free, T in trial
  // after: F → ['pro','trial', te = today+29], societies 'trial'; S.next = null; T unchanged
```

Update `tests/db/saas-billing.test.mjs` (rename, keep the assertions that still hold):
  - quotes test: the `free` quote line → `assert.rejects(…, /Unknown plan free/)`.
  - "plans: …" → `'plans: Basic and Pro; Free stays in the table, inactive'`: `free.is_active` false; Basic `features_included` / `description` = the values above; Pro checks unchanged.
  - "trial over without paying: Free keeps…" → `'trial over without paying: view-only; the CA still reads; Basic opens writes again'`: `plan.plan_code 'lapsed'`; CA count 1; the second `professional_invites` insert and `add_existing_asset` reject GUARD; `tds_register` returns rows (last plan Pro); after Basic is paid CA count 2.
  - "renewal invoice, grace period, move to Free…" → `'… the society becomes view-only …'`: `[tier, status, pe]` = `['basic', 'lapsed', end]`.

- [ ] **Step 2: Run** each of the three files → Expected: FAIL (`choose_plan(…,'free')` succeeds; lifecycle moves to Free).
- [ ] **Step 3: Write section B** of 054 with the interfaces above.
- [ ] **Step 4: Run** `no-free-plan`, `no-free-plan-upgrade`, `saas-billing`, `plan-guard` one at a time → PASS.
- [ ] **Step 5: Commit** `feat(db): no Free plan — trial, then view-only until a plan is paid (054)`.

### Task 3: Sign-in, nightly jobs and the platform console functions (054 part C)

**Files:**
- Modify: `src/db/migrations/054_no_free_plan.sql` (section C), `tests/db/no-free-plan.test.mjs`, `tests/db/manager-role.test.mjs`, `tests/db/launch.test.mjs`; then `node scripts/build-sql.mjs`

**Interfaces:**
- Consumes `society_is_lapsed` (Task 1).
- Produces (latest bodies, one filter each):
  - `claim_my_invites()`, `claim_professional_invites()` (incl. its "expire" UPDATE), `attach_flats_by_phone(…)` (031; used by `claim_my_flats`): skip rows whose society `society_is_lapsed` — they stay pending, no error.
  - `apply_late_fees_all(p_as_of)` (010): loop `WHERE is_active AND NOT society_is_lapsed(id)`.
  - `send_dues_reminders(p_as_of)` (030): `AND NOT society_is_lapsed(b.society_id)`.
  - `platform_revenue()`, `platform_announce(…)` (037): plan key = `CASE WHEN society_is_lapsed(society_id) THEN 'lapsed' WHEN in_trial THEN 'trial' ELSE plan_code END` (no `'free'` fallback); `mrr` excludes lapsed societies.

- [ ] **Step 1: Write the failing tests** (append to `tests/db/no-free-plan.test.mjs`):

```js
test('signing in never fails because a society lapsed; the invite waits', ...)         // Review Focus 2
  // invite res2@ to flat 102 in society L, lapse L; new user res2@ → claim_my_invites() = 0, invite still 'pending';
  // same for a phone-matched flat via claim_my_flats() → '[]'; un-lapse → claim_my_invites() = 1
test('late fees and reminders skip a lapsed society and still run for the rest', ...)  // Review Focus 5
  // two societies with an overdue bill and a late-fee rule; lapse one; apply_late_fees_all() (superuser) does not throw;
  // the active society's bill gained the late fee, the lapsed one did not; send_dues_reminders() notifies only the active one
test('the platform counts lapsed societies and can announce to them', ...)
  // platform_revenue().plans.lapsed = 1 and has no 'free' key; platform_announce('T','B','lapsed') sends to the lapsed committee only
```

Update `tests/db/manager-role.test.mjs`: the three `setPlan(…, 'free')` become a `lapse(sid)` helper (`UPDATE subscriptions SET status='lapsed'`) and back with `setPlan(…, 'basic'/'pro')`: the invite case expects `GUARD` instead of `/Basic or Pro/`; the "committee keeps its work rights on Free" comment becomes "the committee keeps its role; the plan guard stops writes" and adds `assert.rejects(secretary bulk_upsert_units, GUARD)`; `society_has_worker` stays false. `launch.test.mjs`: message `'plans are Basic / Pro since 054'`.

- [ ] **Step 2: Run** `no-free-plan` → FAIL (claim raises the guard error; late fees throw).
- [ ] **Step 3: Write section C**; run `node scripts/build-sql.mjs`.
- [ ] **Step 4: Run** `no-free-plan`, `manager-role`, `launch`, `consolidated`, `notifications`, `late-fee-cover`, `joining-link`, `mobile-login`, `platform` one at a time → PASS.
- [ ] **Step 5: Commit** `feat(db): sign-in, late fees and reminders skip lapsed societies; platform counts them (054)`.

### Task 4: Full DB suite on 054

- [ ] **Step 1:** Run every `tests/db/*.test.mjs` one at a time with `TZ=UTC` (background) into `<scratchpad>/suite054.log`, ending with a `TOTAL pass/fail` line. Expected: all pass. A failure that only asserted Free-plan behaviour is updated (and named in the commit message); any other failure is a 054 bug — fix 054, not the test. Watch for a write refused in a test whose society's fixture trial already ended (the computed lapse): fix the fixture date, not the guard.
- [ ] **Step 2: Commit** test updates `test(db): expectations after 054 (no Free plan)`.

### Task 5: Committee app — plan state, banners, view-only dashboard, Plan & billing

**Files:**
- Create: `src/lib/plan-state.ts`, `tests/unit/plan-state.test.ts`
- Modify: `src/types/database.ts`, `src/views/society/SocietyDashboardPage.tsx` (~lines 196–215, 276–291, 553–572, every `canManage`/`canVerify`/`canEdit`/`canLock`/`canPropose` prop), `src/components/PlanBilling.tsx`

**Interfaces:**
- Consumes `society_plan()` shape from Task 2.
- Produces in `src/types/database.ts`: `Subscription.status` and `Society.subscription_status` add `'lapsed'`; `SocietyPlan.plan_code: 'trial' | 'lapsed' | 'basic' | 'pro'`; `open_invoice.view_only_on: string | null` (replaces `moves_to_free_on`).
- Produces in `src/lib/plan-state.ts` (pure; `import type` only):
  - `isLapsed(plan: Pick<SocietyPlan, 'status'> | null): boolean`
  - `planDate(iso: string | null | undefined): string` — `'05 Jan 2027'`, built from a month-name array (not `toLocaleDateString`, so tests do not depend on ICU); `'—'` for empty.
  - `planBanner(plan: SocietyPlan | null, today: string /* YYYY-MM-DD */, canGovern: boolean): { tone: 'rose' | 'sky'; text: string; showLink: boolean } | null` — order: lapsed (`rose`, view-only text) → `past_due` (`rose`, renewal text with `planDate(open_invoice.view_only_on)`) → `plan_code === 'trial'` and 0–7 days left (`sky`; N = 1 → "Trial ends in 1 day. …", N = 0 → "Trial ends today. Choose a plan to keep using Sahvaas.") → null. `showLink = canGovern` for every banner.
  - `currentPlanCode(plan: SocietyPlan | null): string | null` — null when lapsed; in trial the paid plan only if one was paid in the trial; else `paid_plan_code`.
  - `RESIDENT_LAPSED_TEXT` = the resident text from Global Constraints.

- [ ] **Step 1: Write the failing test** `tests/unit/plan-state.test.ts`:

```ts
test('view-only banner wins and links only for approvers', ...)
  // planBanner({...lapsed}, '2027-01-10', true) → { tone:'rose', text:"This society's plan has ended. Sahvaas is view-only until the committee chooses a plan.", showLink:true }
  // same with canGovern false → showLink false
test('renewal unpaid names the view-only date', ...)
  // past_due, view_only_on '2027-02-05' → text 'Sahvaas renewal is unpaid — the society becomes view-only on 05 Feb 2027.'
test('trial banner from 7 days down to today', ...)
  // trial_ends_on today+7 → 'Trial ends in 7 days. Choose a plan to keep using Sahvaas.'; +1 → '… in 1 day. …'; +0 → 'Trial ends today. …'; +8 → null
test('a lapsed society has no current plan, so the old plan can be chosen again', ...)   // Review Focus 4
  // currentPlanCode({status:'lapsed', paid_plan_code:'basic', in_trial:false, plan_code:'lapsed'}) === null
  // active basic → 'basic'; trial with nothing paid → null; trial with basic paid (plan_code 'basic', in_trial true) → 'basic'
test('planDate', ...)  // '2027-01-05' → '05 Jan 2027'; null → '—'
```

- [ ] **Step 2: Run** `node --test tests/unit/plan-state.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** `plan-state.ts`; then wire the app:
  - `SocietyDashboardPage`: `const planLapsed = isLapsed(plan)`; `viewOnly = !canDoWork || planLapsed`; props written `isAccountant || !viewOnly` become `(isAccountant && !planLapsed) || !viewOnly`; `showCommitteeHome` also needs `!planLapsed` (approvers land on the dashboard); the banner comes from `planBanner(plan, todayIST(), canGovern)` — a button with "See plans →" when `showLink`, a plain `role="note"` box otherwise. The Manager's "Plan ended — ask the committee" screen is unchanged.
  - `PlanBilling`: plans list filtered to `Number(monthly_rate_per_unit_inr) > 0`; every Free branch removed (confirm dialog, "Switch to Free", "Free" price, "Residents see local offers" line, "You are on the Free plan." notice); `currentPaid = currentPlanCode(plan)`; trial header "Trial · all features"; a lapsed section: title **"Plan ended"**, text **"Sahvaas is view-only until the committee chooses a plan. Nothing has been deleted — choose Basic or Pro below and pay the invoice to open everything again."**; `past_due` line: **"Renewal unpaid — the society becomes view-only on {planDate(view_only_on)}. Everything keeps working until then."**
- [ ] **Step 4: Run** the unit test, `node --test tests/unit/committee-mode.test.ts`, `bun run typecheck`, `npx eslint src/lib/plan-state.ts src/views/society/SocietyDashboardPage.tsx src/components/PlanBilling.tsx src/types/database.ts` → PASS.
- [ ] **Step 5: Commit** `feat(app): plan-ended view-only mode, new plan banners, no Free in Plan & billing`.

### Task 6: Residents — view-only notice, no paying through Sahvaas, no ads

**Files:**
- Modify: `src/views/resident/ResidentDashboardPage.tsx` (pay buttons ~485–521, SponsoredCard ~13, ~593, ~645)

**Interfaces:**
- Consumes `society_is_lapsed(p_society_id)` RPC (Task 1), `RESIDENT_LAPSED_TEXT` (Task 5).

- [ ] **Step 1:** Load `society_is_lapsed` once per `activeSociety.id` into `planEnded` (false until known). When true: a warning `Banner` with `RESIDENT_LAPSED_TEXT` at the top of the overview; the UPI pay buttons, "How to pay", "Record a payment" and `openPayDialog` are not rendered/no-op. Bills, receipts, statements and notices still show.
- [ ] **Step 2:** Remove the `SponsoredCard` import and both renders (the component file stays: the dormant ads console previews with it).
- [ ] **Step 3:** `bun run typecheck`; `npx eslint src/views/resident/ResidentDashboardPage.tsx` → PASS.
- [ ] **Step 4: Commit** `feat(app): residents of a lapsed society can view but not pay; local offers removed`.

### Task 7: Platform console and public pages without Free

**Files:**
- Modify: `src/components/BillingConsole.tsx`, `src/components/platform/PlatformInsights.tsx`, `src/views/platform/PlatformDashboardPage.tsx`, `src/components/AdsConsole.tsx`, `src/views/public/PricingPage.tsx`, `src/views/public/HomePage.tsx`, `src/views/public/SecurityPage.tsx`

- [ ] **Step 1: Console.** BillingConsole: setting labels `trial_days` → **"Trial (days, 0 = no trial)"**, `downgrade_days` → **"View-only after renewal invoice (days)"**; intro ends **"…ends trials, sends renewal invoices and makes unpaid societies view-only."**; plan editor lists `basic`, `pro` only and drops the ads column; KPI "On Free (ads)" → **"Lapsed (view-only)"** = rows with `status === 'lapsed'`; status cell `lapsed` in `text-warning`, plan cell shows **"Lapsed"**. PlatformInsights: tile **"Ads this month vs OTP cost"**; announcement filter option `free` → `<option value="lapsed">Lapsed (view-only)</option>`. PlatformDashboardPage: `subscription_status` union and `STATUS_STYLES` gain `lapsed` (warning style), a disabled `<option value="lapsed">View-only (plan ended)</option>`, summary adds `• {count('lapsed')} view-only`. AdsConsole help text: **"Dormant: Sahvaas has no Free plan, so no society shows local offers. Campaigns are kept for the record."**; save notice always "Campaign saved."
- [ ] **Step 2: Public pages.** PricingPage: `FALLBACK` = Basic (Task 2 text) and Pro; grid `md:grid-cols-2 max-w-3xl`; drop the `'₹0' / 'forever'` branch; h1 **"Try everything for 30 days. Then pay per flat."**; footer **"If a renewal isn't paid, the society becomes view-only — nothing is deleted, and paying brings everything back."** HomePage: FAQ answer **"Basic is ₹10 per flat per month and Pro is ₹18 (minimum 20 flats), with two months free when you pay yearly. New societies get a 30-day trial of everything, no card needed."**; pricing heading **"Try it for 30 days. Then from ₹10 per flat a month."**, sub **"Basic runs the whole society; Pro adds GST and Tally tools. Pay yearly and get two months free."**; "Start free" buttons → **"Start the 30-day trial"**. SecurityPage: remove the "Local Offers on the Free Plan — No Tracking" block.
- [ ] **Step 3: Verify** `bun run typecheck`; eslint on the seven files; `git grep -n -i "free plan\|switch to free\|moves_to_free\|'free'" -- src` lists only `SubscriptionPlan.tier_code` in `src/types/database.ts`.
- [ ] **Step 4: Commit** `feat(app): platform console counts lapsed societies; pricing and home pages without a Free plan`.

### Task 8: Final checks

- [ ] Unit tests one file at a time (all pass); DB suite log TOTAL all pass (rerun Task 4 if 054 changed since); consolidated SQL rebuilt and committed; `bun run typecheck`; eslint on every changed file; `bun run build`.
- [ ] Commit any fixes; leave the branch unmerged and unpushed for the owner's review. Tell the owner the live SQL to run is 054 (after 053) and that the builder kept the 30-day trial (spec "Builder calls").

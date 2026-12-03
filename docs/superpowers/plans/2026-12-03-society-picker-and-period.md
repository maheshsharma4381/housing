# Choose a society, work in a period, Day Book — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Manager / Accountant / CA picks a society from a plain Tally-style list, works inside one chosen period (FY or custom dates) on every money screen, never saves into a locked year, still sees pending work from any year, and reads a Day Book.

**Architecture:** App only, no migration. Pure helpers in `src/lib/period.ts`, `src/lib/society-picker.ts` and `src/lib/day-book.ts` (unit-tested with `node --test`). A `PeriodProvider` React context (per user + society, remembered in localStorage) feeds a period button, a strip and the money screens; each screen adds a date filter to its period query and loads its pending items with a second, undated query.

**Tech Stack:** Next.js 15, React 19, Tailwind v4 tokens (`bg-surface`, `text-fg-muted`, `bg-brand-soft`, `bg-warning-soft`…), Supabase JS, lucide-react, `node --test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-03-society-picker-and-period-design.md`

## Global Constraints

- No migration, no new database object, no change to RLS. Reads only existing tables / RPCs (`books_locked_until`, `book_imports`, `journal_entries`, …).
- App UI English only. Copy verbatim:
  - list page title `Choose a society`, sub-line `N societies`, search placeholder `Search`;
  - ended row `Plan ended — ask the committee`;
  - sidebar link `Switch`;
  - year tags `Current` / `Open` / `Locked` / `Imported`; menu headings `Financial year`, `Custom dates`; button `Apply`;
  - yellow strip `You're working in FY 2025-26. New entries will be dated in that year.` + link `Back to FY 2026-27`;
  - grey strip `FY 2024-25 is locked. You can view and download, not change.` (imported: `FY 2024-25 is before your imported books. You can view and download, not change.`);
  - save refusal `FY 2024-25 is locked — choose a date after 31 Mar 2025` / `FY 2024-25 is before your imported books — choose a date after 31 Mar 2025`;
  - report `Day Book` with columns `Date`, `Particulars`, `Type`, `No.`, `Debit`, `Credit`.
- FY = 1 April – 31 March. "Today" = IST (`todayIST()` from `src/lib/payment-details.ts`). Dates are `YYYY-MM-DD` strings compared as strings.
- Period storage key: `sahvaas.period.<userId>.<societyId>`, value JSON `{"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`; unreadable / invalid / from > to → current FY.
- Look: mockup v3 — app's Inter + tokens, 44 px touch rows on phone, period button = calendar icon + label + `▾`, `h-9` bordered button like existing `Button variant="secondary"`.
- Committee simple Home (`src/components/committee/*`) and the resident portal get **no** period button and no period filtering. `FlatStatement` on My account keeps its own picker.
- Lib files imported by node tests use explicit `.ts` import extensions.
- Commit with `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit …`; message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Checks: `node --test tests/unit/<file>.test.ts`, `bun run typecheck`, `npx eslint <files>` (not `bun run lint`).

## Review Focus

1. A custom period that crosses a locked year (e.g. 1 Jan 2025 – 30 Jun 2025 with FY 2024-25 locked): Add stays visible, the default entry date must not land in the locked part, and a save dated 15 Mar 2025 is refused with the exact copy — Task 1 `defaultEntryDate` / `entryDateBlock` tests.
2. A pending item older than the period (unpaid bill from FY 2024-25 while viewing FY 2026-27, or a payment to verify from last year) must still be listed, with its year tag, and stay actionable on a locked period — Task 5 / 6 pending-filter tests.
3. A user whose remembered period is stale (storage cleared, garbage JSON, half a value, from after to) must land on the current FY, not an empty or broken screen — Task 1 `readPeriod` tests.
4. The same society reachable two ways (Manager row + CA grant, or Secretary row + own-flat resident row) must appear once and open the society role's portal — Task 3 `pickerEntries` tests.
5. A Day Book entry whose `reference_event_type` is null or unknown must show as `Journal`, and an entry with several Dr lines must show its total once, not per line — Task 7 `voucherType` / `dayBookRow` tests.

---

### Task 1: Period helpers

**Files:**
- Create: `src/lib/period.ts`
- Test: `tests/unit/period.test.ts`

**Interfaces:**
- Produces:
  - `type Period = { from: string; to: string }`
  - `type YearStatus = 'current' | 'open' | 'locked' | 'imported'`
  - `interface YearOption { label: string; from: string; to: string; status: YearStatus }` (label like `FY 2026-27`)
  - `fyFor(date: string): Period` — the FY containing `date`
  - `fyLabel(p: Period): string` — `FY 2026-27`
  - `isWholeFy(p: Period): boolean`
  - `periodLabel(p: Period): string` — `FY 2026-27` for a whole FY, else `1 Apr 2026 – 30 Jun 2026`
  - `periodDates(p: Period): string` — always `1 Apr 2026 – 31 Mar 2027` (en-IN `d MMM yyyy`, en dash)
  - `inPeriod(date: string | null | undefined, p: Period): boolean`
  - `interface Locks { lockedUntil: string | null; importedUntil: string | null }`
  - `yearOptions(args: { firstDate: string | null; today: string } & Locks): YearOption[]` — newest first, from FY of `firstDate` (or current FY when null) to current FY
  - `periodStatus(p: Period, today: string, locks: Locks): YearStatus` — `locked`/`imported` when `p.to` ≤ that date (locked wins when both), `current` when today is inside, else `open`
  - `isReadOnly(p: Period, locks: Locks): boolean` — whole period on or before `max(lockedUntil, importedUntil)`
  - `defaultEntryDate(p: Period, today: string, locks: Locks): string` — today if inside; else `p.to` if `p.to` < today; else `p.from`; then, if that date is blocked, the day after the block date (only if still ≤ `p.to`, otherwise `p.to`)
  - `entryDateBlock(date: string, locks: Locks): string | null` — exact copy from Global Constraints, naming the FY of `date` and the block date formatted `31 Mar 2025`
  - `readPeriod(userId: string, societyId: string, today: string, storage?: Pick<Storage, 'getItem'>): Period`
  - `savePeriod(userId: string, societyId: string, p: Period, storage?: Pick<Storage, 'setItem'>): void`

- [ ] **Step 1: Write the failing tests** in `tests/unit/period.test.ts` (import from `../../src/lib/period.ts`):

```ts
test('fyFor and labels', () => {
  assert.deepEqual(fyFor('2026-12-03'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(fyFor('2027-03-31'), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(fyFor('2026-04-01'), { from: '2026-04-01', to: '2027-03-31' });
  assert.equal(fyLabel({ from: '2025-04-01', to: '2026-03-31' }), 'FY 2025-26');
  assert.equal(periodLabel({ from: '2026-04-01', to: '2027-03-31' }), 'FY 2026-27');
  assert.equal(periodLabel({ from: '2026-04-01', to: '2026-06-30' }), '1 Apr 2026 – 30 Jun 2026');
  assert.equal(periodDates({ from: '2026-04-01', to: '2027-03-31' }), '1 Apr 2026 – 31 Mar 2027');
});

test('year options run newest first with their status', () => {
  const ys = yearOptions({ firstDate: '2023-09-10', today: '2026-12-03', lockedUntil: '2024-03-31', importedUntil: '2025-03-31' });
  assert.deepEqual(ys.map(y => [y.label, y.status]), [
    ['FY 2026-27', 'current'], ['FY 2025-26', 'open'], ['FY 2024-25', 'imported'], ['FY 2023-24', 'locked'],
  ]);
  assert.deepEqual(yearOptions({ firstDate: null, today: '2026-12-03', lockedUntil: null, importedUntil: null }).map(y => y.label), ['FY 2026-27']);
});

test('read-only only when the whole period is locked or imported', () => {
  const locks = { lockedUntil: '2025-03-31', importedUntil: null };
  assert.equal(isReadOnly({ from: '2024-04-01', to: '2025-03-31' }, locks), true);
  assert.equal(isReadOnly({ from: '2025-01-01', to: '2025-06-30' }, locks), false);
});

test('default entry date stays inside the period and out of a locked part', () => {
  const none = { lockedUntil: null, importedUntil: null };
  assert.equal(defaultEntryDate({ from: '2026-04-01', to: '2027-03-31' }, '2026-12-03', none), '2026-12-03');
  assert.equal(defaultEntryDate({ from: '2025-04-01', to: '2026-03-31' }, '2026-12-03', none), '2026-03-31');
  assert.equal(defaultEntryDate({ from: '2025-01-01', to: '2025-06-30' }, '2026-12-03', { lockedUntil: '2025-03-31', importedUntil: null }), '2025-06-30');
  assert.equal(defaultEntryDate({ from: '2025-01-01', to: '2025-06-30' }, '2025-02-10', { lockedUntil: '2025-03-31', importedUntil: null }), '2025-04-01');
});

test('a date in a locked or imported year is refused with the year and the date', () => {
  assert.equal(entryDateBlock('2025-03-15', { lockedUntil: '2025-03-31', importedUntil: null }),
    'FY 2024-25 is locked — choose a date after 31 Mar 2025');
  assert.equal(entryDateBlock('2025-03-15', { lockedUntil: null, importedUntil: '2025-03-31' }),
    'FY 2024-25 is before your imported books — choose a date after 31 Mar 2025');
  assert.equal(entryDateBlock('2025-04-01', { lockedUntil: '2025-03-31', importedUntil: null }), null);
});

test('remembered period: valid one comes back, anything else is the current FY', () => {
  const store = (v: string | null) => ({ getItem: () => v });
  const cur = { from: '2026-04-01', to: '2027-03-31' };
  assert.deepEqual(readPeriod('u', 's', '2026-12-03', store('{"from":"2025-04-01","to":"2026-03-31"}')), { from: '2025-04-01', to: '2026-03-31' });
  for (const bad of [null, 'garbage', '{"from":"2026-05-01"}', '{"from":"2026-07-01","to":"2026-06-01"}', '{"from":"x","to":"y"}'])
    assert.deepEqual(readPeriod('u', 's', '2026-12-03', store(bad)), cur);
});
```

- [ ] **Step 2: Run** `node --test tests/unit/period.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/lib/period.ts` with the signatures above (storage defaults to `window.localStorage` inside try/catch; date formatting by hand from the ISO parts, no `Date` timezone shifts).
- [ ] **Step 4: Run** `node --test tests/unit/period.test.ts` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(app): period helpers — FY list, lock status, default entry date, remembered period`

---

### Task 2: PeriodProvider, period button and strip

**Files:**
- Create: `src/context/PeriodContext.tsx`, `src/components/PeriodButton.tsx`, `src/components/PeriodStrip.tsx`
- Modify: `src/views/society/SocietyDashboardPage.tsx` (desktop top bar right side before the bell; mobile header under the society name; wrap the page in the provider), `src/views/professional/ProfessionalDashboardPage.tsx` (header row next to the society badge; wrap in the provider)

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `PeriodProvider({ societyId, userId, children })`
  - `usePeriod(): PeriodState` (throws outside a provider) and `usePeriodOptional(): PeriodState | null`
  - `interface PeriodState { period: Period; setPeriod(p: Period): void; years: YearOption[]; status: YearStatus; readOnly: boolean; locks: Locks; ready: boolean; defaultDate: string; checkDate(date: string): string | null; isLockedDate(date: string | null | undefined): boolean }`
  - `<PeriodButton />` and `<PeriodStrip />` (no props; read the context)
  - `MONEY_TABS` constant in `src/lib/society-nav.ts`: `['billing','payments','expenses','reports','ledgers','billtypes','opening','assets','bank','audit']`

- [ ] **Step 1:** Provider loads, once per society: `rpc('books_locked_until', { p_society_id })`; the approved `book_imports` row (`status = 'approved'`, `as_of`, `fy_start`; a read error = none); the earliest `journal_entries.entry_date` for the society (`order asc limit 1`). `firstDate` = earliest of `fy_start`, that entry date. Until loaded, `ready=false` and the period is the remembered one with no locks. `setPeriod` saves via `savePeriod`.
- [ ] **Step 2:** `PeriodButton`: calendar icon + `periodLabel(period)` + `▾`; popover (click outside / Esc closes) with heading `Financial year`, one row per `YearOption` with its tag chip (Current = brand-soft, Open = warning-soft, Locked / Imported = surface-muted), then `Custom dates` with two `type="date"` inputs and `Apply` (disabled when from > to). Phone: same button, compact, in the mobile header.
- [ ] **Step 3:** `PeriodStrip`: nothing when `status === 'current'`; yellow strip for `open` (copy + `Back to FY …` link that sets the current FY); grey strip for `locked` / `imported`; a custom period that is not read-only and not current shows the yellow strip with `periodLabel`.
- [ ] **Step 4:** Show the button and strip only when the active tab is in `MONEY_TABS` (society dashboard) or is not `my_societies` (CA portal). Under each money page's title show `periodDates(period)` as the description line where the screen has a `PageHeader`.
- [ ] **Step 5: Verify** `bun run typecheck` and `npx eslint src/context/PeriodContext.tsx src/components/PeriodButton.tsx src/components/PeriodStrip.tsx src/views/society/SocietyDashboardPage.tsx src/views/professional/ProfessionalDashboardPage.tsx src/lib/society-nav.ts` — Expected: no errors. `node --test tests/unit/society-nav.test.ts` still passes.
- [ ] **Step 6: Commit** `feat(app): period button and strip on the money screens`

---

### Task 3: Choose a society

**Files:**
- Create: `src/lib/society-picker.ts`, `tests/unit/society-picker.test.ts`, `src/app/choose-society/page.tsx`, `src/views/ChooseSocietyPage.tsx`
- Modify: `src/context/AuthContext.tsx` (`computeRedirectPath`), `src/views/society/SocietyDashboardPage.tsx` and `src/views/professional/ProfessionalDashboardPage.tsx` (sidebar society card gets `Switch` → `/choose-society` when `needsPicker`; otherwise keep `WorkspaceSelector`)

**Interfaces:**
- Consumes: `SocietyMembership & { society; ended? }` rows and professional grants as `AuthContext` holds them; `APPROVER_ROLES` from `src/lib/committee-mode.ts`.
- Produces:
  - `interface PickerEntry { societyId: string; name: string; portal: '/society' | '/resident' | '/professional'; ended: boolean }`
  - `pickerEntries(memberships: PickerMembership[], grants: PickerGrant[]): PickerEntry[]` — one per society; society role beats a grant, a committee-side row (approver, committee_member, manager) beats a resident row → `/society`; resident only → `/resident`; grant only → `/professional`; live rows A–Z (case-insensitive), ended Manager rows last with name `Plan ended — ask the committee`
  - `needsPicker(memberships, grants): boolean` — ≥ 2 entries and at least one is work: a `manager` row, a row with `is_accountant`, or any grant
  - `filterEntries(entries: PickerEntry[], query: string): PickerEntry[]` — case-insensitive substring on name; ended rows always last
  - `PickerMembership = { society_id: string; role: string; is_active?: boolean; is_accountant?: boolean; ended?: boolean; society: { name: string } }`, `PickerGrant = { society_id: string; society: { name: string } }` (`role` is a plain string so the tests' literals typecheck; tests are inside `tsc`'s include)

- [ ] **Step 1: Write the failing tests** `tests/unit/society-picker.test.ts`:

```ts
test('one row per society; the society role wins over a CA grant and over a flat', () => {
  const m = [
    { society_id: 'A', role: 'manager', is_active: true, is_accountant: false, ended: false, society: { name: 'Green Valley CHS' } },
    { society_id: 'B', role: 'secretary', is_active: true, is_accountant: false, ended: false, society: { name: 'lake View' } },
    { society_id: 'B', role: 'resident_owner', is_active: true, is_accountant: false, ended: false, society: { name: 'lake View' } },
  ];
  const g = [{ society_id: 'A', society: { name: 'Green Valley CHS' } }, { society_id: 'C', society: { name: 'Anand Nagar' } }];
  assert.deepEqual(pickerEntries(m, g).map(e => [e.societyId, e.portal]), [['C', '/professional'], ['A', '/society'], ['B', '/society']]);
});

test('ended Manager societies go last, under the plan-ended label', () => {
  const m = [
    { society_id: 'Z', role: 'manager', is_active: true, is_accountant: false, ended: true, society: { name: 'Society' } },
    { society_id: 'A', role: 'manager', is_active: true, is_accountant: false, ended: false, society: { name: 'Zen Towers' } },
  ];
  const e = pickerEntries(m, []);
  assert.deepEqual(e.map(x => [x.name, x.ended]), [['Zen Towers', false], ['Plan ended — ask the committee', true]]);
});

test('the list shows only for two or more societies with at least one work role', () => {
  const row = (id: string, role: string, tick = false) => ({ society_id: id, role, is_active: true, is_accountant: tick, ended: false, society: { name: id } });
  assert.equal(needsPicker([row('A', 'manager')], []), false);
  assert.equal(needsPicker([row('A', 'secretary'), row('B', 'resident_owner')], []), false);
  assert.equal(needsPicker([row('A', 'manager'), row('B', 'resident_owner')], []), true);
  assert.equal(needsPicker([row('A', 'committee_member', true), row('B', 'resident_tenant')], []), true);
  assert.equal(needsPicker([row('A', 'resident_owner')], [{ society_id: 'C', society: { name: 'C' } }]), true);
});

test('search filters by name, any case', () => {
  const e = pickerEntries([], [{ society_id: '1', society: { name: 'Green Valley' } }, { society_id: '2', society: { name: 'Greenwood' } }, { society_id: '3', society: { name: 'Lake View' } }]);
  assert.deepEqual(filterEntries(e, 'GRE').map(x => x.name), ['Green Valley', 'Greenwood']);
});
```

- [ ] **Step 2: Run** `node --test tests/unit/society-picker.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `src/lib/society-picker.ts`.
- [ ] **Step 4: Run** the test — Expected: pass.
- [ ] **Step 5:** `computeRedirectPath`: after the platform-owner check, return `'/choose-society'` when `needsPicker(memberships, grants)`; else today's rules. Page `/choose-society` (inside `ProtectedRoute`, no public header): centred card per mockup v3 — `Choose a society`, `N societies`, search box (autofocus on desktop), list of names with `›`; ↑/↓ move the highlight, Enter opens; tap opens. Opening = `selectSociety(id)` then `navigate(entry.portal)`. An ended row opens `/society` (which already shows the Plan-ended screen). Signed out → login as today. Fewer than two entries → `navigate(getRedirectPath())`.
- [ ] **Step 6: Verify** `bun run typecheck`; `npx eslint` on the touched files; `node --test tests/unit/society-picker.test.ts tests/unit/committee-mode.test.ts tests/unit/memberships.test.ts`.
- [ ] **Step 7: Commit** `feat(app): Choose a society — Tally-style list after sign-in`

---

### Task 4: Pre-save date check on every money form

**Files:**
- Modify: `src/views/society/tabs/PaymentsTab.tsx` (record payment date), `src/views/society/tabs/ExpenseBillForm.tsx` (invoice date), `src/views/society/tabs/ExpensesTab.tsx` (vendor payment `paid_on`, TDS challan date, fix-bill invoice date, attach-invoice date), `src/components/committee/PaySheet.tsx` (paid-on date), `src/components/AdjustmentsPanel.tsx` (entry date), `src/views/society/tabs/BillingTab.tsx` (bill / due date of a new cycle)
- Create: `src/lib/entry-guard.ts`, `tests/unit/entry-guard.test.ts`

**Interfaces:**
- Consumes: `entryDateBlock`, `Locks` (Task 1); `usePeriodOptional()` (Task 2).
- Produces: `useEntryGuard(societyId: string): { check(date: string): string | null; defaultDate: string }` in `src/lib/entry-guard.ts` — uses the period context when present (its `locks`, `defaultDate`); otherwise (committee simple Home's PaySheet) loads `books_locked_until` + the approved import itself and defaults to today. Pure part `guardDate(date: string, locks: Locks): string | null` re-exports `entryDateBlock` behaviour for tests.

- [ ] **Step 1: Write the failing test** `tests/unit/entry-guard.test.ts`: `guardDate('2025-03-15', { lockedUntil: '2025-03-31', importedUntil: null })` equals the locked copy; `guardDate('2026-12-03', { lockedUntil: '2025-03-31', importedUntil: null })` is `null`; an empty date returns `null` (the form's own required-field check handles it).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** run — pass.
- [ ] **Step 5:** In each form above: initial date = `defaultDate` (instead of `todayIST()` / `today()`), and before calling the RPC / insert, `const msg = check(date); if (msg) { setError(msg); return; }`. Billing: the new cycle's bill date / month defaults inside the period the same way.
- [ ] **Step 6: Verify** typecheck + eslint on touched files; `node --test tests/unit/entry-guard.test.ts tests/unit/payment-details.test.ts tests/unit/rejected-bill.test.ts`.
- [ ] **Step 7: Commit** `feat(app): no entry is saved into a locked or imported year`

---

### Task 5: Maintenance bills and payments received follow the period

**Files:**
- Create: `src/lib/pending.ts`, `tests/unit/pending.test.ts`
- Modify: `src/views/society/SocietyDashboardPage.tsx` (bills load ~line 241), `src/views/society/tabs/BillingTab.tsx`, `src/views/society/tabs/PaymentsTab.tsx` (load ~line 64)

**Interfaces:**
- Consumes: `usePeriod` / `usePeriodOptional`, `inPeriod`, `fyFor`, `fyLabel` (Tasks 1–2).
- Produces (all pure, in `src/lib/pending.ts`):
  - `isPendingBill(b: { status: BillStatus }): boolean` — `issued`, `partially_paid`, `overdue`
  - `isPendingPayment(p: { status: PaymentStatus; payment_method?: string | null; cleared_at?: string | null }): boolean` — `pending_verification`, or a `cheque` not `rejected`/`refunded` with `cleared_at` null
  - `isPendingExpense(e: { status: ExpenseStatus }): boolean` — `pending_approval`, `rejected`, `approved`
  - `mergePeriodAndPending<T extends { id: string }>(inPeriod: T[], pending: T[], dateOf: (t: T) => string | null, p: Period): (T & { yearTag?: string })[]` — period rows first in their order, then pending rows dated before `p.from`, de-duplicated by id, each older pending row tagged `fyLabel(fyFor(date))`
  - `expenseDate(e: { invoice_date?: string | null; approved_at?: string | null; created_at: string }): string` — `coalesce(invoice_date, approved_at, created_at)` as an IST date

- [ ] **Step 1: Write the failing tests** `tests/unit/pending.test.ts`:

```ts
test('pending rules', () => {
  assert.equal(isPendingBill({ status: 'partially_paid' }), true);
  assert.equal(isPendingBill({ status: 'paid' }), false);
  assert.equal(isPendingPayment({ status: 'pending_verification' }), true);
  assert.equal(isPendingPayment({ status: 'verified', payment_method: 'cheque', cleared_at: null }), true);
  assert.equal(isPendingPayment({ status: 'verified', payment_method: 'upi', cleared_at: null }), false);
  assert.equal(isPendingExpense({ status: 'approved' }), true);
  assert.equal(isPendingExpense({ status: 'paid' }), false);
});

test('older pending rows follow the period rows, tagged with their year, once', () => {
  const p = { from: '2026-04-01', to: '2027-03-31' };
  const rows = mergePeriodAndPending(
    [{ id: 'a', d: '2026-05-01' }, { id: 'b', d: '2026-04-02' }],
    [{ id: 'b', d: '2026-04-02' }, { id: 'c', d: '2025-11-10' }],
    r => r.d, p);
  assert.deepEqual(rows.map(r => [r.id, r.yearTag ?? null]), [['a', null], ['b', null], ['c', 'FY 2025-26']]);
});

test('vendor bill date: invoice, else approval, else created (IST)', () => {
  assert.equal(expenseDate({ invoice_date: '2026-03-30', approved_at: null, created_at: '2026-04-02T10:00:00Z' }), '2026-03-30');
  assert.equal(expenseDate({ invoice_date: null, approved_at: '2026-03-31T20:00:00Z', created_at: '2026-03-01T00:00:00Z' }), '2026-04-01');
});
```

- [ ] **Step 2: Run** — FAIL. **Step 3:** implement `src/lib/pending.ts`. **Step 4:** run — pass.
- [ ] **Step 5:** Bills: two queries — `.gte('bill_date', from).lte('bill_date', to)` (paged with `fetchAll` from `src/lib/fetch-all.ts`, no 200 cap) and pending `.in('status', ['issued','partially_paid','overdue']).lt('bill_date', from)`; merge; show `yearTag` as a small `Badge tone="warning"` next to the date. Payments the same on `payment_date`; pending query = `status = 'pending_verification'` or cheque not cleared, dated before `from`. Reload when the period changes. Read-only period: hide `Issue bills` / `Record payment` and Edit / Delete on rows where `isLockedDate(date)`; Verify / Clear / Bounce on pending rows stay.
- [ ] **Step 6: Verify** typecheck + eslint; `node --test tests/unit/pending.test.ts`.
- [ ] **Step 7: Commit** `feat(app): bills and payments follow the period; older pending ones stay`

---

### Task 6: Vendor bills, vendor payments, bank match and adjustments follow the period

**Files:**
- Modify: `src/views/society/SocietyDashboardPage.tsx` (expenses load ~line 242), `src/views/society/tabs/ExpensesTab.tsx` (vendor payments ~line 93, challans ~line 94), `src/components/PendingVendorBills.tsx`, `src/views/professional/ProfessionalDashboardPage.tsx` (`ExpensesReadOnly` ~line 248), `src/components/BankReconciliation.tsx`, `src/components/AdjustmentsPanel.tsx`

**Interfaces:**
- Consumes: `isPendingExpense`, `mergePeriodAndPending`, `expenseDate` (Task 5); `usePeriodOptional` (Task 2).

- [ ] **Step 1:** Vendor bills: load the period by `expenseDate` (query `.or()` on `invoice_date` in range, or `invoice_date is null` and `created_at` in range — then filter exactly with `expenseDate` in the app), plus pending (`pending_approval`, `rejected`, `approved`) dated before `from`; merge with year tag. Vendor payments and TDS challans by `paid_on` in the period. `HomeCards` and the committee inbox are unchanged.
- [ ] **Step 2:** Bank reconciliation: statement lines with `transaction_date` in the period, plus lines still open (the component's existing `'open'` filter rule) dated before `from`, tagged. Match candidates unchanged.
- [ ] **Step 3:** Adjustments: approved entries in the period; proposals still waiting for a decision from any date.
- [ ] **Step 4:** Read-only period: hide `Add vendor bill`, `Record challan`, `Upload statement`, `Propose` for the period; Approve / Pay / Send again on pending rows stay.
- [ ] **Step 5: Verify** typecheck + eslint on touched files; `node --test tests/unit/pending.test.ts tests/unit/bank-statement.test.ts tests/unit/inbox.test.ts`.
- [ ] **Step 6: Commit** `feat(app): vendor bills, bank match and adjustments follow the period`

---

### Task 7: Reports follow the period; Day Book replaces Journal

**Files:**
- Create: `src/lib/day-book.ts`, `tests/unit/day-book.test.ts`
- Modify: `src/components/FinancialReports.tsx`

**Interfaces:**
- Consumes: `usePeriodOptional` (Task 2).
- Produces:
  - `type VoucherType = 'Bill' | 'Receipt' | 'Purchase' | 'Payment' | 'Depreciation' | 'Opening' | 'Journal'`
  - `voucherType(eventType: string | null | undefined): VoucherType` — `bill.*` → Bill; `payment.*`, `advance.*`, `opening_advance.*` → Receipt; `expense.approved`, `expense.self_approved` → Purchase; `expense.paid`, `expense.payment_recorded`, `vendor_payment.*`, `tds.deposited` → Payment; `depreciation.*` → Depreciation; `opening.*`, `opening_balance.*`, `import.opening` → Opening; anything else or null → Journal
  - `interface DayBookRow { id: string; date: string; particulars: string; type: VoucherType; number: string; debit: number; credit: number }`
  - `dayBookRow(j: JournalRow): DayBookRow` — `debit` = sum of positive lines (the entry total), `credit` = 0, except Payment and Purchase which show the total under `credit` and 0 under `debit` (as in mockup v3)
  - `dayBookTotals(rows: DayBookRow[]): { debit: number; credit: number }`

- [ ] **Step 1: Write the failing tests** `tests/unit/day-book.test.ts`:

```ts
test('voucher types', () => {
  assert.equal(voucherType('bill.issued'), 'Bill');
  assert.equal(voucherType('payment.verified'), 'Receipt');
  assert.equal(voucherType('expense.approved'), 'Purchase');
  assert.equal(voucherType('vendor_payment.recorded'), 'Payment');
  assert.equal(voucherType('depreciation.run'), 'Depreciation');
  assert.equal(voucherType('import.opening'), 'Opening');
  assert.equal(voucherType('adjustment.approved'), 'Journal');
  assert.equal(voucherType(null), 'Journal');
  assert.equal(voucherType('something.new'), 'Journal');
});

test('an entry shows its total once, on its side', () => {
  const j = { id: '1', entry_number: 'JV-0412', entry_date: '2026-04-01', reference_event_type: 'bill.issued', narration: 'April bills',
    ledger_entries: [{ id: 'a', amount: 1000, accounts: null }, { id: 'b', amount: 3000, accounts: null }, { id: 'c', amount: -4000, accounts: null }] };
  assert.deepEqual(dayBookRow(j), { id: '1', date: '2026-04-01', particulars: 'April bills', type: 'Bill', number: 'JV-0412', debit: 4000, credit: 0 });
  const pay = { ...j, reference_event_type: 'vendor_payment.recorded' };
  assert.deepEqual([dayBookRow(pay).debit, dayBookRow(pay).credit], [0, 4000]);
  assert.deepEqual(dayBookTotals([dayBookRow(j), dayBookRow(pay)]), { debit: 4000, credit: 4000 });
});
```

- [ ] **Step 2: Run** — FAIL. **Step 3:** implement `src/lib/day-book.ts` (`JournalRow` moves here from `FinancialReports.tsx` and is exported). **Step 4:** run — pass.
- [ ] **Step 5:** `FinancialReports`: when a period context exists, `from`/`to` = the period and `asOf` = `period.to`; remove the From / To / As of inputs and the FY quick button there (keep them when there is no context). Report key `journal` → label `Day Book`. Day Book view: oldest first (entry date, then number), a table with the six columns, a type filter (`All types` + the seven types), click / Enter on a row toggles its Dr / Cr lines (the current line rendering), totals row at the foot, paged 100 rows per page with Previous / Next (all rows already load via `loadJournal`); remove the "Showing 200 of" cap. CSV and Tally XML exports unchanged (whole period).
- [ ] **Step 6: Verify** typecheck + eslint; `node --test tests/unit/day-book.test.ts tests/unit/tally-xml.test.ts tests/unit/csv-export.test.ts`.
- [ ] **Step 7: Commit** `feat(app): reports follow the period; Day Book`

---

### Task 8: Ledgers and fixed assets follow the period; final checks

**Files:**
- Modify: `src/components/PartyLedgers.tsx` (range ~line 41), `src/components/AssetRegister.tsx` (`fyEnd` ~line 31, select ~line 127), `src/components/FlatStatement.tsx` (only when inside a period context)

**Interfaces:**
- Consumes: `usePeriodOptional`, `yearOptions`, `fyFor` (Tasks 1–2).

- [ ] **Step 1:** PartyLedgers: range = the period when a context exists; its own range inputs hidden then. FlatStatement: inside a context, use the period and hide its picker; on My account (no context) unchanged.
- [ ] **Step 2:** AssetRegister: `fyEnd` = `fyFor(period.to).to`; its year `<select>` goes when a context exists. `Post depreciation` hidden when that FY is locked / imported.
- [ ] **Step 3: Verify the whole branch:** `node --test "tests/unit/*.test.ts"` (all pass), `bun run typecheck`, `npx eslint src`, `bun run build` (compiles).
- [ ] **Step 4: Commit** `feat(app): ledgers and fixed assets follow the period`

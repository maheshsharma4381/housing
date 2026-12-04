# Closing a year — design (Part 3 of 3)

Date: 2026-12-03 · Status: decided by the owner in conversation; remaining calls made by the builder
(owner: "u decide the best", away) · Migration: 053_year_close.sql (Free-plan removal is 054, Gate Lite moves to 055; now 056)
Builds on Part 1 (052, approver / maker-checker) and Part 2 (period selector, app only).

## Intent

A society's books for a financial year are audited once, after 31 March, and must then never change.
Today the CA / Accountant / Manager can propose a year lock with only two checks (no pending
adjustment, no submitted opening balance) and the committee approves it. Nothing makes sure the year
is actually finished, the auditor never signs off inside the app, and a mistake found after the lock
has no proper home.

Success: the Manager sees one checklist that tells them exactly what is left before the audit can
close; the auditor (or the Secretary for an auditor outside Sahvaas) marks "Audit complete" with the
report; another committee member approves; the year locks; and a later correction shows in the next
year as a "Prior period item".

## Goals

1. **Year-end checklist** for a chosen FY (the period selector's year), computed by the database:
   1. Payments verified — no payment dated in the FY is `pending_verification`; no cheque in the FY
      uncleared (not rejected / refunded).
   2. Bank reconciled — no bank statement line dated in the FY without a match. Not available on a
      plan without bank statement match: then a manual confirmation "Bank reconciled outside Sahvaas"
      by the Manager / Accountant / committee (who and when recorded).
   3. Depreciation posted — a `depreciation_runs` row for the FY; "Not needed" when the society has
      no active fixed assets in that FY.
   4. TDS deposited — TDS payable (ledger 2200) balance as at 31 March is nil; "Not needed" when no
      TDS was deducted in the FY.
   5. TDS returns filed — four quarterly returns (Q1–Q4 of the FY, form 26Q) recorded with filing date
      and acknowledgement number; "Not needed" when no TDS was deducted in the FY.
   6. No vendor bill stuck — no vendor bill dated in the FY (`coalesce(invoice_date, approved_at,
      created_at)`) that is `pending_approval`, `rejected` or `approved` but unpaid.
   7. No decision pending — no pending adjustment proposal dated in the FY and no submitted opening
      balance (today's two rules, now shown as items).
   Each item: **Done** (green), **Open** (red, with a count and a link to the screen that fixes it),
   **Not needed** (grey), or **Let go** (amber, by the Secretary with a written reason).
2. **Let go:** the Secretary (role `secretary`; `society_admin` too) may let an Open item go with a
   reason of at least 10 characters. Stored with who / when; shown on the checklist, in the audit
   trail and on the lock record. A let-go can be withdrawn by the Secretary until the year locks.
3. **TDS return records:** the Manager / Accountant / committee records each quarter's 26Q return
   (quarter, filed on, acknowledgement number, optional file). Editable until the year locks.
4. **Audit complete:** allowed only when every item is Done, Not needed or Let go.
   - The society's **Auditor** (a CA-portal grant with role `auditor`) marks it from the CA portal.
   - If the society has no active auditor grant, the **Secretary** marks it.
   - Either way an audit report file (PDF / image) is required, plus the audit date and the
     auditor's name (prefilled for an auditor grant).
   - Marking creates the existing `year_lock` adjustment proposal (no new approval path), so the
     committee approves it in Approvals / the committee Home inbox. The person who marked cannot
     approve it (Part 1 maker-checker, including the two-member rule).
5. **Lock:** on approval the year locks exactly as today (`financial_year_locks`). The lock record
   carries the audit report, auditor name, audit date and the let-go list.
6. **Prior period adjustment:** a new adjustment kind `prior_period` proposed by the CA / Manager /
   Accountant, dated in the first open year, decided by the committee like a journal. Its lines must
   use a new ledger **"Prior Period Items"** (code 4900 under expenses, or an income-side twin if the
   builder finds the chart needs one) on the I&E side plus any balance-sheet ledgers; the reason must
   name the locked year it corrects (a chosen FY, stored). Reports show it as a separate line
   "Prior period items" in the Income & Expenditure; the Day Book type is `Journal` with a small
   "Prior period" chip.
7. **Screens:** "Audit & Year Close" (society dashboard, accounts group, and the CA portal's
   adjustments tab) shows, for the period's FY: the checklist, TDS returns, Let-go controls (Secretary
   only), the Audit complete box (auditor or Secretary), and the lock status / history. The old
   free-standing "Propose locking FY…" button goes; locking always goes through Audit complete.
   The committee simple Home shows the lock proposal as today, with the audit report as its
   attachment.

## Non-goals

- Filing TDS returns or talking to TRACES / the income-tax site.
- Unlocking (stays Sahvaas-support only, unchanged).
- A frozen copy of the audited reports (a locked year cannot change anyway).
- Changing how adjustments, depreciation or bank match work.

## Anti-goals

- A year locks while something in it is still unfinished, without a written reason on record.
- The person who marked Audit complete also approves the lock.
- The checklist is only a picture: a direct API call can still lock past an Open item.
- A correction after the lock edits the locked year.

## Approaches considered

1. **Database computes the checklist and enforces it (chosen).** One function returns the items;
   `mark_audit_complete` refuses unless the checklist is clear and creates the year-lock proposal;
   `decide_adjustment` keeps the maker-checker rule; tables for let-gos, TDS returns and the audit
   record. Needs migration 053.
2. Checklist only in the app; the database keeps today's lock rules. Rejected: the check is advisory
   and a direct call can still lock (anti-goal).
3. Snapshot the audited reports at lock. Rejected: nothing in a locked year can change, so a copy adds
   storage without value.

## Decided (owner)

- Secretary marks Audit complete when the auditor is not on Sahvaas (owner: "secretary").
- The Secretary may let a red item go with a written reason (owner: "haan, Secretary wajah likh kar
  jaane de sake").
- Approach 1; the owner delegated every remaining call ("u decide the best").

## Builder calls (mine)

- Let go and the Secretary-marks fallback are allowed for `secretary` and `society_admin` only (not
  Chairman / Treasurer), matching the owner's word "Secretary".
- An auditor grant that has expired or been revoked does not count; then the Secretary marks.
- If an auditor grant exists, only the auditor may mark (the Secretary cannot bypass an active
  in-app auditor).
- The FY for the checklist is the period selector's FY (`fyFor(period.to)`); only an ended FY
  (31 March < today IST) can be marked complete.
- Audit report upload reuses the society file storage (compressed for images, as other uploads).
- The checklist function is readable by everyone who can see the society's financials (committee,
  Manager, CA / auditor grants); writes follow `can_keep_books` (Manager / Accountant / committee) for
  TDS returns and bank confirmation, Secretary for let-go, auditor-or-Secretary for Audit complete.
- `lock_financial_year` (direct proposal) is kept for compatibility but now requires an audit-complete
  record for that FY; the app no longer calls it directly.
- Bank item counts only statement lines (the Pro feature); on Basic it is the manual confirmation.
- Notifications: Audit complete notifies the committee (like other approvals, with the report as
  attachment); approval / rejection notifies the person who marked.

## Left to the builder

- Exact table / column names, RLS policies, the I&E report change for "Prior period items", deep
  links, and DB tests for every rule above (including maker-checker, Secretary-only let-go, auditor
  precedence, refusal while Open, and that a direct `lock_financial_year` without audit complete is
  refused).

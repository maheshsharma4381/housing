# Manager does the work, the committee approves — design (Part 1 of 3)

Date: 2026-12-02 · Status: draft for the owner's approval · Migration: 052 (Gate Lite moves to 053)

## Intent

Today the Secretary, Chairman and Treasurer each get the full society dashboard (about 20 screens).
Most committee members are volunteers, often older, and open the app from a phone notification; the
full dashboard is too much for them. In larger societies the day-to-day work is really done by a
paid **Manager or Accountant** — in-house staff or an outsourced agency that runs many societies.

The owner's idea: the **Manager does the work; the committee only approves** — a notification
arrives, they open the item with its attachment, and approve or reject. Where a society has no
manager, one committee member ticks **"Does the society's work"** and does it themselves from the
same login.

Success: a committee member can clear everything waiting for them in under a minute on a phone,
without learning the dashboard; the manager never needs a committee login; and the person who
makes an entry is never the one who approves it.

## Goals

1. A new society role **Manager** (society staff or an agency). One login can be Manager in many
   societies. Invited by the committee; access can end on a date; the committee can remove it.
2. The Manager gets today's full working dashboard, **except** anything that is a committee
   decision (list below).
3. Secretary, Chairman and Treasurer get a new **simple Home** (the chosen design, below). The full
   society stays reachable read-only from "See the whole society (view only)".
4. A committee member with the **"Does the society's work"** tick also gets the Manager's screens,
   with an **Approve ↔ Work** switch. What they make, the other committee members approve.
5. A notification opens the exact item with its attachment (invoice, photo, proof); approve or
   reject right there.
6. When the committee rejects something, the Manager is notified with the reason.
7. Vendor payment: no separate payment approval. After a bill is approved, Treasurer/Secretary
   pay by net-banking and tap **"I have paid"** (UTR optional).
8. **Fraud guard:** changing a vendor's bank account or IFSC needs committee approval, and the
   To-pay screen warns when bank details changed recently. The society's own bank / UPI details
   are committee-only.

## Non-goals (this part)

- Tally-style "Select society" list and the FY selector (Part 2).
- Year-close checklist, auditor "Audit complete" lock, prior-period adjustment (Part 3).
- Paying vendors from inside the app (no bank integration; the committee pays in net-banking).
- Changing how CA / auditor professionals work (the CA portal stays as it is).

## Anti-goals (would make this a failure even if it works)

- The maker can approve their own entry (except the existing one-member-society rule).
- A Manager can change where money goes (vendor or society bank details) without the committee.
- The committee Home becomes another dashboard with menus; it must stay a to-do list.
- Two logins for one person.

## Who can do what

| | Manager (or committee with the tick, in Work mode) | Secretary / Chairman / Treasurer | Committee member (plain) |
|---|---|---|---|
| Maintenance bills, payments received (verify), notices, complaints, polls, staff, documents, flats (add/edit), vendors (add/edit, except bank details), vendor bills (create), owner mobiles | Yes | View (full society, view only) | View only (today's rule) |
| Approve / reject: vendor bills, join requests, NOC & flat requests, owner change, books adjustments, opening balance, books import, vendor bank-detail change | **No** | Yes (maker excluded) | No |
| Mark a vendor bill paid ("I have paid") | No (may add a missing UTR later, from bank match) | Yes | No |
| Committee roles, invite/remove Manager, CA & auditor invites, Plan & billing, society bank / UPI details, society settings | No | Yes | No |
| Audit trail | View | View | View |

Joining requests from residents still go straight to the committee.
Payment verification (UPI / cheque) needs no committee approval (decided).

## The committee's simple Home (chosen design)

Phone-first single to-do list (mockup chosen on 2026-12-02):

- Top: two numbers only — **Collected this month** (with % of bills) and **In bank**.
- **Waiting for you · N**: one card per item — type tag (Approve / To pay), title, amount, who
  made it, approval progress ("1 of 2 approved"), attachment thumbnail; big labelled
  **Approve** / **Reject** buttons.
- Tapping a card opens the item: attachment large (zoom; PDF or photo), amount, GST, TDS, this
  vendor's total this year, made by / when; Approve / Reject.
- **Approve** has no "Are you sure?"; an **Undo** bar shows for a few seconds. **Reject** always
  asks for a reason (sent to the Manager).
- **To pay** card → amount, vendor name, account number, IFSC each with a **Copy** button; a red
  warning if bank details changed in the last 30 days (who and when); **I have paid** sheet with
  optional UTR, paid-on date and bank account.
- Empty state: "All caught up" with this month's collection.
- Footer: "See the whole society (view only) →".
- Buttons ≥ 44 px with text labels, 16 px body text, high contrast. Works the same on desktop,
  centred.

## Approaches considered

1. **Manager as a new society role (chosen).** Members page invites a Manager like any member;
   an agency login is Manager in many societies via the existing society switch. Reuses all
   current screens; the work/approve split is enforced in the database. Needs migration 052.
2. Manager inside the CA portal (like the Accountant today). Rejected: the CA portal has no
   bills, flats, members, notices or requests screens — they would be rebuilt and kept twice.
3. Only a simple committee Home, no new role. Rejected: a manager would need a Secretary or
   Treasurer login and could approve their own work — the opposite of the idea.

## How (decided parts)

- **Role:** `society_memberships.role` gains `manager`; manager invites carry an optional
  access-until date (like professional invites). Expired access stops working on that date.
- **The tick:** the existing committee flag `is_accountant` ("Keeps the books") becomes
  **"Does the society's work"** (UI label; column name unchanged) and now grants the Manager's
  screens, not only the accounts screens. *(Builder's call recorded here: reuse the flag rather
  than add a second one.)*
- **Database rule split:** a "can do the work" check (manager, or committee with the tick, or
  today's committee roles where the committee still works) for creating and editing; every
  approve / decide function keeps "committee only, not the maker". A manager can never pass a
  decide function.
- **Vendor bank details:** an edit to `account_number` / `ifsc` by a non-committee user is saved
  as a pending change and applied only when the committee approves; the vendor keeps showing
  the old details until then. Changes record who and when (for the To-pay warning).
- **Notifications:** existing in-app bell + phone push. Each committee item links to its own
  detail page (deep link). New: notify the maker on reject (with the reason) and on approve.
- **Mark paid:** the existing vendor-payment recording, started from the committee's To-pay
  card; TDS and books entries stay exactly as today.

## Rules settled after the builder check

- **No Manager and nobody ticked (every society today):** the Secretary, Chairman and Treasurer
  keep today's full work rights, so no live society is locked out after 052. Their landing screen
  still becomes the simple Home, with a "Work" switch to reach the dashboard. As soon as a Manager
  or a ticked member exists, the committee roles lose work rights and keep approve + pay only.
  *(Call: it follows the owner's "if there is no manager, the committee does the work itself", without
  a data step.)*
- **Vendor bank details:** every new or changed account number / IFSC waits for committee approval,
  **including a new vendor created with bank details**, and including changes made by a committee
  member. One approval is enough; whoever made the change cannot approve it. Until approved, the
  vendor has no payable bank details (To pay shows "Bank details waiting for approval").
  *(Call: this closes the "new vendor with my own account" route.)*
- **Approvals cannot get stuck:** the approvals needed are the society's setting (1 or 2), but never
  more than the number of people who can approve, excluding the maker (minimum 1). Example: Secretary +
  Treasurer, Treasurer ticked and made the bill → the Secretary's one approval is enough. The existing
  one-member self-approval rule stays. *(Call.)*
- **The Manager does the books too:** the Manager (and a ticked member in Work mode) gets the Accounts
  screens (ledgers, bill types, opening balance, fixed assets, bank reconciliation, proposing a year
  lock, prior-year edits) and verifies member payments, for an outside Manager as well. This reverses
  027's "verifying payments is committee-only", as the owner decided ("the manager / accountant does
  all of it"). Locking a year itself stays with the committee (and the Auditor in Part 3).
- **A rejected vendor bill:** the Manager edits it and taps **Send again**; its approvals reset, the
  rejection reason and history stay on the bill, and the committee is notified again. *(Call: one bill
  with its history beats a second copy.)*
- **Who lands on the simple Home:** Secretary, Chairman, Treasurer and `society_admin`. A plain
  committee member with the tick works like a Manager (Work mode only, nothing to approve); without the
  tick they keep today's view-only dashboard. *(Call.)*

- **Plans (owner's decision):** a Manager is available only to societies on **Basic or Pro**, not
  Free. Inside a society the Manager sees exactly what that society's plan includes (the same
  feature gates as the committee). No separate charge to the agency. If a society moves to Free,
  its Manager can no longer open it (the society list shows "Plan ended — ask the committee") and
  the committee gets back today's work rights; the Manager's history stays in the audit trail.
  *(The "moves to Free" handling is my call.)*

## Left to the builder

- Exact deep-link URLs and the detail page layout per item type.
- Undo window length (3–6 s) and how Undo reverses an approval (only while still undoable, i.e.
  before a second approval or payment).
- Which current dashboard menus the Manager sees in which order.
- Test plan (DB tests for every decide function refusing a manager; RLS for vendor bank change).

## Later parts (decided in the same conversation; each gets its own short spec)

**Part 2 — Tally-style work:** Manager and Accountant both get a "Select society" list after login
(name, city, current FY, work waiting, search; single-society users skip it). Inside, a top
selector "XYZ Society · FY 2026-27"; changing the year switches every screen (bills, payments,
vendor bills, reports, ledgers) to that year; new entries default to dates in that year; a locked
year opens read-only. Balances already carry forward automatically (one continuous set of books;
surplus/deficit carried as "I&E A/c (brought forward)"; member arrears carry into the next bill),
and a change in an open past year flows into the next year's opening automatically.

**Part 3 — Closing a year:** a year-end checklist (all payments verified, bank reconciled,
depreciation run, TDS challans and return filed, no bill stuck in approval) must be green before
a lock can be proposed; the **Auditor marks "Audit complete"**, the committee approves, the year
locks; nothing dated in a locked year can change (already enforced); unlock stays Sahvaas-support
only. A mistake found after lock is corrected in the next year with a **prior period adjustment**.
Also: Manager / agency access ending on a contract date (built in Part 1) and manager
notifications (Part 1).

# Choose a society, work in a period, Day Book — design (Part 2 of 3)

Date: 2026-12-03 · Status: draft for the owner's approval · Migration: none (app only)
Builds on Part 1 (`2026-12-02-manager-and-committee-design.md`, migration 052, live).

## Intent

A Manager or an agency (and a CA / Auditor) looks after many societies and closes last year's books
while the new year has already started. Today they switch societies from a small dropdown, and each
money screen shows "the latest 200 rows" with no idea of a year; only Reports, Fixed Assets and
Ledgers pick dates, each on its own. The owner wants it to work **like Tally**: pick the society from
a plain list, then work inside a chosen period, and see a Day Book.

Success: an accountant opens Sahvaas, picks "Green Valley CHS", switches to FY 2025-26, and every
money screen, report and the Day Book shows that year; new entries are dated in it; a locked year
cannot be changed; and nothing still pending from an earlier year gets hidden by the switch.

## Goals

1. **Choose a society** screen after login: society names only, A–Z, a search box (typing filters;
   ↑ ↓ and Enter work on desktop; tap on phone). Single-society users never see it.
2. **Period button** in the top bar of every money screen: `FY 2026-27 ▾`. It opens a small menu:
   the society's financial years, each tagged **Current**, **Open** or **Locked**, and **Custom
   dates** (From / To + Apply), like Tally's period change.
3. Every money screen follows the chosen period (list below). New entries default to a date inside it.
4. **Still pending stays visible**: unfinished items from any year show on every period, with a
   small year tag (e.g. `FY 2025-26`).
5. A past open year shows a yellow strip: "You're working in FY 2025-26. New entries will be dated in
   that year. **Back to FY 2026-27**". A locked year shows a grey strip: "FY 2024-25 is locked. You can
   view and download, not change." and hides Add / Edit / Delete buttons.
6. **Day Book** in Reports (replaces the "Journal" report): one row per entry — Date, Particulars,
   Type, No., Debit, Credit — click a row to see its Dr / Cr lines; filter by type; CSV and Tally XML
   export stay. For everyone who can open Reports (Manager, committee, CA, Auditor).

## Non-goals

- Year-close checklist, "Audit complete", prior-period adjustment (Part 3).
- Remembering the period across devices (Approach 2, not chosen).
- Separate books per year (books stay one continuous ledger).
- Any change to the committee's simple Home or the resident portal (no period button there).
- New database objects or a migration.

## Anti-goals

- A pending item (unpaid flat dues, a vendor bill waiting for approval or payment, a payment to
  verify, an unmatched bank line) disappears because a different year is selected.
- Someone saves an entry into a year they did not mean to, without seeing which year they are in.
- The society list turns into a dashboard (badges, counts, cities) — the owner asked for names only.
- Three different year pickers on three screens that disagree.

## Approaches considered

1. **Period kept in the app, per society, per device (chosen).** The chosen period lives in the
   browser (like the remembered society today). Screens filter their queries by date; pending items
   are loaded separately with no date filter. Year locks are already enforced by the database
   (`books_locked_until`); the app reads the lock to show the grey strip and hide buttons. No
   migration, nothing for the owner to run in the SQL editor. Cost: a phone and a laptop may remember
   different years — the strip always shows which year is open.
2. Period saved on the server per user. Same, plus one table so all devices open the same year.
   Rejected for now: needs migration 053 (Gate Lite → 054) and a live DB step; can be added later.
3. Separate books per year (Tally "split company"). Rejected: Sahvaas keeps one continuous set of
   books with automatic carry-forward ("I&E A/c (brought forward)", member arrears); splitting breaks it.

## Decided (owner)

- Tally-style: the list shows names only; the period is chosen **inside** the society, with FY quick
  picks and custom From / To dates.
- Look and feel: mockup v3 (2026-12-03), built in the app's own design — Inter, the existing colour
  tokens, sidebar and top bar. Screens:
  - Choose a society: centred card, "Choose a society", "N societies", search box, a bordered list of
    names with `›`, selected row in brand-soft. Phone: full-width list, 44 px rows.
  - Sidebar: the society name card gets a **Switch** link (opens Choose a society).
  - Top bar: breadcrumb left; right: period button (calendar icon + `FY 2026-27 ▾`), then the bell.
    Phone: a small `FY 2026-27 ▾` under the society name in the mobile header.
  - Page header under it shows the dates: "1 Apr 2026 – 31 Mar 2027".
- Opening year: the year that was open last time for that society (Tally-like); first time, the
  current FY.
- New entry date: today if today is inside the period, otherwise the period's last day (e.g.
  31 Mar 2026 for FY 2025-26).
- Pending items show on every period with a year tag (owner: "baaki kaam har saal mein dikhte rahein").
- Day Book replaces the Journal report and is visible to Manager, Accountant, CA and Auditor — and,
  as now, to everyone else who can open Reports (the committee via "See the whole society"). *(The
  last part is my call: no per-report access rule.)*

## What follows the period

| Screen | In the period | Shown on every period (pending) |
|---|---|---|
| Maintenance bills | bills dated in the period | unpaid / part-paid bills of earlier periods |
| Payments received | payments dated in the period | payments waiting for verification; cheques not yet cleared |
| Vendor bills | bills dated in the period | bills waiting for approval, rejected (to fix), approved but not paid |
| Reports (I&E, Balance Sheet as at period end, R&P, Trial Balance, ledger, dues, payables, TDS, GST, Day Book) | the period | — |
| Party ledgers, flat statement | the period (opening balance as at its start) | — |
| Fixed assets / depreciation | the FY of the period's end | — |
| Bank reconciliation / statement match | statement lines in the period | unmatched lines of earlier periods |
| Adjustments (CA) | the period | proposals still waiting for a decision |

Not period-bound: flats, members, notices, complaints, polls, staff, documents, vendors list,
requests & NOCs, settings, audit trail.

## Rules settled by the builder (my calls)

- **Who sees Choose a society:** anyone with two or more societies where at least one is work —
  a Manager membership, a ticked member, or a CA / Auditor grant. Everyone else keeps today's landing.
  *(Call: keeps committee and resident landing unchanged, as promised.)*
- **Every society the person belongs to is in the list** (Tally shows every company), and each opens
  the portal for that person's role there: Manager / ticked member → society dashboard; Secretary,
  Chairman, Treasurer → the committee Home; resident → the resident portal; CA / Auditor → the CA
  portal. So the landing path is worked out per society, not once per login. *(Call.)*
- **Same society twice** (e.g. Manager and also a CA grant): one row; the society role wins (it opens
  the society dashboard). *(Call.)*
- **A society whose plan ended for its Manager:** the app cannot read its name any more (no access, by
  design in 052), so these rows go at the bottom, greyed, as "Plan ended — ask the committee", and open
  the existing Plan-ended screen. No migration for a name. *(Call; matches Part 1.)*
- **Years in the menu:** from the society's first financial year (the earliest of the opening-balance
  date, an approved books import's `fy_start`, and the first journal entry) to the current FY, newest
  first. **Current** = contains today (IST). **Locked** = ends on or before `books_locked_until`.
  **Imported** (grey, read-only like Locked) = ends on or before an approved books import's `as_of`,
  because the database already moves or refuses app entries dated there. **Open** = any other past
  year. *(Call.)*
- **No entry is saved into a locked or imported year.** The database does not refuse most of them:
  for receipts, bills, vendor bills and vendor payments it silently posts the journal to the day after
  the lock (`trg_journal_respect_lock`). So every money form checks its date before saving and refuses
  with "FY 2024-25 is locked — choose a date after 31 Mar 2025" (or "…is before your imported books").
  This matters for custom periods that cross a locked year. *(Call: follows the anti-goal.)*
- **Pending items stay actionable on any period, including a locked one**: recording a payment against
  an old unpaid bill, verifying a payment, approving or paying an old vendor bill — these are dated
  today, so they land in the current year as they do now. Only new entries dated in the locked period
  are hidden / refused. *(Call.)*
- **Custom dates** may cross years. The grey read-only strip shows when the whole period is locked or
  imported; otherwise the pre-save check above applies.
- **The period also drives the CA portal** (same button in its header) and the society dashboard for
  committee members who open "See the whole society (view only)".
- The per-screen year pickers on Reports, Fixed Assets and Party Ledgers go; they read the period
  instead. Reports that need one date (Balance Sheet, Trial Balance, Member dues, Payables ageing) use
  the **period end**; their separate "as at" input goes. *(Call: one place to choose dates.)*
- **Vendor bills' date** is `coalesce(invoice_date, approved_at, created_at)`, as the database already
  dates them.
- Lists in a period are no longer cut at the latest 200: they load the whole period (paged).
- Stored key: per user + society, like `sahvaas.activeSociety.<user>`; invalid or unreadable value →
  current FY.

## Day Book details

- Source: `journal_entries` with `ledger_entries` (as the Journal report today), for the period,
  oldest first by date then entry number.
- **Type** from `reference_event_type`: `bill.*` → Bill; `payment.*`, `advance.*` → Receipt;
  `expense.approved` / `expense.self_approved` → Purchase; `expense.paid`, `vendor_payment.*`,
  `tds.deposited` → Payment; `depreciation.*` → Depreciation; `opening*`, `import.opening` → Opening;
  everything else (adjustments, imports, round-off) → Journal. *(Exact map left to the builder;
  anything unknown is Journal.)*
- Particulars: the entry's narration (flat / vendor name first where the narration has it).
  Debit / Credit columns show the entry total on its main side.
- Click / Enter expands the entry's Dr / Cr lines (as the Journal report shows them today).
- Shows every entry of the period (paged), not only 200. Totals at the foot.

## Left to the builder

- Component and hook names; whether the period also goes into the URL for deep links.
- Exact paging and loading for the period lists; keyboard handling on Choose a society.
- How each existing query gets its date column (bills: `bill_date`; payments: `payment_date`;
  vendor bills: the coalesce above; vendor payments: `paid_on`; bank lines: `transaction_date`).
- Known gap, not fixed here: an entry already posted before this change into a locked year carries its
  old date on the source row and the next year's date on its journal, so a list and the Day Book can
  disagree for those few rows. The pre-save check stops new ones.
- Tests: unit tests for the period helpers (FY list, status, default entry date, pending filters,
  Day Book type map); browser check of the three screens.

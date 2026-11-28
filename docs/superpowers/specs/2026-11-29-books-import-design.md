# Books import: bring a society's year so far into Sahvaas

Date: 2026-11-29
Status: design, awaiting the product owner's approval
Asked for on 2026-11-28/29: a society that joins mid-year must bring its earlier transactions, not only a summary, so members see correct balances and the CA can make the year's accounts. Most societies do not use Tally, so Sahvaas needs its own import template (three sheets: ledgers, transactions, trial balance); Tally comes later. After upload, Sahvaas's trial balance must match the old software's, and any ledger that does not match must be shown. Imported entries must be correctable. Societies whose books keep no members' dues (cash basis) must be served too.

## 1. Intent

A society rarely starts on 1 April. When it joins in, say, October, April–September live in another tool: Excel or a register, MyGate/ADDA/NoBrokerHood, Vyapar/Busy/Zoho, or Tally at the CA's office. Today Sahvaas takes only a summary (026: the 31 March balance sheet plus one catch-up entry up to go-live). That gives correct closing balances but no vouchers: the CA cannot show the year's income and expenditure by month, a member's statement cannot show which bill or receipt made up their dues, and the auditor has nothing to tick.

Books import brings the whole year so far, voucher by voucher, from one Excel workbook that any society can fill. Sahvaas proves it got everything by matching its own trial balance to the old software's, row by row, before anything reaches the books. Two people sign it off. Mistakes found later are corrected with a reversal and a new entry, never by editing in place.

## 2. Goals, non-goals, anti-goals

**Goals**
1. A **Sahvaas import template** (.xlsx) with three sheets (Ledgers, Transactions, Trial Balance) that any society can fill from any old tool, pre-filled with its own ledgers, flats and vendors, with dropdowns for heads and ledgers. The Transactions sheet has the shape of a day book export (one line per ledger, debit or credit), so most tools' exports paste in.
2. Bring in **ledgers** (with their 31 March balances), including members, vendors and fixed assets, and **every transaction** from 1 April to a cut-off date, as real double-entry journals in the right ledgers.
3. **Create missing ledgers automatically** under the head the template row names; match existing ones by name.
4. **Trial balance match:** Sahvaas's trial balance on the cut-off date must equal the old software's. Show every row that does not match, with a hint and the ledger's lines.
5. **Maker-checker:** the CA or the society's Accountant prepares; a committee member other than the preparer approves. Nothing posts before approval.
6. **Corrections after approval** by reversal plus a corrected entry, with a reason and a second person; a whole import can be undone while nothing depends on it.
7. On go-live, **members' dues and advances and vendors' payables** become the same payable items the app already uses (opening dues bills, held advances, opening payables), so residents pay and the committee pays vendors as usual.
8. **Cash-basis books:** a society whose books have no members' dues gives each flat's dues on the cut-off date from its member register, and Sahvaas brings them into the books with one conversion entry.
9. **Tally (phase 2):** a Tally XML export converted into the same rows, through the same checks, match and approval.

**Non-goals (this phase)**
- Years before the imported financial year. Last year's figures come only as the 31 March balances; last year's income and expenditure column stays the existing manual screen.
- Rebuilding app records for the imported period: no app bills, receipts, expenses, vendor payments, GST or TDS register rows, bank reconciliation lines. The books (ledgers, trial balance, I&E, balance sheet, receipts & payments) are complete; the registers start at go-live.
- Showing the imported month-by-month history to residents. Residents see their opening dues on go-live, as today; the committee and CA see the full flat statement.
- Reading other tools' own Excel layouts with column matching (a later door into the same engine).
- Editing import rows inside the app before approval. Fixes are made in the Excel file and uploaded again; the draft keeps the mapping choices.
- Depreciation, disposals or sales of fixed assets inside the imported period (done in the asset register after go-live).
- Undoing an approved 026 summary opening to switch to an import: no live society has one (owner, 2026-11-29), so such societies are refused.

**Anti-goals**
- Anything reaching the books before the trial balance matches and a second person approves.
- An imported entry edited or deleted in place after approval.
- A society with two openings (the 026 summary and an import), or app entries dated on or before the cut-off date.
- A resident's dues in the app differing from their flat's ledger balance, on go-live or after any correction.
- Notifications, WhatsApp messages, app bill numbers or app receipt numbers for historical bills and receipts.
- An import or correction dated inside a financial year the CA has locked.

## 3. What exists today (and what the import builds on)

| Area | Today |
|---|---|
| Opening balance (026) | CA enters the 31 March balance sheet, one catch-up entry to go-live, flat-wise dues/advances and vendor payables; committee approves; posts `opening.balance`, `opening.catchup`, `opening.parties`; creates opening dues bills (`OB-nnnn`, `is_opening_balance`), `opening_advances`, opening payables (`expenses.is_opening_balance`). |
| Chart (019–022) | 7 primary groups + system sub-groups (`account_groups.system_key`); `create_ledger` codes `<digit>C<nnn>`; members, creditors, advances and fixed assets are kept by their registers (party ledgers via `ledger_entries.party_key`); bank ledgers are ledgers in `bank_accounts`; fixed assets are register rows (`add_existing_asset`, no posting) on six asset-type ledgers 1500–1550 with Accumulated Depreciation 1590. |
| Corrections | `propose_adjustment` / `decide_adjustment` (maker-checker) but blocked for 1200, 2000, 2300, 1590 and fixed-asset ledgers; `ledger_reverse`; `void_expense`; year locks (`books_locked_until`, `trg_journal_respect_lock`). |
| Files | CSV readers (`unit-csv.ts`, `bank-statement.ts`) and CSV export; Tally XML export (`tally-xml.ts`); no .xlsx reader or writer. |

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **1 (chosen)** | **Staged journal import.** The workbook is read into a draft in the database; checks and the trial balance match run there; approval posts one journal per voucher (event types `import.*`) with flats and vendors as party lines, then does the 026-style go-live step. Tally later converts into the same draft rows. | The books are exactly the old books, so the trial balance can match to the paisa. Cost: registers (GST, TDS, bank reconciliation) start at go-live, and corrections need a new reversal flow because adjustments cannot touch member and vendor ledgers. |
| 2 | **Rebuild app records** (bills, payments, expenses) from the rows and let the existing posting rules make the journals. | Residents would see every old bill. But our posting rules recompute GST, TDS and advances, old vouchers (journals, multi-head receipts) do not fit our records, the trial balance may not match, and notifications and numbering would fire for history. Much larger. |
| 3 | **Keep the summary** (026) only. | Already built; the owner rejected it: no vouchers for the CA or auditor. |

Template shape: the owner chose **three sheets** (Ledgers, Transactions, Trial Balance) over separate Bills/Receipts/Expenses sheets: one format, close to what other tools export, familiar to CAs. Cost: someone typing from a register writes each entry as debit and credit lines; the template's worked examples (a bill, a receipt, an expense with TDS) cover this.

For reading Excel: **an in-house .xlsx reader and writer** (unzip with `DecompressionStream('deflate-raw')`, zip with `CompressionStream`, a small XML tokenizer) instead of a library. SheetJS on npm is an old version with published vulnerabilities, ExcelJS is large, and the format we need (cells, shared strings, data-validation lists) is small. Builder's call on the owner's behalf ("u decide"); can be overruled.

## 5. What gets built

### 5.1 Who and where
- **Prepare:** whoever `can_manage_accounts` (the CA with Manage accounts, or the society's Accountant; a secretary who marks themselves Accountant can do it). CA portal → **Opening Balance** offers two ways: "Import from Excel (full detail)" (new) and "Enter balance sheet (summary)" (026). Choosing one hides the other once a draft has data.
- **Approve:** a committee member (`is_society_admin`) other than the person who submitted, in the society's Approvals, like the 026 review.

### 5.2 Dates
- **Cut-off date (D):** the trial balance's "as on" date, the last day of imported data; before today.
- **Financial year start:** 1 April of the financial year containing D. One import covers one financial year. For D = 31 March 2026 it covers all of 2025-26 (openings as on 31 March 2025), which suits a society joining in April–June that wants the year just ended in detail for its audit. An empty Transactions sheet makes an openings-only import.
- **Openings** are as on the 31 March before that start; **transactions** are dated from that 1 April to D; **go-live** is D + 1.
- Refused if the society has any journal dated on or before D that the import did not make, an approved 026 opening, another approved import, or a year lock on or after the financial year start.

### 5.3 The template
Generated in the browser for the society (Download template), with a hidden version cell, a "How to fill" sheet with worked examples, and dropdowns. Amounts are positive, in separate Debit/Credit columns.

**Sheet 1, Ledgers:** Ledger name · Head (dropdown) · Flat (Member rows) · Asset type, Put-to-use date, Accumulated depreciation (Fixed asset rows) · Opening debit · Opening credit (as on 31 March). Pre-filled with the society's ledgers, one Member row per flat (named as Sahvaas names the flat; the society may rename it to its old ledger name) and one Vendor row per existing vendor.

| Head | Becomes | Matched first by name |
|---|---|---|
| Income | ledger in `income` | Maintenance Charges 4000, Interest on Late Payment 4100, Other Income 4200 |
| Expense | ledger in `expenses` | 5000–5900 defaults |
| Bank | bank ledger in `bank_accounts` | Bank Accounts 1000 |
| Cash | ledger in `cash_in_hand` | Cash in Hand 1100 |
| Fund / Reserve / Share capital / I&E account | ledger in `capital_funds` | Sinking Fund 3000, Repair & Maintenance Fund 3100, General Reserve 3200 |
| Duties & taxes | ledger in `duties_taxes` | GST Payable 2100, TDS Payable 2200 |
| Other liability | ledger in `current_liabilities` | |
| Investment | ledger in `investments` | |
| Loans & advances | ledger in `loans_advances` | 1300, 1400 |
| Other asset | ledger in `current_assets` | |
| Member | the flat named in the Flat column: its lines post to 1200 with the flat as party (a credit balance on go-live becomes its advance) | flat number |
| Vendor | a vendor (created if new, name only; details added later in the app): lines post to 2000 with the vendor as party | vendor name |
| Fixed asset | one register asset on the asset-type ledger (1500–1550) named in Asset type; opening debit = cost; Accumulated depreciation column = its share of 1590 (0 when the old books keep only the written-down value) | |
| Accumulated depreciation | 1590; its opening must equal the sum of the Accumulated depreciation column | |

Several old ledgers may point at one Sahvaas ledger, flat or asset-type ledger; their balances are added. Name matching ignores case, spaces and punctuation. On the mapping screen the CA can point a row at a different existing ledger instead of creating one (e.g. "Repair Fund" → 3100); the choice is kept in the draft for re-uploads.

**Sheet 2, Transactions:** Date · Voucher type (optional: Bill, Receipt, Payment, Journal, Contra) · Voucher no · Ledger · Debit · Credit · Narration · Reference (optional: cheque no or UTR). Lines with the same date, voucher type and voucher no are one voucher; every voucher must balance exactly. Ledger names come from sheet 1 (dropdown). A debit to a Fixed asset ledger inside the period becomes a new register asset of that type, named after the ledger and the voucher, put to use on the voucher date.

**Sheet 3, Trial Balance:** "As on" date cell · Name · Debit · Credit. The old software's closing balances on D, one row per ledger name from sheet 1 (members and vendors each on their own row; no group total rows).

**Sheet 4, Member dues (cash-basis books only):** Flat · Dues · Advance, as on D, from the society's member register. Left empty unless the CA ticks "Our books do not keep members' dues" (see 5.6).

### 5.4 Upload and checks
Upload replaces the draft's rows (mapping choices stay). Every problem is listed with sheet, row and a plain message; all must be fixed before the match runs:
- Unknown template version or missing sheet/columns; dates outside the period or not dates; amounts not positive numbers; a line with both or neither Debit and Credit.
- A ledger used in Transactions or Trial Balance but not in Ledgers (or in Sahvaas); a Member row whose flat is not in Sahvaas; two ledger rows with the same name; a Fixed asset row without Asset type, or with an opening but no Put-to-use date.
- A voucher whose debits and credits differ.
- Openings: income and expense ledgers have none; all openings must balance; 1590's opening equals the Accumulated depreciation column.
- Fixed assets: credits to a Fixed asset or Accumulated depreciation ledger inside the period are refused ("record depreciation or a sale in the asset register after go-live").
- Cash-basis mode: Member rows with balances, or a Member dues sheet without the tick (and the other way round), are refused with a message saying which mode the file looks like.
- More than 50,000 transaction lines.

### 5.5 Trial balance match
Sahvaas works out each Sahvaas ledger's, flat's and vendor's balance on D (openings + every voucher) and compares it with the Trial Balance sheet, adding together old rows that map to the same one:

| Row status | Meaning |
|---|---|
| Match | equal to the paisa |
| Mismatch | differs; shown with old figure, Sahvaas figure, difference and a hint |
| Only in their trial balance | a name with a balance that the import never uses |
| Only in Sahvaas | a balance the old trial balance does not list |

Hints, in order: the difference equals one line on that row → "voucher X may be missing here or entered twice"; equals twice one line → "debit and credit may be swapped on voucher X"; a ledger's opening differs from the openings in sheet 1; otherwise "compare this ledger's statement". Clicking a row shows its lines with a running balance. Filters: all / only problems. Totals: both trial balances' debit and credit totals.

**Rounding (the owner's rule):** if the sum of all row differences (in rupees, ignoring sign) is ₹1.00 or less, the import may go ahead and approval posts one `import.round_off` journal on D that brings each differing row to the old figure, with any remainder in a **Round Off** ledger (Expenses; created if missing). Above ₹1.00 the import cannot be submitted.

### 5.6 Cash-basis books
Many register and Excel societies credit member receipts straight to income and keep arrears in a member register, so their ledgers and trial balance have no members' dues. For them:
- The CA ticks **"Our books do not keep members' dues"**. Ledgers has no Member rows with balances; Transactions are their books as they are; the trial balance match works on their ledgers as usual.
- The **Member dues** sheet gives each flat's dues (or advance) on D. The CA picks the ledger the conversion is credited to (any Income or Fund ledger; the screen suggests "Income & Expenditure Account" and says the CA decides).
- Approval posts one **`import.arrears`** journal on D: each flat with dues debited (party line) against that ledger; each flat with an advance credited against it. It is shown on the review screen as its own total, outside the trial balance match, and approved with the rest.
- The go-live step (5.7) then treats these flat balances like any other. For the imported period, a cash-basis flat's statement shows only this conversion line.

### 5.7 Submit and approval
The preparer submits a draft whose checks pass and whose trial balance matches. The committee sees: period, mode (normal or cash basis), counts (ledgers created, vendors created, register assets added, vouchers), the match result, round-off amount, conversion total (cash basis), flats' dues and advances total, vendors' payables total. Reject needs a reason and returns the draft. Approval, in one transaction:
1. Creates or links ledgers, bank ledgers, vendors and register assets.
2. Posts `import.opening` on the 31 March (ledger openings; members and vendors as party lines; asset-type ledgers at cost and 1590).
3. Posts one `import.voucher` journal per voucher on its date, narration "Imported <type> <old no>: <narration>".
4. Posts `import.round_off` and `import.arrears` if any.
5. Go-live (D + 1), as 026 does: a flat with a debit balance gets an opening dues bill (posts nothing; the party lines hold it); a flat with a credit balance gets a held advance (moved to 2300 for that flat) used on its open bills; a vendor with a credit balance gets an opening payable bill. A vendor with a debit balance stays on the vendor's statement as an advance paid (not set off automatically).
6. Fills last year's Balance Sheet column (`prior_year_balances`) from the 31 March openings, if none is saved.
7. Audit log; the preparer is notified. No resident notifications.

### 5.8 After approval
- **Imported tag:** imported journals show "Imported" and the old voucher type and number in the day book, ledger and party statements, and in the Tally export.
- **Correct a voucher** (any imported voucher, including the opening and the conversion): the preparer role opens it, changes its lines (ledger, flat, vendor, debit/credit) or removes it (a duplicate), gives a reason and submits; a committee member other than the preparer approves. Sahvaas posts `import.voucher_reversed` (the old lines reversed) and `import.voucher_corrected` (the new lines) on the original date. If that date is in a locked year, both are dated the first open day instead, with the original date in the narration (as Sahvaas already does for other late entries).
- **Dues stay in step:** when a correction changes a flat's balance on go-live, its payable items change by the same amount (more dues: another opening dues bill; less: its open opening dues reduced, or held as an advance), without posting the ledger twice.
- **Undo the import:** the committee, with a reason, while no opening dues bill has a payment against it, no held advance has been used, no opening payable is paid, and no year is locked. Every import journal is reversed on its own date, opening dues bills and payables are cancelled, held advances and imported register assets removed, the batch marked undone. Created ledgers and vendors stay. A new import can then start.

### 5.9 Tally (phase 2, its own plan)
Reads Tally's XML exports: Masters (ledgers with parent groups and opening balances), Day Book (vouchers) and the trial balance, and turns them into the three sheets' rows. Each ledger's parent chain is walked to Tally's primary group and mapped to a head (Indirect/Direct Incomes → Income; Indirect/Direct Expenses → Expense; Bank Accounts → Bank; Cash-in-Hand → Cash; Duties & Taxes → Duties & taxes; Reserves & Surplus, Capital Account → Fund; Fixed Assets → Fixed asset; Investments → Investment; Loans & Advances (Asset) → Loans & advances; Current Liabilities → Other liability; Sundry Debtors → Member, with the flat found from the number in the name, otherwise the CA picks; Sundry Creditors → Vendor). The rows then go through 5.4–5.8 unchanged. Needs a real (masked) Tally export before building.

## 6. Invariants (each gets a test)
1. After approval, Sahvaas's balances on D equal the uploaded trial balance row by row (old rows that map together added), before the cash-basis conversion.
2. For every flat, its dues in the app (open bills − unused advances) equal its ledger balance (its 1200 and 2300 party lines), on go-live and after every correction.
3. Every imported journal balances; imported entries are never updated or deleted; a correction is a reversal plus a new entry by two people.
4. A society has at most one opening: 026 or an import.
5. No journal dated on or before D except the import's.
6. Imported rows create no notifications, app bill or receipt numbers, or payments to verify.
7. No import, correction or undo journal dated inside a locked year.
8. Approval runs once (a second call does nothing or errors).
9. The asset register agrees with the ledgers: for each asset type, register cost = its ledger balance, and register accumulated depreciation = 1590, on go-live.

## 7. Constraints
- Migration `046_books_import.sql`; Gate Lite moves to 047. The owner applies it in the Supabase SQL Editor.
- Money is `NUMERIC(12,2)`, debit positive, credit negative, as everywhere.
- New journal event types (`import.opening`, `import.voucher`, `import.round_off`, `import.arrears`, `import.voucher_reversed`, `import.voucher_corrected`, and the undo reversals) join the list that `trg_journal_respect_lock` refuses in a locked year; `save_opening_balance` and the import each refuse when the other has posted. They must not use `opening.balance` (025's `party_entries` treats that event specially).
- Draft tables are written only through RPCs; readable by `can_view_financials` or `can_manage_accounts`.
- The .xlsx code has no new npm dependency and runs in the browser and in Node's test runner (no `DOMParser`).
- App text in English only.
- DB tests one file at a time with `TZ=UTC`.

## 8. Decided by the owner (2026-11-29)
- Own template first, Tally second.
- Three sheets: Ledgers, Transactions, Trial Balance (plus Member dues only for cash-basis books).
- Trial balance must match before approval; total rounding of ₹1.00 or less goes to Round Off, more blocks.
- Imported entries are corrected by reversal and a new entry, with a second person.
- Cash-basis societies are served (5.6).
- No switch from an approved 026 summary (no live society has one).

## 9. Calls made for the owner ("u decide"; can be overruled)
1. Vouchers post as journals; no app bills/receipts/expenses are rebuilt for the imported period.
2. Draft fixes happen in Excel and re-upload; no in-app row editing before approval.
3. In-house .xlsx reader/writer instead of a library.
4. Fixed assets are Ledgers rows with an asset type, put-to-use date and accumulated depreciation; purchases inside the period become register assets; depreciation and sales inside the period are refused.
5. A vendor's debit balance stays on their statement, not set off.
6. A correction for a locked year is dated the first open day, with the original date in its narration.
7. Residents see only their opening dues, not imported history.
8. One import covers one financial year; a cut-off of 31 March imports that whole year.
9. Vendors are created with their name only; PAN, GSTIN and phone are added later in the app.

## 10. Left to the builder
Draft table shapes and chunking of uploads; the exact hint algorithm beyond 5.5; screen layout within the existing design system (Card, PageHeader, StatusBadge, Field, toasts and dialogs); how 5.8's dues adjustment is recorded, as long as invariant 2 holds; the placeholder for a vendor's required phone; the template's sample rows and help text.

## 11. Size and order
About 2½ weeks for the template path (engine, template, checks, match, cash-basis conversion, approval, corrections, undo); the Tally door about 4–5 days after a sample export arrives. Then Gate Lite (047) in January 2027.

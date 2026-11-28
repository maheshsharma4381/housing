# Books Import (046) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A society that joins mid-year brings its year so far (ledgers with 31 March balances, every voucher to a cut-off date, and the old trial balance) from a three-sheet Excel template. Sahvaas matches its trial balance row by row, a second person approves, and imported vouchers are corrected later only by reversal plus a new entry.

**Architecture:** The browser reads the .xlsx with an in-house reader (`src/lib/xlsx.ts`) and a pure parser (`src/lib/books-import.ts`), then uploads rows to a draft in the database (`book_imports` and child tables, migration 046). All name resolution, checks and the trial balance match run in SQL, so the database is the authority. Approval posts one journal per voucher (`import.*` event types, flats and vendors as `party_key` lines) and does a 026-style go-live: opening dues bills, held advances and opening payables. Corrections reverse the voucher's current journal (keeping party keys) and post the corrected lines, then keep each flat's dues in step through one helper.

**Tech Stack:** Next.js 15, React 19, Tailwind v4, Supabase Postgres (plpgsql, RLS), PGlite DB tests and `node --test` unit tests (Node 24 strips TypeScript), Bun scripts.

**Spec:** `docs/superpowers/specs/2026-11-29-books-import-design.md` (approved 2026-11-29)

## Choices the spec left open, made here
- **Template layout.** Sheets `Ledgers`, `Transactions` and `Trial Balance` (data from row 2, Trial Balance from row 4); `How to fill` (worked examples: a bill, a receipt, an expense with TDS, a vendor bill on credit, a cash-basis conversion entry); hidden `_sahvaas` (A1 `template`, B1 `books-import-v1`, and the dropdown lists). Headers exactly as in Task 2.
- **Head labels in the dropdown:** `Income`, `Expense`, `Bank`, `Cash`, `Fund / Reserve`, `Duties & taxes`, `Other liability`, `Investment`, `Loans & advances`, `Other asset`, `Member`, `Vendor`, `Fixed asset`, `Accumulated depreciation`. `Fund / Reserve` also covers share capital and the I&E account; the How to fill sheet says so.
- **Asset type** is any of the society's asset ledgers (`asset_ledgers()`), matched by name.
- **Every name used in Transactions must be in the Ledgers sheet.** The spec also allows "or in Sahvaas", but the template pre-fills every Sahvaas ledger, so one rule is simpler.
- **Flats are matched** by the label Sahvaas gives them (`party_name` without "Flat "), by unit number when it is unique, or by wing + number, all after normalising (lower case, letters and digits only).
- **The "opening differs" hint is dropped.** The Trial Balance sheet has no opening column, so it cannot be computed.
- **Rounding:** fixed-asset and Accumulated Depreciation rows must match exactly (a round-off cannot change the asset register).
- **The imported tag is the narration**: `Imported <type> <no>: <narration>`. It appears unchanged in the day book, ledger and party statements and the Tally export, so no screen changes are needed.
- **Vendors after a correction:** a correction may change a vendor's go-live balance only while that vendor's imported opening payable is unpaid. The payable is then replaced at the new balance (or voided if the vendor no longer has a credit balance).
- **Vendors are created** with `phone = ''`.
- **Undo** reverses every import journal (reversals included) with `import.undone`, each on its own date. It also needs every opening dues bill unchanged since go-live (no payment, allocation or late fee), every held advance unused, every opening payable unpaid, no locked year, no depreciation run on or after the financial-year start, and no correction waiting.

## Global Constraints
- Migration `src/db/migrations/046_books_import.sql`, built up across Tasks 3–7. Never edit 001–045. Run `bun run db:bundle` after every SQL change. Never run `bun run db:migrate --apply`; the owner applies SQL in the Supabase SQL Editor.
- A redefined function is copied verbatim from its latest body, changed only where this plan says, with a comment naming the source (`-- from 026_opening_balance.sql`). Latest bodies:
  - from 026: `trg_journal_respect_lock`, `opening_balance_problem`, `post_journal`, `ledger_apply_advance`
  - from 020: `create_ledger` (copied into a helper, not redefined)
- RPCs are `SECURITY DEFINER SET search_path = public`. Callable ones: `REVOKE ALL … FROM PUBLIC, anon; GRANT EXECUTE … TO authenticated`. Internal helpers: `REVOKE ALL … FROM PUBLIC, anon, authenticated`.
- Money is `NUMERIC(14,2)`, debit positive, credit negative. Messages use `money_text(n)` (026). Dates in messages use `to_char(d, 'DD-Mon-YYYY')`.
- Who acts:
  - prepare (upload, map, submit, withdraw, propose a correction): `can_manage_accounts(society)`
  - decide (approve or reject the import or a correction) and undo: `is_platform_admin() OR is_society_admin(society)`
  - the decider is never the submitter (`You submitted this; another committee member must approve it`)
  - read: `can_view_financials(society) OR can_manage_accounts(society)`
- Journal event types:
  - new: `import.opening`, `import.voucher`, `import.round_off`, `import.advance_moved`, `import.voucher_reversed`, `import.voucher_corrected`, `import.undone`
  - each is added to `trg_journal_respect_lock`'s refused list
  - never use `opening.balance`: 025/026 `party_entries` treats it specially
- Every state change writes `audit_logs` with `entity_type 'books_import'` and `entity_id` = import id. Actions: `books_import.saved`, `.submitted`, `.withdrawn`, `.rejected`, `.approved`, `.correction_proposed`, `.correction_approved`, `.correction_rejected`, `.undone`.
- No notifications to residents. The preparer is notified (`notify_users`, kind `books_import`) on approve, reject and undo.
- The .xlsx code uses no npm dependency and no `DOMParser`; it runs in the browser and in `node --test`.
- App text in English only. UI uses `src/components/ui/*` (Card, PageHeader, Button, StatusBadge, Field, `toast`, `confirmDialog`, `promptDialog`) and design tokens only.
- DB tests one file at a time: `TZ=UTC node --test tests/db/<file>.test.mjs`.
- Branch `books-import`, cut from `docs/books-import` (it carries the spec and this plan). Commit with `git -c user.name=ved300406 -c user.email=ved300406@gmail.com commit`; messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.

## Review Focus
1. **Excel-typed dates and amounts in every common form:**
   - dates: Excel serial numbers, `01-05-2026`, `1/5/2026`, `2026-05-01`, `01-May-2026`
   - amounts: `1,50,000.50`, `₹ 2,000` and a numeric cell
   - all must parse to the same values. A US-style `05/13/2026` is refused, not read as the 13th month (Task 2).
2. **A voucher number reused by different voucher types on the same day** (Tally numbers per type): `Receipt 1` and `Payment 1` on 01-05-2026 are two vouchers, not one unbalanced one (Task 3).
3. **A society already live on Sahvaas since go-live with its own bills dated after D:** approval applies a flat's imported advance to those open bills, and the flat's app dues still equal its ledger (Task 5).
4. **A correction that moves a receipt from flat 101 to flat 102 after go-live:** both flats' dues in the app change and still equal their ledgers (Task 6).
5. **Re-uploading a fixed file:** the draft's mapping choices survive, old lines are gone, and nothing is duplicated (Task 3).

---

### Task 1: .xlsx reader and writer

**Files:**
- Create: `src/lib/xlsx.ts`
- Test: `tests/unit/xlsx.test.ts`

**Interfaces:**
- Produces:
  - `type Cell = string | number | boolean | null`
  - `interface Sheet { name: string; hidden: boolean; rows: Cell[][] }` (rows[r][c], 0-based; missing cells are `null`; trailing empty rows trimmed)
  - `interface WriteSheet { name: string; rows: Cell[][]; hidden?: boolean; widths?: number[]; lists?: { range: string; source: string }[] }`
  - `readXlsx(data: Uint8Array): Promise<Sheet[]>` (workbook order)
  - `writeXlsx(sheets: WriteSheet[], opts?: { compress?: boolean }): Promise<Uint8Array>`
  - `zip(files: { name: string; data: Uint8Array }[], compress: boolean): Promise<Uint8Array>`
  - `unzip(data: Uint8Array): Promise<Map<string, Uint8Array>>`

- [ ] **Step 1: Write the failing tests** in `tests/unit/xlsx.test.ts`:
  - `round trip keeps text, numbers, booleans, blanks and sheet order`: write two sheets (one hidden) with `['Name', 12.5, true, null, 'A & B <c>']`, read back, `assert.deepEqual` rows, names and `hidden`.
  - `reads a deflated workbook`: the same with `{ compress: true }`.
  - `reads shared strings with rich-text runs`: build `xl/sharedStrings.xml` with `<si><r><t>Mainte</t></r><r><t>nance</t></r></si>` plus a sheet cell `t="s"` via `zip()`, expect `'Maintenance'`.
  - `reads formula results and skips errors`: a `t="str"` cell with `<f>` and `<v>x</v>` gives `'x'`; a `t="e"` cell gives `null`.
  - `places cells by reference when rows and columns are skipped`: cells `C3` and `A5` land at `rows[2][2]` and `rows[4][0]`.
  - `writes data-validation lists`: the sheet XML of a written sheet with `lists: [{ range: 'B2:B2000', source: '=_sahvaas!$A$3:$A$16' }]` contains `<dataValidation type="list"` and `sqref="B2:B2000"`.
  - `refuses a file that is not a zip`: `readXlsx(new Uint8Array([1,2,3]))` rejects with `/not an Excel file/`.

- [ ] **Step 2: Run the tests to make sure they fail.** Run: `node --test tests/unit/xlsx.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/lib/xlsx.ts`.**
  - ZIP: local headers, central directory and end record; CRC-32 from a table; method 0, or method 8 through `CompressionStream`/`DecompressionStream('deflate-raw')`.
  - Writing: inline strings (`t="inlineStr"`), a minimal `styles.xml`, `workbook.xml` with `state="hidden"`, `[Content_Types].xml` and the rels files.
  - Reading: `workbook.xml` plus its rels (sheet order and targets), shared strings, and a small XML tokenizer with entity decoding (`&amp; &lt; &gt; &quot; &apos; &#n; &#xn;`).
  - Error for anything unreadable: `This is not an Excel file (.xlsx)`.

- [ ] **Step 4: Run the tests to make sure they pass.** Run: `node --test tests/unit/xlsx.test.ts`. Expected: PASS (7 tests).

- [ ] **Step 5: Commit** `feat(import): in-house .xlsx reader and writer`.

### Task 2: Template builder and workbook parser

**Files:**
- Create: `src/lib/books-import.ts`
- Test: `tests/unit/books-import.test.ts`

**Interfaces:**
- Consumes: `Cell`, `Sheet`, `WriteSheet` (Task 1).
- Produces:
  - `TEMPLATE_VERSION = 'books-import-v1'`, `LINE_LIMIT = 50000`, `CHUNK_SIZE = 5000`
  - `type HeadKey = 'income' | 'expense' | 'bank' | 'cash' | 'fund' | 'duties_taxes' | 'other_liability' | 'investment' | 'loans_advances' | 'other_asset' | 'member' | 'vendor' | 'fixed_asset' | 'acc_dep'`
  - `HEADS: { key: HeadKey; label: string }[]` (labels as in "Choices")
  - `VOUCHER_TYPES = ['Bill', 'Receipt', 'Payment', 'Journal', 'Contra']`
  - `interface LedgerRow { row: number; name: string; head: HeadKey; flat: string | null; asset_type: string | null; put_to_use: string | null; acc_dep: number; opening: number }` (opening = debit − credit)
  - `interface LineRow { row: number; date: string; voucher_type: string | null; voucher_no: string; ledger: string; amount: number; narration: string | null; reference: string | null }` (amount = debit − credit)
  - `interface TbRow { row: number; name: string; amount: number }`
  - `interface ImportProblem { sheet: 'File' | 'Ledgers' | 'Transactions' | 'Trial Balance'; row: number | null; message: string }`
  - `interface ParsedImport { asOf: string | null; ledgers: LedgerRow[]; lines: LineRow[]; tb: TbRow[]; problems: ImportProblem[] }`
  - `interface TemplateData { society_name: string; ledgers: { name: string; head: HeadKey }[]; flats: string[]; vendors: string[]; asset_types: string[] }` (what `books_import_template_data` returns, Task 3)
  - `parseDate(v: Cell): string | null`, `parseAmount(v: Cell): number | null`
  - `parseImportWorkbook(sheets: Sheet[]): ParsedImport`
  - `buildImportTemplate(data: TemplateData): WriteSheet[]`
  - `chunks<T>(rows: T[], size: number): T[][]`
- Row numbers are Excel's (1-based, header = row 1).
- Headers (exact):
  - Ledgers: `Ledger name`, `Head`, `Flat`, `Asset type`, `Put-to-use date`, `Accumulated depreciation`, `Opening debit`, `Opening credit`
  - Transactions: `Date`, `Voucher type`, `Voucher no`, `Ledger`, `Debit`, `Credit`, `Narration`, `Reference`
  - Trial Balance: A1 `As on`, B1 the date; row 3 `Name`, `Debit`, `Credit`
- Header matching ignores case and spaces.

- [ ] **Step 1: Write the failing tests:**
  - `dates in every common form read the same`: `parseDate` of `46143` (Excel serial for 2026-05-01), `'01-05-2026'`, `'1/5/2026'`, `'2026-05-01'`, `'01-May-2026'` each gives `'2026-05-01'`. `'05/13/2026'`, `'31-02-2026'` and `'abc'` give `null`.
  - `amounts with commas and rupee signs`: `parseAmount('1,50,000.50') === 150000.5`, `parseAmount('₹ 2,000') === 2000`, `parseAmount(2000) === 2000`, `parseAmount(null) === null`. `parseAmount('-5')` and `parseAmount('x')` give `null`.
  - `a filled template parses into ledgers, lines and trial balance`: build sheets in memory (Ledgers: `HDFC Bank`/`Bank`/Dr 80000; `Sharma 101`/`Member`/flat `101`/Dr 4000; `Lift`/`Fixed asset`/`Plant & machinery (pump, generator, lift)`/`01-04-2020`/acc dep `100000`/Dr 300000. Transactions: bill `B-1` two lines. Trial Balance with `As on` `30-09-2026`). Expect `asOf === '2026-09-30'`, `ledgers[0].opening === 80000`, `ledgers[2].acc_dep === 100000`, `lines[1].amount === -2000`, `problems.length === 0`.
  - `shape problems name the sheet and Excel row`:
    - a Transactions row with both Debit and Credit → `{ sheet: 'Transactions', row: 3, message: 'Enter either a debit or a credit, not both' }`
    - an unknown head → `'Choose a head from the list'`
    - a bad date → `'Date is not a date (use DD-MM-YYYY)'`
    - a missing `As on` → `{ sheet: 'Trial Balance', row: 1, message: 'Enter the "As on" date in cell B1' }`
    - a missing `Voucher no` → `'Enter the voucher no'`
  - `a workbook without the version sheet is refused`: problems `[{ sheet: 'File', row: null, message: 'This is not the Sahvaas import template: download it again from Sahvaas' }]`.
  - `blank rows are skipped and more than 50,000 lines are refused` (`'More than 50,000 transaction lines: ask Sahvaas support'`).
  - `the template pre-fills ledgers, flats and vendors with dropdowns`: for `data` with 2 ledgers, flats `['101','102']`, vendor `['Shiv Lifts']`:
    - Ledgers rows 2–6 are the two ledgers, `Member` rows `101`/`102` (flat filled) and a `Vendor` row
    - lists cover `B2:B2000` (heads) and `D2:D2000` (asset types), and Transactions `D2:D50001` points at `Ledgers!$A$2:$A$2000`
    - `_sahvaas` is hidden with B1 `books-import-v1`
    - `parseImportWorkbook` of the built template gives no problems except the missing `As on`.
  - `chunks splits rows`: `chunks([1,2,3,4,5], 2)` → `[[1,2],[3,4],[5]]`.

- [ ] **Step 2: Run the tests to make sure they fail.** Run: `node --test tests/unit/books-import.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `src/lib/books-import.ts`.**
  - Excel serial: day 25569 = 1970-01-01, UTC.
  - Text dates are day first only. Invalid calendar dates give `null`.
  - The How to fill sheet holds plain-English rows with the five worked examples. Keep the copy short and in English.

- [ ] **Step 4: Run the tests to make sure they pass.** Expected: PASS (8 tests).

- [ ] **Step 5: Commit** `feat(import): template builder and workbook parser`.

### Task 3: Draft tables, upload, resolution and checks (046 part 1)

**Files:**
- Create: `src/db/migrations/046_books_import.sql`
- Create: `tests/db/books-import-helpers.mjs`
- Test: `tests/db/books-import.test.mjs`

**Interfaces:**
- Tables:
  - `book_imports` (`id`, `society_id`, `status` in `draft|submitted|approved|undone`, `as_of DATE`, `fy_start DATE`, `file_name`, `ledger_map JSONB DEFAULT '{}'` (norm → code), `prepared_by`, `submitted_by`, `submitted_at`, `decided_by`, `decided_at`, `decision_note`, `undone_by`, `undone_at`, `undo_reason`, `created_at`, `updated_at`)
    - unique index on `society_id` WHERE `status <> 'undone'`
  - child tables (all `ON DELETE CASCADE`, PK `(import_id, row_no)`):
    - `book_import_ledgers` (`row_no`, `name`, `norm`, `head`, `flat_label`, `asset_type`, `put_to_use`, `acc_dep`, `opening`)
    - `book_import_lines` (`row_no`, `entry_date`, `voucher_type`, `voucher_no`, `ledger_name`, `norm`, `amount`, `narration`, `reference`)
    - `book_import_tb` (`row_no`, `name`, `norm`, `amount`)
  - RLS select with the read rule; no client writes.
- Helpers (internal):
  - `import_norm(p TEXT) RETURNS TEXT` IMMUTABLE: `lower(regexp_replace(coalesce(p,''), '[^a-zA-Z0-9]', '', 'g'))`
  - `import_flat_label(p_unit_id UUID) RETURNS TEXT`: `party_name` without the leading `Flat `
  - `import_flat_unit(p_society_id UUID, p_label TEXT) RETURNS UUID`: NULL when none or several match
  - `import_head_group(p_head TEXT) RETURNS TEXT`: the `system_key` for the ledger heads:
    - income→`income`, expense→`expenses`, bank→`bank_accounts`, cash→`cash_in_hand`, fund→`capital_funds`
    - duties_taxes→`duties_taxes`, other_liability→`current_liabilities`, investment→`investments`, loans_advances→`loans_advances`, other_asset→`current_assets`
    - NULL for member, vendor, fixed_asset, acc_dep
  - `book_import_targets(p_import_id UUID) RETURNS TABLE (row_no INT, name TEXT, head TEXT, target TEXT, code TEXT, unit_id UUID, vendor_id UUID, action TEXT, problem TEXT)`
    - `target` is `L:<code>`, `N:<norm>` (ledger to create), `F:<unit_id>`, `V:<vendor_id>`, `W:<norm>` (vendor to create), `A:<asset code>`, or `L:1590`
    - `action` is `match`, `create` or `problem`
    - overrides in `ledger_map` win
    - a matched or overridden ledger must sit under the head's group key
  - `book_import_problems(p_import_id UUID) RETURNS JSONB`: array of `{sheet,row,message}`, sheet then row order, at most 200
- Callable RPCs:
  - `books_import_template_data(p_society_id UUID) RETURNS JSONB` (the `TemplateData` shape: active non-party ledgers with their head from the group key; 1590 as `acc_dep`; asset ledgers excluded from `ledgers` and listed in `asset_types`)
  - `save_books_import(p_society_id UUID, p_as_of DATE, p_file_name TEXT, p_ledgers JSONB, p_tb JSONB) RETURNS UUID`
  - `add_books_import_lines(p_import_id UUID, p_lines JSONB) RETURNS INT` (total lines in the draft)
  - `map_books_import_ledger(p_import_id UUID, p_norm TEXT, p_code TEXT) RETURNS JSONB` (NULL code clears; returns `books_import`)
  - `books_import(p_society_id UUID) RETURNS JSONB`: `{ status ('none' when there is no import that is not undone), id, as_of, fy_start, file_name, counts: {ledgers, new_ledgers, new_vendors, assets, vouchers, lines}, problem_count, problems, ledgers: [{row, name, head, action, code, sahvaas_name}], match (Task 4; null while problems exist), prepared_by_name, submitted_by_name, submitted_at, decision_note, totals (Task 5), can_undo, undo_blocker (Task 7), corrections (Task 6) }`. Later tasks fill the keys marked with their task.
- Messages (exact):
  - `Only the society's CA or accountant can prepare the import`
  - `The import is waiting for the committee: withdraw it to make changes`
  - `The import is already approved: correct a voucher instead`
  - `The cut-off date must be before today`
  - `Send at most 5,000 lines at a time`
  - `An import holds at most 50,000 lines`
- Problems (exact):
  - File:
    - `Opening balances are already in the books for this society`
    - `Sahvaas already has entries dated on or before %s: choose an earlier cut-off date`
    - `The books up to %s are locked`
    - `The opening balances do not balance: debits and credits differ by %s`
    - `Accumulated depreciation openings (%s) do not equal the Accumulated depreciation column (%s)`
  - Ledgers:
    - `Two ledgers are named "%s"`
    - `Flat "%s" is not in Sahvaas`
    - `Two vendors in Sahvaas are named "%s"`
    - `"%s" is already a %s ledger in Sahvaas: choose that head, or map it to another ledger`
    - `Choose an asset type from the list`
    - `Enter the put-to-use date (on or before %s)`
    - `A fixed asset's opening is its cost, a debit at least its accumulated depreciation`
    - `Income and expense ledgers have no opening balance`
  - Transactions:
    - `Ledger "%s" is not in the Ledgers sheet`
    - `Date must be between %s and %s`
    - `Voucher %s does not balance: debits and credits differ by %s` (first row of the voucher; label `<type> <no> of <date>`)
    - `Record depreciation or a sale in the asset register after go-live`
- A voucher is the lines with the same `entry_date`, `lower(coalesce(voucher_type,''))` and `voucher_no`.

- [ ] **Step 1: Write `tests/db/books-import-helpers.mjs`:**
  - `makeImportSociety(db, tag)`:
    - flats 101, 102 and 103 (owners on 101 and 102)
    - secretary, treasurer, CA (via `inviteProfessional` with `manage_accounts`)
    - vendor `Shiv Lifts`
    - returns ids
  - `SAMPLE`: the fixture below, as `{ asOf, ledgers, lines, tb }` in the parser's row shapes.
  - `uploadImport(db, ca, societyId, data)`: calls `save_books_import` then `add_books_import_lines` in chunks.
  - `submitImport(...)`, `approveImport(...)`.
  - `shiftYear(data, -1)`: the same fixture one financial year earlier (as on 31-03-2026), for tests that need a year the CA can lock.

  | Ledgers row | Head | Opening |
  |---|---|---|
  | HDFC Bank | Bank | Dr 80,000 |
  | Cash in Hand | Cash | Dr 2,000 |
  | Sinking Fund | Fund / Reserve | Cr 60,000 |
  | Income & Expenditure Account | Fund / Reserve | Cr 2,17,000 |
  | Maintenance Charges | Income | |
  | Security Charges | Expense | |
  | Lift AMC | Expense | |
  | TDS Payable | Duties & taxes | |
  | Sharma 101 | Member, flat 101 | Dr 4,000 |
  | Patil 102 | Member, flat 102 | Cr 1,000 |
  | Shiv Lifts | Vendor | Cr 8,000 |
  | Om Electricals | Vendor | |
  | Lift | Fixed asset, `Plant & machinery (pump, generator, lift)`, 01-04-2020, acc dep 1,00,000 | Dr 3,00,000 |
  | Accumulated Depreciation | Accumulated depreciation | Cr 1,00,000 |

  Transactions, as on 30-09-2026:
  - Bill B-1, 01-05-2026: Sharma 101 Dr 2,000 / Maintenance Charges Cr 1,800 / Sinking Fund Cr 200
  - Bill B-2, 01-05-2026: Patil 102 Dr 2,000 / Maintenance Charges Cr 1,800 / Sinking Fund Cr 200
  - Receipt R-1, 08-05-2026: HDFC Bank Dr 2,000 / Sharma 101 Cr 2,000
  - Journal J-1, 10-06-2026: Lift AMC Dr 10,000 / Om Electricals Cr 10,000
  - Payment P-2, 20-06-2026: Om Electricals Dr 10,000 / HDFC Bank Cr 9,000 / TDS Payable Cr 1,000
  - Payment P-3, 01-07-2026: Security Charges Dr 5,000 / HDFC Bank Cr 5,000
  - Journal J-2, 15-08-2026: Lift Dr 50,000 / HDFC Bank Cr 50,000

  Trial Balance: HDFC Bank Dr 18,000; Cash in Hand Dr 2,000; Sinking Fund Cr 60,400; Income & Expenditure Account Cr 2,17,000; Maintenance Charges Cr 3,600; Security Charges Dr 5,000; Lift AMC Dr 10,000; TDS Payable Cr 1,000; Sharma 101 Dr 4,000; Patil 102 Dr 1,000; Shiv Lifts Cr 8,000; Lift Dr 3,50,000; Accumulated Depreciation Cr 1,00,000.

- [ ] **Step 2: Write the failing tests** in `tests/db/books-import.test.mjs`:
  - `template data lists the society's ledgers, flats, vendors and asset types`:
    - `ledgers` includes `{ name: 'Sinking Fund', head: 'fund' }` and `{ name: 'Accumulated Depreciation', head: 'acc_dep' }`
    - it excludes `Members Receivable`
    - `flats` is `['101','102','103']`; `vendors` is `['Shiv Lifts']`
    - `asset_types` has 6 names
  - `only the CA or accountant uploads`: the treasurer's `save_books_import` rejects with the message.
  - `the sample uploads with no problems and resolves names`:
    - `problem_count === 0`
    - `Sinking Fund` → `match`/`3000`; `Lift AMC` → `create`; `HDFC Bank` → `create` (bank)
    - `Shiv Lifts` → `match`; `Om Electricals` → `create`
    - `counts.vouchers === 7`
  - `the same voucher number in two types on one day is two vouchers`: add `Receipt 1` (Dr HDFC 100 / Cr Sharma 101 100) and `Payment 1` (Dr Security 100 / Cr HDFC 100) on 01-05-2026 → no problems, `counts.vouchers === 9`.
  - `problems name the sheet and row`, each assertion on one changed copy of SAMPLE:
    - unbalanced J-2 → `Voucher Journal J-2 of 15-Aug-2026 does not balance: debits and credits differ by ₹1,000.00`
    - a line dated 01-03-2026 → `Date must be between 01-Apr-2026 and 30-Sep-2026`
    - unknown ledger `Repairs` → `Ledger "Repairs" is not in the Ledgers sheet`
    - flat `909` → `Flat "909" is not in Sahvaas`
    - `Sinking Fund` given head Income → `"Sinking Fund" is already a Capital & Funds ledger in Sahvaas: choose that head, or map it to another ledger`
    - a credit to `Lift` in the period → `Record depreciation or a sale in the asset register after go-live`
    - openings off by 500 → the File problem with `₹500.00`
  - `mapping a ledger to an existing one survives a re-upload`: `map_books_import_ledger(id, 'liftamc', '5000')` → `Lift AMC` shows `match`/`5000`; uploading SAMPLE again keeps it, and `counts.lines` equals the sample's line count, not double.
  - `the society state is checked`:
    - any journal of another event type dated 2026-09-15 (`post_journal` as admin) → `Sahvaas already has entries dated on or before 30-Sep-2026: choose an earlier cut-off date`
    - an approved 026 opening (`approveOpening`) → `Opening balances are already in the books for this society`
  - `uploads are limited`: 5,001 lines in one call → `Send at most 5,000 lines at a time`.

- [ ] **Step 3: Run the tests to make sure they fail.** Run: `TZ=UTC node --test tests/db/books-import.test.mjs`. Expected: FAIL (function does not exist).

- [ ] **Step 4: Implement part 1 of `046_books_import.sql`.**
  - `save_books_import` creates the draft or resets it to `draft`: it replaces the ledgers and trial balance, deletes the lines and keeps `ledger_map`.
  - `fy_start = fy_start_of(p_as_of)`.
  - The "entries on or before D" check counts journals of other event types dated ≤ `as_of`.
  - Then run `bun run db:bundle`.

- [ ] **Step 5: Run the tests to make sure they pass.** Expected: PASS. Then run `TZ=UTC node --test tests/db/opening-balance.test.mjs`. Expected: PASS (unchanged).

- [ ] **Step 6: Commit** `feat(import): draft tables, upload, name resolution and checks (046)`.

### Task 4: Trial balance match, submit and withdraw (046 part 2)

**Files:**
- Modify: `src/db/migrations/046_books_import.sql`
- Test: `tests/db/books-import.test.mjs`

**Interfaces:**
- Consumes: `book_import_targets`, `book_import_problems` (Task 3).
- Produces:
  - `book_import_match(p_import_id UUID) RETURNS JSONB`: `{ rows: [{ key, name, old_names, theirs, ours, difference, status, hint }], their_debit, their_credit, our_debit, our_credit, total_difference, can_submit, blocker }`
    - `status` is `match`, `mismatch`, `only_theirs` or `only_ours`
    - rows that are not a match come first
    - `books_import().match` returns this once `problem_count = 0`
  - `submit_books_import(p_society_id UUID) RETURNS JSONB`
  - `withdraw_books_import(p_society_id UUID) RETURNS JSONB`
- Ours per target: openings + lines on or before D.
- Theirs: Trial Balance rows mapped through their name to a Ledgers row's target. Names not in Ledgers become `X:<norm>` (`only_theirs`).
- Hints (exact):
  - `Voucher %s (%s) may be missing here or entered twice`: when |difference| equals |a line on that target|, the earliest such line
  - `Debit and credit may be swapped on voucher %s`: when it equals twice a line
  - `Compare this ledger's statement with the old software`: otherwise
  - only_theirs: `"%s" is not in the Ledgers sheet`
  - only_ours: `The old trial balance does not list this`
- `total_difference` = Σ |difference|.
- `can_submit` = no problems, and total_difference ≤ 1.00, and no `A:` or `L:1590` row differs.
- Blockers (exact):
  - `Fix the problems first`
  - `The trial balance does not match: differences add up to %s`
  - `Fixed assets must match the old trial balance exactly`
- Other messages:
  - `Only a draft can be submitted`
  - `Only a submitted import can be withdrawn`

- [ ] **Step 1: Write the failing tests:**
  - `the sample matches row by row`: `match.rows.every(r => r.status === 'match')`, `their_debit === 390000`, `our_debit === 390000`, `can_submit === true`.
  - `a missing voucher is pointed at`: TB HDFC Dr 23,000 → the HDFC row is `mismatch`, `difference === 5000`, `hint === 'Voucher Payment P-3 of 01-Jul-2026 (₹5,000.00) may be missing here or entered twice'`, `can_submit === false`, `blocker === 'The trial balance does not match: differences add up to ₹5,000.00'`.
  - `a swapped line is pointed at`: TB Lift AMC Cr 10,000 → hint `Debit and credit may be swapped on voucher Journal J-1 of 10-Jun-2026`.
  - `names only in one trial balance`: TB has `Petty Cash` Dr 50 → `only_theirs` with `"Petty Cash" is not in the Ledgers sheet`. Without the Cash in Hand row → `only_ours`.
  - `paise differences up to a rupee may go ahead`: TB Maintenance Charges Cr 3,600.40 → `total_difference === 0.4`, `can_submit === true`. With Cr 3,602 → blocked with `₹2.00`.
  - `fixed assets must match exactly`: TB Lift Dr 3,50,000.50 → blocker `Fixed assets must match the old trial balance exactly`.
  - `two old ledgers on one flat are added`: a second Member row `Sharma 101 (parking)` on flat 101 with opening Dr 500 (and I&E Cr 2,17,500 in Ledgers and TB), TB rows for both → one `F:` row with `old_names` of length 2 and status `match`.
  - `submit needs a match; withdraw returns the draft`: a mismatched draft's submit rejects with the blocker. The sample submits (`status 'submitted'`, upload then rejects with the waiting message), and withdraw makes it `draft` again.

- [ ] **Step 2: Run to make sure they fail.** Expected: FAIL.

- [ ] **Step 3: Implement part 2.** Then run `bun run db:bundle`.

- [ ] **Step 4: Run to make sure they pass.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(import): trial balance match with hints; submit and withdraw (046)`.

### Task 5: Approval: posting and go-live (046 part 3)

**Files:**
- Modify: `src/db/migrations/046_books_import.sql`
- Test: `tests/db/books-import-approval.test.mjs`

**Interfaces:**
- Consumes: Tasks 3–4.
- Produces:
  - `book_import_vouchers` (`id UUID PK`, `import_id`, `voucher_key`, `entry_date`, `voucher_type`, `voucher_no`, `journal_entry_id`, `status` in `posted|corrected|removed`, `UNIQUE (import_id, voucher_key)`)
    - the opening is a voucher too: key `opening`, type `Opening`, dated `fy_start - 1`
  - columns `book_import_id UUID REFERENCES book_imports(id)` on `billing_cycles`, `opening_advances`, `expenses` and `fixed_assets`
  - `import_add_ledger(p_society_id UUID, p_group_key TEXT, p_name TEXT) RETURNS TEXT`: `create_ledger` (020) code allocation without the permission check, audit `chart.ledger_created` with `source: 'import'`; internal
  - `import_sync_flat(p_import_id UUID, p_unit_id UUID, p_delta NUMERIC) RETURNS VOID`, internal:
    - delta > 0: a new opening dues bill `OB-nnnn` (next number after the society's highest `OB-`) in the import's cycle `Opening balance (dues)`, dated go-live, item `Opening balance (dues as on <D>)`, no journal; then `ledger_apply_advance(bill)`
    - delta < 0: an `opening_advances` row of |delta| (as_of go-live, `book_import_id`); an `import.advance_moved` journal (event id = advance id, Dr 1200 / Cr 2300, both with the flat as party) dated `greatest(go_live, books_locked_until + 1)`; then the advance is used on the flat's open bills oldest first and posted as one `opening_advance.applied` journal (event id = advance id, party lines), as 026 step 4/7
  - `import_set_vendor_payable(p_import_id UUID, p_vendor_id UUID, p_balance NUMERIC) RETURNS VOID`, internal:
    - voids the vendor's unpaid imported opening payable, if any; refuses if it is paid: `The opening payable of %s is already paid: record the difference in the app`
    - then, for a credit balance, inserts an opening payable like 026 step 5 (title `Opening balance (payable as on <D>)`, invoice `OB-nnnn`, `book_import_id`)
  - `decide_books_import(p_society_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL) RETURNS JSONB`
  - `books_import().totals`: `{ flat_dues, flat_advances, vendor_payables, round_off }`
- Redefined:
  - `trg_journal_respect_lock` (from 026) + the seven `import.*` types in the refused list
  - `opening_balance_problem` (from 026) + first check: `This society is bringing its books in from Excel: finish or undo that import first` when an import exists that is not undone
- Messages:
  - `Only the society committee can approve the import`
  - `There is no import waiting for approval`
  - `You submitted this; another committee member must approve it`
  - `Give a reason for rejecting`
- Approval order, one transaction: re-check problems and `can_submit`, then:
  1. create ledgers (`import_add_ledger`), vendors (`phone ''`) and register assets
     - openings: cost, `opening_wdv = cost − acc_dep`, `opening_as_of = fy_start − 1`, rate `asset_dep_rate`
     - each debit line on a Fixed asset ledger in the period: name `<ledger> (<type> <no>)`, cost = amount, put to use on the line date, `opening_wdv NULL`
  2. `import.opening` (event = opening voucher id)
  3. one `import.voucher` per voucher, date order. Narration `Imported <type> <no>: <first narration>` (`Imported voucher <no>` without a type); line narrations kept.
  4. `import.round_off` (event = import id) on D: each differing target moved to the old figure; the remainder to `Round Off` (expenses, created by `import_add_ledger` if no expense ledger normalises to `roundoff`)
  5. go-live:
     - `import_sync_flat(flat, balance on D)` for every flat with a balance, in wing/number order
     - `import_set_vendor_payable(vendor, balance on D)` for every vendor
  6. `prior_year_balances` for `fy_start − 1`, only if none exist:
     - ledger codes at their openings
     - flats' debit total to 1200, credit total to 2300
     - vendors' net to 2000
     - asset codes at cost; 1590
  7. status `approved`, audit, notify the preparer: `Books import approved for <society>`
- Reject: needs a note, returns to `draft`, notifies the preparer with `Books import sent back: <note>`.

- [ ] **Step 1: Write the failing tests** (a fresh society per test via `makeImportSociety`):
  - `approval posts the old books exactly`:
    - after `approveImport(SAMPLE)`, `trial_balance(society, '2026-09-30')` gives HDFC Bank 18,000 Dr, Sinking Fund (3000) 60,400 Cr, Lift's type ledger 1500 3,50,000 Dr, 1590 1,00,000 Cr, and 1200 net 5,000 Dr
    - `party_balances(society,'flat','2026-09-30')` gives 101 → 4,000 and 102 → 1,000
    - `party_balances(society,'vendor',…)` gives Shiv Lifts → −8,000
  - `every imported journal balances and carries the old voucher`: 8 journals with `reference_event_type LIKE 'import.%'` (opening + 7); each sums to 0; the R-1 journal's narration starts `Imported Receipt R-1`.
  - `go-live turns balances into payable items`:
    - flat 101 has an issued `is_opening_balance` bill of 4,000 dated 2026-10-01; 102 has one of 1,000
    - Shiv Lifts has an approved `is_opening_balance` expense of 8,000
    - no notifications of kind other than `books_import` were created
    - no `payments` rows
  - `a flat's advance meets the app's own bills after go-live`:
    - setup: a society whose 102 opening is Cr 3,000 instead of Cr 1,000 (I&E Cr 2,15,000 in Ledgers and TB; TB Patil 102 Cr 1,000), and an app bill of 1,000 for 102 issued on 2026-10-05 before approval
    - after approval: that bill is `paid`; the advance has `remaining 0`
    - 102's ledger (1200+2300 party) is 0, and open bills − unused advances is 0
  - `the register agrees with the ledgers`: `fixed_assets` with the import id: 2 rows (cost 3,00,000 with opening_wdv 2,00,000; cost 50,000 put to use 2026-08-15). Σ cost of type 1500 equals the 1500 balance on D; Σ(cost − opening_wdv) equals the 1590 balance.
  - `a rounding difference posts one round-off`: TB Maintenance Cr 3,600.40 → after approval Maintenance is 3,600.40 Cr on D and a `Round Off` expense ledger holds 0.40 Dr.
  - `last year's balance sheet column is filled`: `prior_year_balances` for 2026-03-31 has 3000 → −60,000 and 1200 → 4,000.
  - `the submitter cannot approve; a reason is needed to reject`: the CA's decide rejects (not committee). For an import submitted by the treasurer acting as Accountant (`set_accountant`), the treasurer's approve rejects with `You submitted this; another committee member must approve it`. Reject without a note rejects.
  - `approval runs once`: a second `decide_books_import(…, true)` rejects with `There is no import waiting for approval`.
  - `the summary opening and the import exclude each other`: after approval, `submit_opening_balance` rejects with `This society is bringing its books in from Excel: finish or undo that import first`.
  - `a locked year refuses import journals`: approve `shiftYear(SAMPLE, -1)`, lock FY 2025-26 the way `ca-workspace.test.mjs` does, then `post_journal` of an `import.voucher` dated 2025-06-01 raises `The books up to`.

- [ ] **Step 2: Run to make sure they fail.** Run: `TZ=UTC node --test tests/db/books-import-approval.test.mjs`. Expected: FAIL.

- [ ] **Step 3: Implement part 3.** Then run `bun run db:bundle`.

- [ ] **Step 4: Run to make sure they pass.** Then run `opening-balance`, `opening-legacy`, `party-ledgers`, `ca-workspace` and `asset-ledgers` DB tests one at a time. Expected: all PASS.

- [ ] **Step 5: Commit** `feat(import): approval posts the vouchers and does the go-live (046)`.

### Task 6: Correcting an imported voucher (046 part 4)

**Files:**
- Modify: `src/db/migrations/046_books_import.sql`
- Test: `tests/db/books-import-corrections.test.mjs`

**Interfaces:**
- Consumes: `book_import_vouchers`, `import_sync_flat`, `import_set_vendor_payable` (Task 5).
- Produces:
  - `book_import_corrections` (`id`, `import_id`, `voucher_id`, `lines JSONB`, `reason`, `status` in `submitted|approved|rejected|withdrawn`, `prepared_by`, `created_at`, `decided_by`, `decided_at`, `decision_note`); RLS read rule
  - `import_reverse_journal(p_journal_entry_id UUID, p_reversal_type TEXT, p_event_id UUID, p_date DATE, p_narration TEXT) RETURNS UUID`: internal; reverses every line, keeping `party_key` as `party`
  - `books_import_vouchers(p_society_id UUID, p_search TEXT DEFAULT NULL, p_limit INT DEFAULT 100) RETURNS JSONB`: `[{ id, date, voucher_type, voucher_no, narration, status, pending_correction_id, lines: [{ code, ledger_name, unit_id, vendor_id, party_name, amount }] }]`
    - lines are from the voucher's current journal
    - search matches voucher no, narration, ledger or party name, case-insensitive
  - `propose_import_correction(p_voucher_id UUID, p_lines JSONB, p_reason TEXT) RETURNS UUID`
    - lines are `[{ code } | { unit_id } | { vendor_id }, amount]`
    - `[]` removes the voucher
  - `withdraw_import_correction(p_correction_id UUID) RETURNS VOID`
  - `decide_import_correction(p_correction_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL) RETURNS JSONB`
  - `books_import().corrections`: submitted corrections with the voucher label, reason and preparer name
- Messages:
  - `Give a reason for the correction`
  - `Each line needs one of a ledger, a flat or a vendor`
  - `Debits and credits must be equal (difference %s)`
  - `Use a flat or vendor for members' and vendors' balances` (codes 1200, 2000, 2300)
  - `This voucher has fixed-asset lines: correct it in the asset register` (when the correction changes, adds or removes any line on an asset ledger or 1590; such lines copied unchanged are allowed, so the opening can be corrected)
  - `A correction for this voucher is already waiting`
  - `This voucher was removed`
  - plus the vendor-payable message from Task 5
- On approve:
  - date `v_date := greatest(voucher.entry_date, books_locked_until(society) + 1)`
  - narration suffix ` [for DD-Mon-YYYY]` when redated
  - `import_reverse_journal(current, 'import.voucher_reversed', correction.id, v_date, 'Reversal of imported <label>: <reason>')`
  - unless removing, `post_journal(…, 'import.voucher_corrected', correction.id, 'Correction of imported <label>: <reason>', lines)`
  - for each flat: `import_sync_flat(delta)` with delta = new − old party sum; for each vendor: `import_set_vendor_payable(new go-live balance)`
  - the voucher's `journal_entry_id` and `status` (`corrected` or `removed`) are updated

- [ ] **Step 1: Write the failing tests:**
  - `a receipt moved to another flat keeps both flats in step`:
    - correct R-1 to `HDFC Dr 2,000 / flat 102 Cr 2,000`, reason `Paid by 102`; the treasurer approves
    - 101's ledger becomes 6,000 and its open bills − unused advances is 6,000
    - 102's ledger becomes −1,000: its opening dues bill of 1,000 is now `paid` by a held advance of 2,000 with 1,000 remaining, and open bills − unused advances = −1,000
    - the two new journals are dated 2026-05-08 and sum to 0; the reversal keeps party keys (101's ledger moved by +2,000)
  - `removing a duplicate voucher`: remove P-3 → HDFC on D is 23,000; the voucher shows `removed`; proposing again rejects with `This voucher was removed`.
  - `a voucher corrected twice reverses the latest version`: correct J-1's amount to 12,000 (both sides), then to 11,000 → Lift AMC on D is 11,000.
  - `correcting the opening changes a flat's dues`: correct the opening voucher with Sharma 101 Dr 4,500 and I&E Cr 2,17,500 (other lines unchanged) → flat 101 gets a second opening dues bill of 500.
  - `vendor payables follow while unpaid`: correct Shiv Lifts' opening to Cr 9,000 (I&E Cr 2,16,000) → its imported opening payable is 9,000 and the old one is voided.
  - `rules`:
    - the proposer cannot approve
    - a line with code 1200 rejects with `Use a flat or vendor for members' and vendors' balances`
    - changing J-2's Lift line to 40,000 rejects with `This voucher has fixed-asset lines: correct it in the asset register`
    - an empty reason rejects
    - a second proposal while one waits rejects
  - `a correction for a locked year lands on the first open day`: approve `shiftYear(SAMPLE, -1)`, lock FY 2025-26 as in `ca-workspace.test.mjs`, correct R-1 → both journals dated 2026-04-01 and the narration contains `[for 08-May-2025]`.
  - `imported entries are never edited in place`: after the corrections above, the original `import.voucher` journal for R-1 still exists with its lines unchanged.

- [ ] **Step 2: Run to make sure they fail.** Expected: FAIL.

- [ ] **Step 3: Implement part 4.** Then run `bun run db:bundle`.

- [ ] **Step 4: Run to make sure they pass.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(import): correct imported vouchers by reversal, with dues kept in step (046)`.

### Task 7: Undoing an import (046 part 5)

**Files:**
- Modify: `src/db/migrations/046_books_import.sql`
- Test: `tests/db/books-import-undo.test.mjs`

**Interfaces:**
- Consumes: Tasks 5–6.
- Produces:
  - `book_import_undo_blocker(p_import_id UUID) RETURNS TEXT`: internal, NULL when undo is allowed; fills `books_import().can_undo` / `undo_blocker`
  - `undo_books_import(p_society_id UUID, p_reason TEXT) RETURNS JSONB`
- Blockers (exact, checked in this order):
  - `A correction is waiting for the committee`
  - `An opening dues bill has changed since go-live`
  - `An opening advance has been used on a bill`
  - `An opening payable has been paid`
  - `The books are locked for this year`
  - `Depreciation has been posted since this import`
- Other messages:
  - `Give a reason for undoing the import`
  - `Only the society committee can undo the import`
  - `There is no approved import to undo`
- Action:
  - every journal of this import (`import.%`, and `opening_advance.applied` whose event id is an import advance) is reversed with `import_reverse_journal(j, 'import.undone', j.id, j.entry_date, 'Import undone: <reason>')`
  - opening dues bills of the import's cycle become `cancelled` with `balance_due 0`
  - the import's opening advances are deleted
  - its opening payables become `voided`; its register assets become `voided`
  - status `undone`, audit, notify the preparer

- [ ] **Step 1: Write the failing tests:**
  - `undo brings the books back to before the import`:
    - after approve, then undo with reason `Wrong file`, `trial_balance(society, '2026-09-30')` has no rows
    - `party_balances` for flats are 0; the OB bills are `cancelled`; Shiv Lifts' imported payable is `voided`
    - `books_import().status === 'none'`, and a new upload works
  - `undo is blocked once something depends on the import`:
    - a verified payment allocated to 101's OB bill → `An opening dues bill has changed since go-live`
    - in another society, a waiting correction → `A correction is waiting for the committee`
    - in another society on `shiftYear(SAMPLE, -1)`, a locked FY 2025-26 → `The books are locked for this year`
  - `only the committee undoes, with a reason`: the CA's call rejects; an empty reason rejects.

- [ ] **Step 2: Run to make sure they fail.** Expected: FAIL.

- [ ] **Step 3: Implement part 5.** Then run `bun run db:bundle`.

- [ ] **Step 4: Run to make sure they pass, then the four books-import DB files one at a time.** Expected: PASS.

- [ ] **Step 5: Commit** `feat(import): undo an import while nothing depends on it (046)`.

### Task 8: CA portal: the import flow

**Files:**
- Create: `src/components/BooksImport.tsx`
- Modify: `src/components/OpeningBalanceEditor.tsx` (a choice at the top)
- Modify: `src/lib/books-import.ts` (+ `matchFilter`) and its test

**Interfaces:**
- Consumes:
  - from Task 2: `readXlsx`, `writeXlsx`, `parseImportWorkbook`, `buildImportTemplate`, `chunks`, `CHUNK_SIZE`, `HEADS`
  - RPCs from Tasks 3–4: `books_import_template_data`, `save_books_import`, `add_books_import_lines`, `map_books_import_ledger`, `books_import`, `submit_books_import`, `withdraw_books_import`
- Produces:
  - `<BooksImport societyId: string; canManage: boolean />`
  - `matchFilter(rows, mode: 'all' | 'problems')` in `books-import.ts`

- [ ] **Step 1: Add the failing unit test** `matchFilter keeps only rows that need attention` (rows with statuses `match`, `mismatch` and `only_theirs`; `problems` mode keeps 2). Run `node --test tests/unit/books-import.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement `matchFilter`; run the unit test.** Expected: PASS.

- [ ] **Step 3: Build the screen.**
  - **OpeningBalanceEditor:** a segmented choice `Import from Excel (full detail)` / `Enter balance sheet (summary)`.
    - Default: the import while `books_import().status !== 'none'`, or while the summary is `none`.
    - The summary editor is hidden once an import has data, and the import is hidden once the summary is past draft.
  - **BooksImport sections, in order:**
    1. **Template:** button `Download template`. It writes `<society>-import-template.xlsx` from `books_import_template_data`.
    2. **Upload:** a file input (.xlsx).
       - Parse in the browser. Parser problems are listed and nothing is sent.
       - Otherwise `save_books_import`, then `add_books_import_lines` per `CHUNK_SIZE`, with progress text `Uploading lines 5,001–10,000 of 12,400`.
    3. **Problems:** table of sheet, row and message; heading `Fix these in the Excel file and upload it again` with the count.
    4. **Ledgers:** each row's `action` as a `StatusBadge` (`Matched`, `Will be created`, `Needs a choice`), with a select `Use an existing ledger` calling `map_books_import_ledger`.
    5. **Trial balance match:** totals line, filter `All` / `Only problems`, table Name / Old software / Sahvaas / Difference / Hint. Clicking a row opens that target's lines with a running balance, computed client-side from the uploaded rows.
    6. **Actions:** `Submit for approval` (disabled with the `blocker` text), `Withdraw` while submitted. The status banner shows "Waiting for the committee", "Sent back: <note>" or "Approved on <date>".
  - Read-only for a CA without `manage_accounts`.

- [ ] **Step 4: Verify.**
  - Run `bun run typecheck` and `bun run lint`. Expected: clean.
  - Run `bun run build`. Expected: compiles.
  - Start `bun run start`, sign in as a CA of a test society in the local app, download the template, fill the sample in it, upload it, and read the screen with `get_page_text`. Expected: 0 problems and every match row `Match`.

- [ ] **Step 5: Commit** `feat(import): CA portal import screen (template, upload, problems, match, submit)`.

### Task 9: Corrections and the committee's review

**Files:**
- Create: `src/components/BooksImportVouchers.tsx` (CA portal, after approval)
- Create: `src/components/BooksImportReview.tsx` (society Approvals)
- Modify: `src/components/BooksImport.tsx` (shows `BooksImportVouchers` when approved)
- Modify: `src/views/society/SocietyDashboardPage.tsx:566` (render `BooksImportReview` beside `OpeningBalanceReview`)
- Modify: `src/lib/books-import.ts` (+ `correctionProblem`) and its test

**Interfaces:**
- Consumes: from Tasks 5–7, `books_import_vouchers`, `propose_import_correction`, `withdraw_import_correction`, `decide_import_correction`, `decide_books_import`, `undo_books_import`, `books_import`.
- Produces:
  - `<BooksImportVouchers societyId canManage />`
  - `<BooksImportReview societyId canDecide onDecided />`
  - `correctionProblem(lines: { amount: number }[]): string | null`: `'Debits and credits must be equal (difference ₹X)'` or null; same text as the SQL

- [ ] **Step 1: Add the failing unit test** `correctionProblem matches the database message` (`[{amount:100},{amount:-90}]` → `'Debits and credits must be equal (difference ₹10.00)'`; balanced → `null`). Run: FAIL. Implement it with `inr.ts`. Run again: PASS.

- [ ] **Step 2: Build the screens.**
  - **BooksImportVouchers:** a search box and a list of imported vouchers (date, type and no, narration, amount, status badge).
    - `Correct` opens a dialog: editable lines, each choosing a ledger, flat or vendor, with Debit/Credit; a required reason; a live `correctionProblem` check. It submits with `propose_import_correction`.
    - `Remove voucher` asks `confirmDialog` and then a reason via `promptDialog`.
    - `Withdraw` appears on a waiting correction.
  - **BooksImportReview** (committee):
    - The waiting import with the 5.6 summary (period, counts, match result, round-off, totals) and `Approve` / `Send back` (reason).
    - Waiting corrections with old lines → new lines and `Approve` / `Reject`.
    - After approval, `Undo import`: enabled when `can_undo`, otherwise the `undo_blocker` text. It asks for a reason and confirms with "This reverses every imported entry and cancels the opening dues bills".

- [ ] **Step 3: Verify.**
  - Run `bun run typecheck`, `bun run lint` and `bun run build`. Expected: clean.
  - In the local app: approve the Task 8 upload as the treasurer. As the CA, correct R-1 to flat 102. Approve it as the secretary. Check with `get_page_text` that flat 102's dues show the advance.

- [ ] **Step 4: Commit** `feat(import): correct imported vouchers; committee review and undo`.

### Task 10: Finish

**Files:**
- Modify: `docs/superpowers/specs/2026-11-23-gate-lite-design.md`, `docs/superpowers/plans/2026-11-23-gate-lite.md` (Gate Lite's migration number becomes 047)
- Modify: `src/db/migrations/ALL_MIGRATIONS_CONSOLIDATED.sql` (regenerated)

- [ ] **Step 1:** Run `bun run db:bundle`, then `TZ=UTC node --test tests/db/consolidated.test.mjs`. Expected: PASS.
- [ ] **Step 2:** Run every DB test file one at a time and `node --test "tests/unit/*.test.ts"`. Expected: all PASS; report the counts.
- [ ] **Step 3:** Run `bun run typecheck`, `bun run lint` and `bun run build`. Expected: clean.
- [ ] **Step 4:** Change Gate Lite's migration number references to 047 in the two Gate Lite docs.
- [ ] **Step 5: Commit** `chore(import): bundle, Gate Lite moves to 047`.

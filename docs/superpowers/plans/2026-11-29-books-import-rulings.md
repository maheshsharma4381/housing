# Books import: rulings, deferred items and owner checks

Companion to `2026-11-29-books-import.md` (plan) and `../specs/2026-11-29-books-import-design.md` (spec).
The build was subagent-driven on branch `books-import`. Each task had its own review, then the whole branch was
reviewed, given one fix wave (16 findings) and re-reviewed, which came back clean. This file keeps the decisions taken
during the build, which were otherwise recorded only in a scratch ledger.

Final state (HEAD 696200c): DB tests 477/477 across 48 files, run one file at a time. Unit tests 169/169. Typecheck,
`npx eslint .` and `bun run build` are clean.

## Rulings

Each ruling ends with what it costs if it is wrong.

| # | Ruling | Cost if wrong |
|---|---|---|
| R1 | `save_books_import` and `add_books_import_lines` take the parser's `LedgerRow`, `LineRow` and `TbRow` objects as they are. The TypeScript interfaces are the wire format. | One rename. |
| R2 | The summary opening (026) and the import block each other only once the other is submitted or approved. A draft never blocks, because an import draft cannot be deleted. | A stricter rule later is a one-line change. |
| T2 | The hidden `_sahvaas` sheet has A1 = `template`. This is plan text the brief did not carry. | None. |
| R3 | The asset type matches the society's asset ledger names exactly (normalised), as the template dropdown lists them. | Someone who types the UI label gets "Choose an asset type from the list". The dropdown prevents it. |
| R4 | The lock problem fires for a books lock on or after the financial year start minus one day. | None realistic. |
| R5 | Any line on an Accumulated depreciation ledger inside the period is refused. | A mid-year disposal write-back must be recorded after go-live. |
| R6 | The match is not shown after approval. A Ledgers name with no openings and no lines but a TB balance counts as a mismatch. | A UI label tweak. |
| R7 | Approval speed at the 50,000-line cap is accepted for now: 9–10 s in PGlite, against Supabase's 8 s timeout. The owner times one full-size approval on Supabase. | A very large approval errors until fixed. It is rolled back, so nothing is half-posted. |
| R8 | Deviations accepted. `opening_balance_problem` is copied from 033. Vendor balance sign is +8,000 owed. The preparer is notified with no society id. OB bills get their owner after insert, so residents get no bill notification. | None stated. |
| R9 | Two approval-time failures become draft problems. (a) Round Off reuses an active income or expense ledger named like "Round Off"; if a balance-sheet ledger holds the name, the match says so. (b) A Ledgers name must be 2–128 characters. | None. |
| R10 | An inactive "Round Off" blocks when a round-off is needed. | Wording only. |
| R11 | Task 6 deviations accepted: vendor payable synced only when its balance changes; extra audit action; index `idx_ledger_entries_journal`. | None. |
| R12 | Undo, propose and decide lock the import row. Decide refuses unless the import is approved. | None. |
| R13 | Task 7 deviations accepted, including a blocker for a disposed imported asset and one for any depreciation run after approval. | None stated. |
| R14 | `import.opening` posts cost and 1590, so the TB on D matches the old books. Go-live posts `import.asset_netting` on D+1, which nets accumulated depreciation into the asset ledgers, so `dispose_asset` stays correct. | Prior-year comparatives show net WDV instead of cost less depreciation. The CA can edit them. |
| R15 | Undo deletes the prior-year column only if this import filled it (`prior_year_filled`). | None. |
| R16 | After an undone import, the summary opening is refused: "import the corrected file instead". | A society that undoes an import cannot switch to the summary. It re-imports instead. |
| R17 | The import screens are checked by unit tests, typecheck, eslint and build. The browser check waits until 046 is live. | A UI bug shows up at the owner's first live check. |
| R18 | `books_import()` returns `decided_at`, and the Excel/summary chooser refreshes after upload, submit or withdraw. | None. |
| R19 | Undo stays possible after the import's own corrections. Blockers count only app activity: payments and allocations, late fees, an import advance used on a non-import bill, a paid opening payable, a disposal, a depreciation run. | A blocker misses a case. Tests reduce this risk. |
| R20 | An approved import's cut-off date D is a soft lock. Automatic app events dated on or before D move to D+1 with a "[dated …]" note. Manual entries (adjustments, opening, depreciation) dated on or before D are refused. | A CA who wants a manual entry inside the imported period must use Correct instead. |
| R21 | The approver must differ from both the preparer and the submitter. | A setup where the uploader is on the committee needs a third person to approve. |
| R22 | Fix-wave scope: the 8 Important findings and 8 minors from the final review (commits 1957e94..696200c). | Not stated. |
| R23 | The depreciation run for the import's own year may be dated D when D is 31 March. This amends R20's list and spec invariant 5. The netting is worked out from the register, and a TB that already holds the year's depreciation cannot be approved, so nothing is doubled. | A year-end preparer with an audited TB (after depreciation) gets "Fixed assets must match the old trial balance exactly" with no hint to give the TB before depreciation. A one-line How to fill fix. |
| R24 | `SET enable_nestloop = off` is not committed. It was tried on books_import, book_import_problem_list, book_import_match_of, book_import_targets, decide_books_import, undo_books_import and book_import_undo_blocker. It is untested on Supabase and could turn index lookups on platform-wide tables into full scans. | A near-cap upload or approval may hit the 8 s timeout until a follow-up function change. The timeout rolls back. |

The R24 measurements came from PGlite, at 50,000 lines with statistics older than the upload:

| Step | As committed | Nested loops off |
|---|---|---|
| `books_import()` on the draft | 15.3 s | 1.0 s |
| Approval | 278 s | 13.5 s |
| `books_import()` after approval | 5.5 s | 0.45 s |
| Undo | 597 s | 7.6 s |

The other remedy is `ANALYZE book_import_lines` after the last upload chunk. It would need an RPC that the browser
calls once at the end.

## For the owner, before a real society uses it

1. Apply `046_books_import.sql` in the Supabase SQL Editor, in a quiet window. It adds columns and an index on
   `ledger_entries`.
2. Time one full-size approval and one opening correction at about 600 flats (R7, R24).
3. Open the downloaded template in real Excel (en-IN and en-US), LibreOffice and Google Sheets. Dates must stay as
   typed.
4. Do the browser check of the import screens once 046 is live (R17).
5. Decide whether a year-end import (D = 31 March) should also allow CA adjustments dated D. The old TB is often
   before the audit. This is one condition in `trg_journal_respect_lock`.
6. These are still open:
   - Late fees can fall on OB bills due D+1 (same as 026).
   - Prior-year comparatives go stale after an opening correction or an undo.

## Deferred minors (not fixed)

**Excel reader/writer**
- No ZIP64 support.
- `unzip` checks neither the CRC nor the size.
- `readXlsx` drops the cause of an error.
- A stray styled row near row 1,048,576 makes `parseSheet` allocate a large array.
- Sheet names are not validated, and lone surrogates are not stripped.
- Untested: row padding to the sheet width, and data descriptors combined with deflate.

**Parser**
- Amounts with three decimals are rounded silently; `acc_dep` is not rounded.
- Two-digit years get the generic date message.
- Extra columns are ignored silently.
- Any number from 1 to 80000 is accepted as a date serial.
- How to fill example 5 (cash-basis conversion) has no worked numbers.
- Untested: Ledgers header mismatch, missing sheet, "Rs." amounts, numeric head cell.
- The test fixture still writes "Version" in A1.

**Checks and match**
- An approved 026 opening raises two File problems for one cause.
- Numeric wing names can make a flat ambiguous.
- "Before today" uses UTC, not Asia/Kolkata, so it is wrong between 00:00 and 05:30 IST.
- `add_books_import_lines` writes no audit row.
- A row number reused across chunks is overwritten silently.
- A duplicate row inside one chunk gives a raw Postgres error.
- Mappings for Member, Vendor and Fixed-asset rows are accepted but ignored.
- The acc-dep mismatch message can show two equal amounts when the sign is wrong.
- TRUNCATE is still granted on the new tables (project-wide convention).
- The `jsonb_to_recordset` column list in `books_import()` must be kept in step with `book_import_targets`.
- `sahvaas_name` calls `party_name` per Member row (about 400 ms at 600 flats).
- Submit computes the import twice.
- `books_import()` runs twice per page load.
- Simultaneous first uploads give a raw error.
- Names that appear only in the old TB, at ₹1 or less, are not posted.
- Untested: total_difference for only_theirs/only_ours, submitted_by_name, R5 with a debit to 1590, mapping to a wrong-group ledger.

**Approval, corrections and undo**
- A register asset name built from ledger plus voucher can exceed 191 characters, which gives a raw error at approval.
- The set-based posting copies `post_journal`'s rules without a comment naming them.
- The approve notification has an empty body.
- Corrections: a line with no amount is dropped silently, all-nil lines become an irreversible removal, and a non-numeric amount gives a raw cast error.
- An inactive ledger in the opening blocks correcting the opening; it must be reactivated first.
- If the committee re-saves last year's column after approval, undo still deletes it.
- `prior_year_filled` is set even when no rows were written.
- A correction that moves a flat into credit while it has an open app bill pays that bill, and then blocks undo for good (consistent with R19).
- Pre-existing lock order: `record_vendor_payment`, `cancel_flat_charge` and `dispose_asset` lock a row before the society, the reverse of undo. Postgres aborts one side of the deadlock, and the books stay intact.
- Pre-existing: `post_depreciation` reads the register before taking the society lock, so a run racing an undo can depreciate assets the undo voids. This is rare.
- Untested: a submitted import blocking `submit_opening_balance`; search with % or _; another society's unit or vendor in a correction.

**Screens**
- The clickable match row has no keyboard access.
- `downloadTemplate` has no try/finally.
- The upload error toast can be lost if the reload throws.
- Approve, Reject and Undo can open two dialogs on a fast double click.
- The Correct dialog:
  - it can be closed mid-send;
  - dragging on the backdrop closes it;
  - focus is not returned;
  - a stale server error stays until the next send.
- The fallback ledger label is indexed by the current row after a line is removed.
- Helpers (`showDate`, line views) are duplicated across the BooksImport files.
- The statement view's client name match drops Devanagari vowel signs, so two names that differ only by a vowel sign show one merged statement.
- The template has no lines-per-month display.

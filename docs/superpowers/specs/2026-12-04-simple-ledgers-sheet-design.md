# Books import: a simple Ledgers sheet — design (short)

Date: 2026-12-04 · Owner: "Ledger, Group, Opening Dr, Opening Cr — itna hi hona chahiye", then "u decide the best".
App only, no migration (046's `save_books_import` keeps its JSON).

## Intent
The Ledgers sheet of the books-import template has 8 columns (Ledger name, Head, Flat, Asset type,
Put-to-use date, Accumulated depreciation, Opening debit, Opening credit). Accountants copy a ledger list
out of Tally or similar software, which gives name, group and opening balance only. The sheet should
match that, and Sahvaas should work out or ask for the rest.

## Decided
1. **Template v2 Ledgers sheet = 4 columns:** `Ledger`, `Group`, `Opening debit`, `Opening credit`.
   Transactions and Trial Balance sheets unchanged. Version cell becomes `books-import-v2`. The How-to-fill
   sheet is updated (point 3 / 4: group names, "flat and asset details are asked after upload").
2. **Group → head**, case-insensitive:
   - Sahvaas head labels (Income, Expense, Bank, Cash, Fund / Reserve, Duties & taxes, Other liability,
     Investment, Loans & advances, Other asset, Member, Vendor, Fixed asset, Accumulated depreciation).
   - Tally's predefined groups: Capital Account, Reserves & Surplus → fund; Current Liabilities, Provisions,
     Loans (Liability), Secured Loans, Unsecured Loans, Suspense A/c → other liability; Duties & Taxes →
     duties & taxes; Sundry Creditors → vendor; Bank Accounts, Bank OD A/c → bank; Cash-in-Hand → cash;
     Current Assets, Deposits (Asset), Stock-in-Hand, Misc. Expenses (ASSET) → other asset; Loans & Advances
     (Asset) → loans & advances; Sundry Debtors → member; Fixed Assets → fixed asset; Investments →
     investment; Direct Incomes, Indirect Incomes, Sales Accounts → income; Direct Expenses, Indirect
     Expenses, Purchase Accounts → expense.
   - Keywords for custom groups (first match wins, in this order): depreciation → acc dep; member, debtor →
     member; creditor, vendor, supplier → vendor; bank → bank; cash → cash; tds, gst, tax, duties →
     duties & taxes; fixed asset → fixed asset; investment, fixed deposit → investment; fund, reserve,
     capital, surplus → fund; income, receipt → income; expense, expenditure → expense; advance, loan
     (asset side) → loans & advances; asset → other asset; liabilit, payable, provision → other liability.
   - A Fixed-asset row whose opening is a credit, or whose name contains "depreciation", is accumulated
     depreciation.
   - Not recognised → asked in step 4.
3. **Flat from the ledger name:** match the society's flat labels inside the name, ignoring spaces, "-",
   "/" and case (A-101 = A101 = a 101). Exactly one match → that flat; none or several → asked in step 4.
   Only for member rows.
4. **"Complete the details" step** after a v2 upload parses and before `save_books_import`: one compact
   list of only what is missing —
   - unknown group → pick the head;
   - member with no flat → pick the flat (or "Not a flat" to keep it as an ordinary ledger: head becomes
     other asset);
   - fixed asset → asset type, put-to-use date, accumulated depreciation (default 0).
   Save is enabled when nothing is missing. Values entered here go into the same LedgerRow JSON as today.
5. **v1 files still work:** a workbook with version `books-import-v1` and the 8-column header parses
   exactly as today.
6. "Download template" in the app gives v2. The general copy in `D:\Sahvaas import templates\` is rebuilt.

## Not changing
DB functions and tables; Transactions / Trial Balance sheets; the review, approval and correction flows
after save.

## Left to the builder
Component split, exact layout of step 4 (follow the app's tokens, 44 px on phone), and tests: group
mapping table, keyword order, flat matching (one / none / several), acc-dep detection, v1 still parses,
v2 parse with missing items listed.

# Statement match by flat code (no payment gateway)

Migration `048_statement_flat_code.sql`. Gate Lite moves to 049.

## Intent

The owner wants Sahvaas to work out who paid without the committee matching every credit by hand. Societies will not use a payment gateway because of the fees (decided 2026-11-30). Payments go straight to the society's own UPI ID or bank account, as they do today.

Members still record their own payment details when they pay (047). This feature catches the credits where they forgot.

## How it works today

- **The UPI note.** The app's "Pay" buttons open the member's UPI app with the society's UPI ID, the amount and a note:
  - resident screen: `ResidentDashboardPage.buildUpiLink`;
  - bill page: `BillPage.tsx:55`, `"<bill no> Flat <flat no>"`.
- **The statement import.** The committee or Accountant uploads the bank statement. `match_bank_lines` (047) then matches each credit:
  1. the member's UTR plus the same amount;
  2. a pending cheque's number plus the same amount;
  3. otherwise, a same-amount suggestion within 3 days (15 for cheques).
- **Unmatched credits.** `record_bank_receipt` turns an unmatched credit into a flat's payment when someone picks the flat by hand.
- **The narration.** `bank_line_text` gives a line's narration and reference in upper case.

## Goals

1. Each flat gets a permanent pay code, `SV` plus 4 characters (for example `SV7K3Q`), unique within the society.
2. Every UPI note the app builds starts with the flat's code: `SV7K3Q Flat T-101 B-12`.
3. When a credit matches no member entry, the import looks for a flat's code in the narration. If it finds exactly one, it creates that flat's payment and marks the line matched. "Verify all matched" then verifies it, as for a UTR match.
4. When no code is found, the import compares the sender's name in the narration with the names on each flat. If exactly one flat's owner or tenant matches, the line gets a suggestion that a person confirms. A name match never auto-matches.

## Non-goals

- No payment gateway, virtual accounts or webhooks.
- No Account Aggregator statement fetch; the statement is still uploaded.
- The member is not shown or asked to type the code. It only travels inside the UPI note.
- Nothing changes for cheques, cash or the member's own entry.

## Anti-goals (a failure even if it works)

- A credit put against the wrong flat because a code or name matched by accident.
- The same money counted twice: the member enters the UTR after the code match, or the code match runs after the member's UTR match.

## Design

### The pay code

- New column `units.pay_code VARCHAR(6)`, unique on `(society_id, pay_code)`.
- Format: `SV` plus 4 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`. The alphabet leaves out 0, O, 1 and I, so the code survives a misread narration.
- 047's codes start with `CHQ` and `CASH-`, which can never be confused with a pay code.
- 048 fills `pay_code` for every existing flat. A trigger gives every new flat one, retrying on a collision.
- The code never changes. A flat transfer keeps it, because the code belongs to the flat, not the owner.

### The UPI note

- Both note builders put the code first: `"<code> Flat <flat no>"`, plus `" <bill no>"` when a bill is chosen.
- The note is cut to 50 characters. The code always survives the cut.
- The flat's code reaches the screens through the queries they already make (the unit row and `flat_bill_document`), so no new endpoint is needed.

### The match (in `match_bank_lines`, re-created in 048)

For each unmatched credit, after the existing UTR and cheque steps and before the same-amount suggestion:

1. **Flat code.**
   - Normalise the narration: upper case, letters and digits only.
   - Find every flat in the society whose `pay_code` appears in it.
   - If exactly one flat matches, create a pending payment for it:
     - method `upi`;
     - reference = the 12-digit UTR found in the narration, else `BANK-<line id>`;
     - `user_id` = the active `resident_owner`, else NULL (as 033);
     - `entered_as` = 'committee', `entered_by` = the importer;
     - `bank_account_id` = the line's account.
   - Link the line with `match_kind = 'payment'` and the new `match_method = 'flat_code'`.
   - The existing "Verify all matched" verifies it. It brings the bank-date waiver and the P21 late fee rule from 047 with it.
   - If two or more flats match, do nothing here and move to the next steps.
2. **Sender name.**
   - Build each flat's names from its active owner and tenant memberships' profile `full_name`.
   - A flat matches when every word of three or more letters in one of its names appears in the narration.
   - If exactly one flat matches, set `suggested_kind = 'flat'` and `suggested_id = <unit id>`.
   - Confirming the suggestion calls `record_bank_receipt(line, unit)` as today.
   - If no flat matches, or more than one does, fall through to the same-amount suggestion.

### Double counting

- If the member's entry exists before the import, step 1 of today's match (the UTR) wins first, and no second payment is made.
- If the member enters the UTR after the code match, the code-match payment already holds that UTR. `uq_payment_utr_active` refuses the member's entry with "This reference has already been submitted".
- If the narration has no 12-digit UTR, the code-match payment's reference is `BANK-…` and the member's later entry is not refused. The committee then sees two payments for one credit, but only the code-match one is linked to the bank line. "Verify all matched" verifies only the linked one, and the member's entry waits.
  - **My call:** in `submit_payment`, refuse a member's entry when a matched, unverified or verified payment for the same flat and amount was created from the statement within 3 days of the entered date. The message: "The bank statement already shows this payment for your flat".

### Screens

- **Bank reconciliation** labels a `flat_code` match "auto (flat code)". A name suggestion reads "suggested: Flat T-101 (name)".
- **Flat detail:** the committee and Accountant see each flat's pay code there, so they can tell members who pay outside the app to put it in the note.

## Constraints

- English-only UI.
- Never edit 001–047. 048 must be re-runnable.
- `bun run db:bundle` after SQL changes.
- DB tests one file at a time with `TZ=UTC`.
- Commits use the owner's `-c` flags. No push without asking.
- The owner applies 048 in the Supabase SQL Editor.

## Calls I made (owner can overrule)

1. A code is `SV` plus 4 characters, permanent per flat, and kept through a transfer.
2. A code match creates and matches the payment. Verifying it is still a person's click ("Verify all matched").
3. A name match is only a suggestion. It needs every 3+ letter word of one name, and exactly one flat.
4. The guard against a member's late entry duplicating a statement payment: same flat, same amount, within 3 days.

## Left to the builder

- The note builder's exact place in the code, the trigger's retry loop, and test cases. The tests must cover at least:
  - a code in a narration with spaces and dashes removed;
  - two codes in one narration;
  - a name matching two flats;
  - a member's UTR entered after a code match;
  - an entry with no UTR after a code match;
  - a code surviving a flat transfer;
  - a re-run of 048 keeping the existing codes.

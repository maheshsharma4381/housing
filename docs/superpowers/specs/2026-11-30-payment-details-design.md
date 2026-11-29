# Payment details: members and the committee record how a flat paid

Approved approach: A (extend the existing `payments` table). Migration `047_payment_details.sql`; Gate Lite moves to 048.

## 1. Intent

When a member pays maintenance, the committee has to work out whose money it is and check it against the bank. Today a
member can only report a UPI payment, for the full amount due, dated today, with a 12-digit UTR. Members who pay by net
banking, cheque or cash, pay part of the dues, or report a payment a day later have no way in. Committee members who
take cash or a cheque at the office cannot record it at all; the only committee path is turning an unknown bank-statement
credit into a flat's payment.

The owner wants:

- a member to enter the full details of a payment: method (UPI, net banking, cheque, cash), amount, date and the
  method's reference, so verifying is easy;
- the committee to record a flat's cash or cheque directly;
- a cheque to count as paid only once it clears in the bank;
- a receipt in the member's account, like the maintenance bill;
- late fees to follow the date the member paid (for a cheque, the date it was handed over), not the date the committee
  verified;
- committee members who also own a flat to reach their own flat easily.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A member records a payment as UPI, net banking (NEFT / RTGS / IMPS), cheque or cash, with an amount they can change
   (part payment or more than due), the payment date and the method's details.
2. The committee (Secretary, Chairman, Treasurer, society admin: the people who verify payments today) records a flat's
   cash or cheque. Cash is verified at once; a cheque waits to clear.
3. A cheque is "waiting to clear" until the committee marks it **Cleared** (or the bank statement matches it). Only then is
   the bill paid and the receipt made. **Bounced** closes it with a reason; nothing to reverse.
4. The receipt shows the method's details and is in the member's account as today.
5. Late fees look at the payment date.
6. "My flat" / "Committee" switch for committee members who also hold a flat.

**Non-goals (this release)**

- Screenshot / photo upload of the payment proof (later; storage cost).
- Cheque bounce charges: the committee adds them with the existing flat charge.
- Online payment gateway, auto-debit, payment links outside the app.
- Changing how a verified payment is allocated (oldest bill first, bill picked by the member first, excess to Advance).

**Anti-goals: failure even if it works**

- The same money counted twice: once from the member's entry and once from the committee's entry or the bank statement.
- A member clearing a late fee by typing an earlier date with no one checking it.
- A cheque counted as paid before it clears.
- Any payment reaching the books without a verified status, or a receipt existing for money not received.
- A committee member verifying the payment for their own flat on their own (see Call 6).

## 3. How it works today (what this builds on)

- `payments` (001): `payment_method` already allows `upi`, `neft_rtgs`, `cheque`, `cash`; `transaction_reference_utr`
  is NOT NULL; `payment_date`; status `pending_verification` / `verified` / `rejected` / `refunded`; `bank_account_id`,
  `bank_ledger_id` (022).
- Members insert straight into `payments` under RLS `payments_resident_insert` (004): own flat, pending only. The
  screen (`ResidentDashboardPage.handleUtrSubmit`) sends method `upi`, the whole outstanding amount, today's date and a
  12-digit UTR.
- `uq_payment_utr_active` (006): one reference per society while pending or verified.
- `verify_payment` (006): committee only (`is_society_admin`), FIFO allocation to the flat's open bills (the member's
  chosen bill first), receipt number `RCPT-YYYY-NNNNN`, audit log. The ledger trigger posts the receipt: cash to 1100
  Cash in Hand, anything else to the bank ledger; allocated part to 1200 Members Receivable; the rest to 2300 Advance
  (`ledger_post_payment`, 022).
- Bank statement match (017): a credit whose narration holds a payment's UTR and the same amount is matched;
  otherwise a same-amount suggestion within 3 days; `record_bank_receipt` (033) makes a flat's payment from an unknown
  credit; `verify_matched_payments` verifies the matched ones.
- Late fees: `run_late_fees` (010) runs nightly at 00:30 IST and, once per bill, adds the society's late fee to every
  bill past due with a balance. `trg_ledger_bill_late_fee` posts Dr 1200 / Cr 4100. There is no waiver.
- Notifications (030): a new pending payment tells the committee; verified/rejected tells the member.
- Receipt page `/receipt/[id]` (members and committee) shows "UPI · UTR …" and has Print / Save PDF.
- A committee member who also owns a flat has two memberships. `/resident` already shows the flat for such a user, but
  login sends committee members to `/society` and no link leads to `/resident`.
- Locks: a payment dated in a locked year, or on or before an approved books import's cut-off (R20 of 046), is
  re-dated by `trg_journal_respect_lock`; that stays as it is.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Extend `payments` with the new details; members and committee go through server functions. | Verify, receipt, bank match, Advance, books and notifications already work on `payments`. Members stop writing to the table directly, so every rule lives in one place. |
| B | Separate "claims" table for members' entries, turned into payments on verify. | Clean split, but bank match, duplicate checks and notifications would be written twice. |
| C | Change only the screen; keep the direct insert. | Cheapest, but the cheque/cash rules and the committee's verified entry would live in the browser. Not acceptable for money. |

The owner chose A.

## 5. The design

### 5.1 What a payment records

New columns on `payments`:

| Column | Meaning |
|---|---|
| `cheque_number` | Cheque only: 6 digits. |
| `cheque_bank` | Cheque only: drawee bank name, 2–80 characters. |
| `cheque_date` | Cheque only: the date on the cheque. |
| `received_by_user_id`, `received_by_name` | Cash only: the committee member it was handed to (from the committee list), or a name typed under "Someone else". |
| `entered_by` | Who made the entry (the member, or the committee member who recorded it). |
| `entered_as` | `member` or `committee`. |
| `cleared_at`, `cleared_by` | Cheque only: when and by whom it was marked cleared (verification then follows at once). |
| `late_fee_waived` | Amount of late fee removed when this payment was verified (0 by default). |

`payment_date` stays the date the money was paid. For a cheque it is the day the cheque was handed over (owner's
decision), which may differ from `cheque_date`.

`transaction_reference_utr` stays NOT NULL and keeps the duplicate guard:

| Method | Reference stored | Rule |
|---|---|---|
| UPI | the UTR | exactly 12 digits |
| Net banking | the UTR / reference no. | 6–22 letters or digits |
| Cheque | `CHQ <cheque no> <bank>` | built by the server |
| Cash | `CASH-<YYYYMMDD>-<6 chars>` | built by the server |

### 5.2 Member: "Record a payment"

The resident screen's pay dialog becomes a form:

1. **Method**: UPI / Net banking (NEFT, RTGS, IMPS) / Cheque / Cash. UPI keeps the "Pay via UPI" button that opens the
   UPI app as today, then asks for the UTR.
2. **Amount**: prefilled with the outstanding amount (or the chosen bill's balance) and editable. It must be more than 0.
   If it is more than the outstanding total, the form says the extra will be kept as an advance for future bills.
3. **Date paid**: defaults to today. It cannot be in the future or more than 365 days back.
4. **Details** per method:
   - UPI: UTR (12 digits).
   - Net banking: UTR / reference no.
   - Cheque: cheque number, bank, cheque date. The cheque date may be up to 3 months before the date paid; a cheque
     dated after the date paid (post-dated) is allowed.
   - Cash: "Handed to": a committee member from the list, or "Someone else" with a name.
5. Submit → `submit_payment(...)`, a server function; the direct insert policy is removed. The payment is
   **pending**. For a cheque the member sees "Cheque received, waiting to clear".

A member can **withdraw** their own pending payment (wrong details) until it is verified; it becomes `rejected` with the
note "Withdrawn by member".

### 5.3 Committee: "Record a payment" for a flat

On the Payments screen, a **Record payment** button: pick the flat, then method **Cash** or **Cheque** (UPI and net
banking come from the member or the bank statement), amount, date and details, as in 5.2.

Before saving, the dialog lists the flat's pending payments. If one is the same money, the committee member picks
**Verify this one** instead of creating a new entry.

- **Cash**: saved and verified in one step: receipt made, allocated, posted to Cash in Hand. "Received by" is the person
  recording it.
- **Cheque**: saved as waiting to clear, the same as a member's cheque.

The payment belongs to the flat's owner (the `resident_owner` membership, else `units.current_owner_id`), as in
`record_bank_receipt`. A flat with no owner linked gives "Flat 101 has no owner linked yet — invite the owner first".

### 5.4 Verifying

- **UPI / net banking / cash** (member entries): **Verify** / **Reject** as today. The row shows the method's details,
  so the committee can check the bank or ask the person who took the cash.
- **Cheque**: the buttons are **Cleared** and **Bounced** instead.
  - Cleared verifies the payment: receipt, allocation, books. The journal date stays `payment_date`.
  - Bounced needs a reason and becomes `rejected` with "Cheque bounced: <reason>". The member is told. The bill stays
    unpaid, and the reference is free again.
- **Bank statement**: a credit whose narration contains a pending cheque's number with the same amount is matched like
  a UTR. "Verify all matched" clears it.

### 5.5 Late fees follow the payment date

- `run_late_fees` skips a bill when the flat's pending payments dated on or before the bill's due date cover the bill's
  balance. If such a payment is later rejected or bounces, the next nightly run charges the fee as usual (the bill is still
  past due with no fee applied).
- If pending on-time payments cover only part of the balance, a percentage fee is charged on the uncovered part, and a
  flat fee is charged in full.
- **Waiver on verify.** When the committee verifies a payment dated on or before the due date of a bill that already
  carries a late fee (charged before the member reported the payment), the verify dialog offers "Remove the late fee of
  ₹X on bill B-…" (ticked by default). The date is the member's word, so the committee checks it against the bank or
  cheque before keeping it ticked. Waiving reduces the bill's late fee and balance and posts Dr 4100 / Cr 1200 with the
  flat as party (`bill.late_fee_waived`), before the payment is allocated. The amount is stored in `late_fee_waived` and
  the audit log.

### 5.6 Receipt

`/receipt/[id]` shows the method line per method:

- UPI · UTR …
- Net banking · UTR …
- Cheque no. … · <bank> · dated …
- Cash · received by <name>

It also shows "Recorded by the committee" when `entered_as = 'committee'`, and any late fee waived. Members find it under
their payments as today.

### 5.7 Notifications

- A member's new pending payment tells the committee as today. The title names the method (for example "Cheque to
  clear: Flat 101 · ₹5,000").
- Cleared → "Cheque cleared" to the member, with the receipt. Bounced → "Cheque bounced" with the reason.
- A committee-recorded cash payment tells the member "Payment recorded" with the receipt.

### 5.8 "My flat" and "Committee"

- In the committee screens' sidebar, a **My flat** link to `/resident` for a user who holds a flat membership in the
  active society.
- On the resident screen, a **Committee** link back to `/society` for a user with a committee role there.
- No change to login: committee members still land on `/society`.

## 6. Invariants

1. A payment reaches the books only on verification (cash recorded by the committee is verified in the same step).
2. A cheque is never verified before Cleared or a bank-statement match.
3. While pending or verified, no two payments in a society share a reference.
4. Allocation, the receipt number format and the ledger posting are unchanged, except the late fee waiver posted before
   allocation.
5. A late fee is never charged on a bill whose balance is covered by on-time pending payments, and is charged once
   those are rejected.
6. A member writes payments only through `submit_payment` / `withdraw_payment`. The insert policy is gone.
7. A committee member cannot verify, clear, or record-as-verified a payment for a flat they hold (Call 6).

## 7. Constraints

- English-only UI; amounts in ₹ with Indian grouping; dates DD-MM-YYYY on screen.
- Migration `047_payment_details.sql`, re-runnable (`IF NOT EXISTS`, `CREATE OR REPLACE`). Never edit 001–046. Update
  the Gate Lite spec and plan references to 048.
- Existing payments keep working: old rows get `entered_as = 'member'` and nothing else changes.
- DB tests in `tests/db` (PGlite), run one file at a time with `TZ=UTC`. The owner applies 047 in the Supabase SQL
  Editor.

## 8. Calls I made (owner can overrule)

1. UPI and net banking are recorded by the member (or come from the bank statement); the committee's own entry covers
   cash and cheque only.
2. A member's date can go back at most 365 days and never forward.
3. A member can withdraw their own pending payment.
4. Bank-statement matching also covers cheque numbers.
5. Late fee waiver is offered, ticked by default, only when the verified payment's date is on or before that bill's due
   date.
6. A committee member cannot verify, clear or record-as-verified a payment for their own flat; another committee member
   must. A society whose only committee member owns a flat would be stuck (see open question).
7. The cash reference is generated; cheque references are `CHQ <no> <bank>`.

## 9. Left to the builder

- Function signatures, validation messages and the dialog layout, within the rules above.
- How the resident and committee screens share the method-details form.
- Test cases, including: a member's part payment; an overpayment to Advance; a duplicate UTR; a cheque cleared and a
  cheque bounced; a committee cash entry; picking a member's pending entry instead of a duplicate; late fee skipped,
  then charged after a rejection; the waiver posting; the own-flat block; the bank match by cheque number; the receipt
  text per method.

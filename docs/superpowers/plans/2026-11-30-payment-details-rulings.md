# Payment details: rulings, deferred items and owner checks

Companion to `2026-11-30-payment-details.md` (plan) and `../specs/2026-11-30-payment-details-design.md` (spec).

The feature was built subagent-driven on branch `payment-details`. Each task had its own review. Then came a whole-branch review, one fix wave, and a second round the owner asked for. The last re-review came back clean.

Decisions taken during the build were kept in a scratch ledger. This file copies them here.

## Final state (HEAD c19c2b8)

- DB tests: 551 of 553 pass, running all 52 files one at a time.
- The 2 failures are in `saas-billing.test.mjs`. They are date-dependent: on 30 November it computes 2028-02-28 instead of 2028-02-29. They fail the same way without this branch, which does not touch that test or 015.
- Unit tests: 183/183 pass.
- Typecheck is clean.
- `npx eslint .` reports 0 errors.
- `bun run build` succeeds.

## Rulings (in the order made; each ends with what it costs if wrong)

- Ruling P1: record_payment for cash inserts pending then verifies in the same call; the notification trigger is silent on that INSERT (entered_as='committee' AND method='cash') and the UPDATE to verified sends 'Payment recorded' — keeps allocation/receipt in verify_payment only — cost if wrong: one trigger condition.
- Ruling P2: DB tests use payment dates relative to current_date — submit_payment's 365-day window would make fixed dates fail as time passes — cost if wrong: none.
- Ruling P3: payments_select adds can_manage_accounts (not can_keep_books, whose EXECUTE is revoked from authenticated so an RLS policy calling it fails) — same set of people — cost if wrong: none. Later RLS policies do the same; SECURITY DEFINER functions keep can_keep_books.
- Ruling P4: "today" in submit_payment is India's date ((now() AT TIME ZONE 'Asia/Kolkata')::date) as 040–042 — cost if wrong: none.
- Ruling P5: net banking references are upper-cased before storing (brief said "stored as given") — bank match compares upper-case text — cost if wrong: none.
- Ruling P6: committee cash may be recorded only by an active committee member (the person who took the cash); a CA / platform admin gets "Cash is recorded by the committee member who received it" (record_payment checks this before payment_details_check); cheques may be recorded by anyone who keeps the books. Task 8 shows Cash in Record payment only to committee members — cost if wrong: a CA who physically takes cash cannot record it.
- Ruling P7: accepted — billing / bank-reconciliation / ca-workspace-moves tests updated to the widened verifier rule (spec 5.9); committee_member already reads payments via payments_committee_read, so the Accountant test checks verify/record refusal before set_accountant — cost if wrong: none.
- Ruling P8: plan gap I-1 is fixed in Task 2 — set_payment_bank re-created in 047 with the can_keep_books gate and 'Only the committee or the Accountant can verify payments' — spec 5.4 + 5.9 put the bank step inside verify — cost if wrong: none.
- Ruling P9: payment_cover tracks rupees used per bill separately from on-time rupees (give = need − used) — the plan's need − covered let a late payment's room be reused, breaking spec invariant 5 — cost if wrong: none (plan defect fixed).
- Ruling P10: the bill.late_fee_waived journal's event id is the payment (post_journal skips a repeat event type+id, and one bill can be waived by two payments) — cost if wrong: none.
- Ruling P11: accepted — waiver only on bills this payment covers on time; payment_late_fee_waiver returns [] for a non-pending payment; waiver journal dated current_date — cost if wrong: none.
- Ruling P12: in payment_cover a bill the payment is late for takes room balance_due (fee included); a bill it is on time for keeps room need (balance before fee) — matches verify_payment's allocation, spec 5.5 "each rupee counted once" — cost if wrong: none (only fee amounts in rare multi-bill cases).
- Ruling P13 (from re-review out-of-scope): run_late_fees' bill loop gets ORDER BY due_date, bill_date, bill_number so a flat's older bill is charged before the coverage walk reaches its later bill — results must not depend on scan order — carried into Task 4's dispatch (one line + one test) — cost if wrong: none.
- Ruling P14: accepted — p_paid_on DEFAULT NULL added to payment_cover / late_fee_waiver_lines / ledger_post_late_fee_waiver (old signatures dropped); waiver narration notes the bank credit date; match_method allows 'cheque'; a cheque number must stand alone in the bank text (stricter than "appears in", fewer false matches) — cost if wrong: a narration that glues the number to other digits is not auto-matched (suggestion / manual link still work).
- Ruling P15: the payment notification trigger is silent on INSERT when entered_as = 'committee' AND payment_method <> 'cheque' (committee cash and bank-statement receipts are verified in the same call; committee cheques still announce "Cheque to clear") — extends P1 — CARRY to Task 5 — cost if wrong: one trigger condition.
- Ruling P16: accepted — notify_users delivers only to active society members, so a CA with manage_accounts (no membership) gets no inbox row; CAs see pending payments on their screen — cost if wrong: a CA relies on the Payments screen, not a notification.
- Ruling P17: residents cannot read the committee list or names (RLS), so the cash "Handed to" list would be empty and the receipt could not name the receiver. Fix in Task 7: (a) RPC payment_receivers(p_society_id UUID) RETURNS JSONB [{user_id, name, role}] of active committee members, callable by any active member of the society; (b) submit_payment and record_payment store received_by_name = the receiver's profile name when received_by_user_id is set, so the receipt reads the stored name — cost if wrong: none.
- Ruling P18: fix round 1 takes the Important QR regression, the two spec misreadings (extraNote compares with the outstanding total; the pending cheque message is "Cheque received, waiting to clear"), and re-grades Minor 4 to Important by effect — payment_receivers and the stored received_by_name fall back to 'Committee member', never a committee member's email shown to every resident — cost if wrong: none.
- Ruling P19: units_select is re-created in 047 with OR has_professional_permission(society_id,'manage_accounts') — the CA who keeps the books must see flat numbers to verify and record; presets alone would miss existing grants — cost if wrong: a CA with accounts access can read the flat list (number, wing, type), which it already sees in ledgers.
- Ruling P20: re-graded by effect into fix round 1 — M1 the bank choice must be asked on the "Verify this one" path too (a silent default bank posts to the wrong ledger); M4 "My flat" also in the phone More sheet (phone-first app) — cost if wrong: none.
- Ruling P21 (owner delegates: "u decide"): I4 — when a bank path (verify_matched_payments / record_bank_receipt) verifies a UPI or net banking payment whose bank line date is more than 1 day after a bill's due date, and that bill's late fee was skipped (late_fee_applied_at IS NULL, bill past due), the fee is charged in the same step before allocation; cheques are exempt (handover date, owner's decision); one day of grace covers NEFT settling next day — spec anti-goal 2 — cost if wrong: a member who paid on the due date but whose bank credit landed 2+ days later is charged and must ask the committee.
- Ruling P22: fix-wave scope = I1, I2, I3, I4 (P21), M1 cancel_flat_charge vs waiver (re-graded Important: reachable, misstates money), M2 committee cash waiver shown (record_payment returns late_fee_waived and the UI shows it; re-graded: money changed unseen), M3 record_payment drops the current_owner_id fallback to follow 033 (re-graded: an ex-owner could read the receipt). Other minors stay deferred.
- Ruling: N1 (top-up base ignores an on-time payment verified after the charge with no waiver → over-charge, e.g. ₹60) and N2 (bank paths count no pending cover, so a bill covered by an on-time cheque cleared via the statement keeps the full fee → over-charge, e.g. ₹100) are real and load-bearing; no second fix wave under the process — surfaced to the owner at finish with a recommendation to fix both before merge (N2: pass the flat's pending cheques as cover in late_fee_by_bank_date; N1: subtract an on-time verified payment's cover from late_fee_charged_on and top up as fee(max(base+rejected,0)) − fee charged; one regression test each) — cost if shipped unfixed: rare over-charges of members' late fees, which the committee would have to correct by hand.
- Ruling P23: N1's cover adjustment applies only when the waiver is on; a refused waiver means the committee doubted the date, so a later bounce charges the fee on those rupees — cost if wrong: a refused waiver followed by a bounce charges the fee on rupees that were in fact on time.
- Ruling P24: the two saas-billing.test.mjs failures (2028-02-29 vs 2028-02-28 month arithmetic, fails on 30 Nov) are pre-existing and untouched by this branch (no diff in saas-billing test or 015) — reported to the owner as a separate fix — cost if wrong: none for this branch.
- Ruling P25: the out-of-scope over-waiver (an on-time payment verified after a late one is waived too much, e.g. fee 0 where 100 is right) stays deferred — it is the Task 3 deferred minor, pre-dates the fix rounds, favours the member, and on the manual path the committee sees the amount before ticking — cost if wrong: a society loses a late fee in that order of events until a follow-up.

## For the owner, before members use it

1. Apply `047_payment_details.sql` in the Supabase SQL Editor.
   - It drops the members' direct insert into `payments` and adds columns.
   - Deploy only after 047 is live: the new member screen calls `submit_payment`, and the old direct insert is refused.
2. Check these in the browser once 047 is live:
   - a member records UPI, cheque and cash;
   - the treasurer records cash;
   - a cheque is Cleared and Bounced;
   - a late fee is waived on verify;
   - the Accountant verifies;
   - a CA's Payments tab shows flat numbers;
   - the My flat and Committee links work.
3. Fix the date-dependent `saas-billing` test separately.

## Deferred minors (not fixed)

- malformed cheque_date / received_by_user_id / huge amount give raw cast or overflow errors
- entered_by backfill never exercised by a test (pre-047 row inserted after 047)
- some message assertions loose (/bank/i, /cheque date/i, /committee/, /bill/)
- a re-run of 047 sets entered_by on later bank-receipt rows to the owner (Task 4 sets entered_by there)
- "on the committee" role list written twice (record_payment and payment_details_check); is_society_admin redundant beside the EXISTS — a small helper would keep them in step
- Accountant RLS test passes through payments_committee_read, so it does not prove the can_manage_accounts branch for an Accountant (CA test does)
- no test that a non-cheque rejection leaves no payment_allocations row
- a late payment verified between the fee and an on-time payment makes the waiver larger than the nightly run would have charged (e.g. 268.50 waived vs 100 charged) — rare; the committee sees the amount before ticking
- cancel_flat_charge (043) reverses the full late fee journal but not a waiver — likely unreachable because a waived bill has amount_paid > 0, which cancel refuses
- the bill's "Late payment charge" item keeps the original fee after a waiver (views skip it)
- my_flat_statement links bill.% lines by reference_event_id = bill id; under P10 the waiver line has no bill link
- payment_late_fee_waiver on a missing payment says "Only the committee or the Accountant…" instead of "Payment not found"
- the waiver offer's jsonb_agg has no ORDER BY
- the need expression is written three times
- untested — payment aimed at the later bill; one payment waiving two bills; no-pending-payment flat parity with 010 beyond one case
- waiver journal dated by server date (UTC) — previous day between 00:00 and 05:30 IST (as cancel_bill)
- the bank-date waiver narration ("credited in the bank on …") is never asserted
- untested cheque-match edges — credit before payment_date; cheque already set to another bank ledger; UTR match winning over a cheque match on one line
- record_bank_receipt's bank-date waiver only tested in a late case
- payment_cover's p_paid_on overrides every payment in the array (fine for today's single-payment callers; needs a header note)
- a narration printing the cheque number without leading zeros ("CHQ 4512" vs 004512) is not auto-matched (falls back to suggestion)
- a cheque rejected with empty notes gives body '' rather than NULL
- no test for a CA verifier (P16 accepts no inbox row)
- cheque date compared untrimmed in paymentFormProblem (trimmed when sent)
- methodLine renders "dated " for a cheque with no cheque_date (legacy rows only)
- amount field accepts '1e3' / '0x10' via Number()
- WhatsApp receipt text says "UTR" for cheque and cash (use methodLine)
- "Handed to" shows raw role keys ("society admin") — needs a role label map
- payment_receivers errors are dropped silently in the dialog
- ReceiptPage fetches received_by_user_id but no longer uses it
- stale "installable app" comment now above the Committee link
- no nameless-recorder test for record_payment's stored name
- approve() does not set busyId during the waiver lookup (double tap → second verify fails with a banner)
- no receipt email (notify('receipt')) after committee-recorded cash
- Payments copy still says UTR/UPI for cheque and cash (header, empty state, reject prompt, reject toast)
- waiver tick-box joins several bills with "; "
- proUnits effect suppresses exhaustive-deps and ignores permission changes
- a stale comment now sits above bankSelect instead of approve
- a bounce after a bank match leaves the line reconciled to a rejected payment
- a post-dated cheque deposited 15+ days after handover is never auto-matched (window could start at greatest(payment_date, cheque_date))
- "Cash from Flat …" also goes to a read-only committee member who cannot verify
- receipt email shows the internal reference (CHQ …/CASH-…); api/notify returns 403 for the Accountant/CA
- possible deadlock between payment_verify (bills locked without ORDER BY) and the nightly run at 00:30 IST (pre-existing pattern)
- a member with nothing due cannot record an advance from the resident screen
- legacy (pre-047) cheque rows print "Cheque no. null · null · dated"
- (e) bank paths charge a late fee without reporting it (add late_fee_charged to verify_matched_payments / record_bank_receipt results and show it)
- N3 a held UPI credited 2+ days late escapes the fee for its rupees on a part cover
- N4 possible deadlock on the first payment of a bank-path run vs a concurrent verify_payment (rolls back, retry)
- the dialog waiver formula uses the post-allocation balance, so a late payment allocated first then an on-time one can waive the late rupees' fee too
- a top-up uses the current late-fee rate; run_late_fees' marked_overdue misses re-opened bills
- a late-fee settings change while a hold is open re-prices the original charge in the top-up (current rate on the whole base less the fee already charged)
- cheques cleared through the bank statement get waiver / N1 adjustment by the bank date (spec 5.4) while P21 dates cheques by handover

# Statement flat code: rulings, deferred items and owner checks

Companion to `2026-11-30-statement-flat-code.md` (plan) and `../specs/2026-11-30-statement-flat-code-design.md` (spec).
Built subagent-driven on branch `statement-flat-code`. Each task had its own review, then one whole-branch review, one fix wave, and a re-review that came back clean.

Final state (HEAD d2a9aa4):

- DB tests: 598/598, all 54 files run one at a time.
- Unit tests: 188/188.
- Typecheck clean, `npx eslint .` 0 errors, `bun run build` OK.

## Rulings (in the order made; each ends with what it costs if wrong)

- Ruling S3: trg_unit_pay_code becomes SECURITY DEFINER (SET search_path = public) and both new_pay_code and trg_unit_pay_code are revoked from PUBLIC, anon, authenticated — repo convention for internal helpers; the trigger then works for any inserting role — cost if wrong: none.
- Ruling S4: accepted deviations — flat-code payment_number hashes 'flat_code:'||line id; only an exact 12-digit run counts as the UTR; statement_payment returns NULL on any unique violation — cost if wrong: none.
- Ruling S5 (anti-goal "same money counted twice"): before creating a code-match payment, if the flat already has a pending payment of the same amount dated within 3 days of the line that no bank line links to, link the line to that payment instead (match_method 'flat_code'); the name step suggests that payment (suggested_kind 'payment') instead of the flat — a member's mistyped-UTR entry is then joined, not doubled — cost if wrong: a coincidental same-amount entry by the same flat is linked to the credit (still the same flat and amount).
- Ruling S6: unlink_bank_line (from 017) refuses a 'flat_code' line whose payment was created by statement_payment, with the same message as 'recorded' lines; a line linked to an existing member payment (S5) may still be unlinked — cost if wrong: none.
- Ruling S7: chance code matches across word breaks (narration normalised to letters+digits) are accepted, as the spec designs — cost if wrong: a rare wrong-flat match, still a click from verification.
- Ruling S8: accepted — with two or more candidate pending payments the code/name steps do nothing and the line falls through; flat_open_payments leaves out cash (047: cash never comes through the bank); it does not check the bank ledger — cost if wrong: an ambiguous case needs a manual link.
- Ruling S9: flat_open_payments also returns the flat's verified, non-cash, unlinked entries of the same amount within 3 days (linking a verified entry is safe: verify_matched_payments touches only pending ones) — amends S5 — cost if wrong: none.
- Ruling S10: confirm_bank_suggestion's 'flat' branch re-checks flat_open_payments at confirm time: one entry → link the line to it; more than one → refuse 'This flat has more than one payment of this amount; link the right one by hand'; none → record_bank_receipt as before — cost if wrong: none.
- Ruling S11: unlink_bank_line allows unlinking a statement-made flat_code line once its payment is rejected — so a wrong-flat match can be rejected, unlinked and re-matched — amends S6 — cost if wrong: none.
- Ruling S12 (Minor 1 re-graded by effect): once the code step identified a flat (even if it then made nothing), the name step is skipped for that line — avoids suggesting a different flat and the raw UTR error on confirm — cost if wrong: a line whose code flat is ambiguous gets only the same-amount suggestion.
- Ruling S13: flat_open_payments gets the UTR step's ledger condition: p.bank_ledger_id = the line's bank ledger, OR (pending AND bank_ledger_id IS NULL) — amends S8 — cost if wrong: none.
- Ruling S14: accepted — the guard skips a statement payment whose reference equals the member's reference, so the same UTR still gets "already been submitted" from the unique index (brief test 3) — cost if wrong: none.
- Ruling S15: the spec's "Suggested: Flat T-101 (name)" means the suggestion's reason, not the owner's name — the label should read "Suggested: Flat T-101 (name match)"; the bank line already shows the sender's name from the narration — carried to the review — cost if wrong: one label.
- Ruling S16 (owner delegates "u decide"; tightens spec call 3): a name match needs at least two name words of 3+ letters; the name step is skipped when the same-amount query finds exactly one candidate entry belonging to a different flat (that suggestion stands); the flat-suggestion button reads "Record & verify for Flat <no> (name match)" — cost if wrong: one-word-name members are never name-suggested.
- Ruling S17: the code step does not auto-create when the flat has an active (pending or verified) payment of the same amount within 3 days that is linked to another bank line or booked under another bank ledger; the line falls through to the suggestions — cost if wrong: a rare missed auto-match, handled by hand.
- Ruling S18: fix-wave scope = I1 (S16), I2 (S17), M1 (button label, in S16), M2 hide Unlink where it always fails, M3 guard limited to upi/neft_rtgs, M4 flat_open_payments leaves out cheques, M7 CHECK on pay_code format, M8 friendly error when confirming a name suggestion whose UTR is held, plus tests: S11 re-import after reject+unlink, guard not firing for a member-entered statement-linked payment, duplicate overlapping import.
- Ruling S19: M5 (two-pass UTR/cheque before code) and M6 (a 12-digit account number taken as the UTR, inherited from 047) stay deferred — restructuring match_bank_lines this late risks the paths already reviewed; both fall back to manual handling — cost if wrong: an occasional stuck line or wrong reference the committee links by hand.

## For the owner, before members use it

1. Apply `048_statement_flat_code.sql` in the Supabase SQL Editor (needs 047 already live).
   - It gives every flat a pay code.
   - It changes bank statement matching and `submit_payment`.
2. Deploy after 048 is live. The new app reads `units.pay_code` and the new match labels.
3. Check with a real society statement whether the bank's narration shows the UPI note. If it does not, flat-code matching cannot work; name suggestions and UTR matching still do.

## Deferred minors (not fixed)

- backfill is a row-by-row loop; an upsert of an existing flat computes and discards a code; transfer test's n>=2 check is weak; no test for retry exhaustion or a concurrent collision
- an unlinked S5 line relinks to the same member entry on the next import (as 047's UTR block)
- a single-word member name matches widely (still only a suggestion, one flat only)
- name matching scales with lines × members (fine at society scale)
- tests share state across tests; no test re-imports the same file
- no test re-imports a line after S11 reject+unlink to prove the unique_violation fall-through
- a member payment booked under the wrong bank plus a code credit in the right bank gives a second (pending) statement payment; the committee sorts it out before Verify all matched
- the flat_open_payments header comment edit is slightly garbled
- the "different amount or 4+ days" test assumes the statement payment is dated today and depends on test 1
- no test that a member-entered, statement-linked payment (S5/S9) does not trigger the guard
- the guard also counts a committee-keyed entry that was later linked to a bank line
- flat suggestion lookup is an inline IIFE with a linear find; a 'flat' suggestion is hidden until units load
- M5 lines processed in date order with all steps per line — an earlier coded line can take a later line's member entry (S5)
- M6 a 12-digit account number in the narration is taken as the UTR (inherited from 047, now automatic)
- after M4 a name suggestion can beat the flat's own pending cheque (missed cheque number) and "Record & verify" makes a second claim; needs a click (same gap already existed for cheques 4–15 days back)
- "Record & verify" label shown to a user who can manage but not verify (record_bank_receipt then leaves the payment pending)
- a name-only credit imported twice in two formats gives two 'flat' suggestions; confirming both makes two payments (two clicks; pre-existing)
- a wrongly coded line, once rejected and unlinked, is never auto-matched again (manual link)

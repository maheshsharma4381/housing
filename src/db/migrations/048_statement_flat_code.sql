-- ============================================================================
-- 048 STATEMENT FLAT CODE: every flat has a permanent pay code
--   A member pays by UPI or net banking and the bank statement shows only a
--   narration. A short code, put in the payment note, lets the statement import
--   find the flat that paid.
--   1. units.pay_code: SV + 4 safe characters, unique in the society, never
--      changes (a flat transfer or owner change keeps it); the bill shows it
--   2. The statement match: a credit whose narration carries exactly one flat's
--      code becomes a pending payment for that flat ('flat_code'); else a sender
--      name that fits exactly one flat is suggested ('flat'). The UTR and cheque
--      matches still come first.
-- ============================================================================

-- ============================================================================
-- 1. THE PAY CODE ON EVERY FLAT
-- ============================================================================
ALTER TABLE units ADD COLUMN IF NOT EXISTS pay_code VARCHAR(6);

-- A code not yet used in the society: SV + 4 characters from an alphabet without 0, O, 1, I
CREATE OR REPLACE FUNCTION public.new_pay_code(p_society_id UUID)
RETURNS TEXT AS $$
DECLARE
    v_alphabet CONSTANT TEXT := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    v_code TEXT;
    v_try INT := 0;
BEGIN
    LOOP
        v_code := 'SV';
        FOR i IN 1..4 LOOP
            v_code := v_code || substr(v_alphabet, 1 + floor(random() * length(v_alphabet))::int, 1);
        END LOOP;
        IF NOT EXISTS (SELECT 1 FROM units WHERE society_id = p_society_id AND pay_code = v_code) THEN
            RETURN v_code;
        END IF;
        v_try := v_try + 1;
        IF v_try >= 200 THEN
            RAISE EXCEPTION 'Could not make a pay code';
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.trg_unit_pay_code()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.pay_code IS NULL THEN
            NEW.pay_code := new_pay_code(NEW.society_id);
        END IF;
    ELSIF OLD.pay_code IS NOT NULL AND NEW.pay_code IS DISTINCT FROM OLD.pay_code THEN
        RAISE EXCEPTION 'A flat''s pay code never changes';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_unit_pay_code ON units;
CREATE TRIGGER trg_unit_pay_code
    BEFORE INSERT OR UPDATE OF pay_code ON units
    FOR EACH ROW EXECUTE FUNCTION public.trg_unit_pay_code();

-- Every existing flat gets one (a flat that has one keeps it)
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN SELECT id, society_id FROM units WHERE pay_code IS NULL ORDER BY created_at, id LOOP
        UPDATE units SET pay_code = new_pay_code(r.society_id) WHERE id = r.id;
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_units_pay_code ON units (society_id, pay_code);

-- M7: only a code of the right form can be stored, even by a direct insert (the codes made above already fit)
ALTER TABLE units DROP CONSTRAINT IF EXISTS units_pay_code_format;
ALTER TABLE units ADD CONSTRAINT units_pay_code_format CHECK (pay_code ~ '^SV[2-9A-HJ-NP-Z]{4}$');

REVOKE ALL ON FUNCTION public.new_pay_code(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_unit_pay_code() FROM PUBLIC, anon, authenticated;

-- from 038_loose_ends.sql; + the flat's pay code (048)
CREATE OR REPLACE FUNCTION public.bill_document(p_bill_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_b bills%ROWTYPE;
    v_soc societies%ROWTYPE;
    v_set society_settings%ROWTYPE;
    v_unit RECORD;
    v_cycle billing_cycles%ROWTYPE;
    v_bank RECORD;
    v_name TEXT;
    v_arrears NUMERIC;
    v_advance NUMERIC;
BEGIN
    SELECT * INTO v_b FROM bills WHERE id = p_bill_id;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_committee_viewer(v_b.society_id) OR v_b.user_id = auth.uid()
                         OR has_professional_permission(v_b.society_id, 'view_bills')) THEN
        RAISE EXCEPTION 'Bill not found';
    END IF;
    SELECT * INTO v_soc FROM societies WHERE id = v_b.society_id;
    SELECT * INTO v_set FROM society_settings WHERE society_id = v_b.society_id;
    SELECT u.unit_number, u.carpet_area_sqft, u.pay_code, w.name AS wing INTO v_unit FROM units u LEFT JOIN wings w ON w.id = u.wing_id WHERE u.id = v_b.unit_id;
    SELECT * INTO v_cycle FROM billing_cycles WHERE id = v_b.cycle_id;
    -- the account on the ledger the CA chose to receive into (spec 7.1), else the primary one (038)
    SELECT bank_name, account_number, ifsc_code, branch_name INTO v_bank FROM bank_accounts
    WHERE society_id = v_b.society_id
    ORDER BY (ledger_id = default_bank_ledger(v_b.society_id, 'receipt')) DESC, is_primary DESC, created_at LIMIT 1;
    SELECT coalesce(
        (SELECT full_name FROM profiles WHERE id = v_b.user_id),
        (SELECT p.full_name FROM society_memberships m JOIN profiles p ON p.id = m.user_id
         WHERE m.unit_id = v_b.unit_id AND m.role = 'resident_owner' AND m.is_active ORDER BY m.created_at LIMIT 1),
        (SELECT owner_name FROM unit_owner_contacts WHERE unit_id = v_b.unit_id)) INTO v_name;
    -- Earlier bills of the flat still unpaid
    SELECT coalesce(sum(balance_due), 0) INTO v_arrears FROM bills
    WHERE unit_id = v_b.unit_id AND id <> v_b.id AND balance_due > 0 AND status IN ('issued', 'partially_paid', 'overdue')
      AND (due_date < v_b.due_date OR (due_date = v_b.due_date AND created_at < v_b.created_at));
    -- Money received for the flat and not yet set against a bill (as flat_balance)
    v_advance := (SELECT coalesce(sum(p.amount - coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id = p.id), 0)), 0)
                  FROM payments p WHERE p.unit_id = v_b.unit_id AND p.status = 'verified')
               + (SELECT coalesce(sum(o.remaining), 0) FROM opening_advances o WHERE o.unit_id = v_b.unit_id);

    RETURN jsonb_build_object(
        'society', jsonb_build_object(
            'name', v_soc.name, 'registration_number', v_soc.registration_number,
            'address', concat_ws(', ', nullif(v_soc.address_line1, ''), nullif(v_soc.address_line2, ''), v_soc.city, v_soc.state, v_soc.pincode),
            'upi_id', v_set.upi_id, 'payee_name', coalesce(v_set.upi_payee_name, v_soc.name),
            'bank', CASE WHEN v_bank.bank_name IS NULL THEN NULL ELSE jsonb_build_object(
                'bank_name', v_bank.bank_name, 'account_number', v_bank.account_number, 'ifsc', v_bank.ifsc_code, 'branch', v_bank.branch_name) END),
        'flat', jsonb_build_object('number', v_unit.unit_number, 'wing', v_unit.wing, 'area', v_unit.carpet_area_sqft, 'pay_code', v_unit.pay_code),
        'member_name', v_name,
        'bill', jsonb_build_object(
            'id', v_b.id, 'number', v_b.bill_number, 'bill_date', v_b.bill_date, 'due_date', v_b.due_date,
            'period', v_cycle.cycle_name, 'period_start', v_cycle.period_start, 'period_end', v_cycle.period_end,
            'status', v_b.status,
            -- the late fee is shown once, as its own line (run_late_fees also adds it as an item)
            'items', coalesce((SELECT jsonb_agg(jsonb_build_object('description', i.description, 'quantity', i.quantity, 'rate', i.unit_rate,
                                                                   'amount', i.amount, 'tax', i.tax_amount, 'total', i.total_item_amount)
                                                ORDER BY r.created_at NULLS LAST, i.description)
                               FROM bill_items i LEFT JOIN billing_rules r ON r.id = i.rule_id
                               WHERE i.bill_id = v_b.id AND NOT (i.rule_id IS NULL AND i.description = 'Late payment charge')), '[]'::jsonb),
            'subtotal', v_b.subtotal_amount, 'tax', v_b.tax_amount, 'late_fee', v_b.interest_or_late_fee,
            'total', v_b.total_amount, 'paid', v_b.amount_paid, 'balance', v_b.balance_due),
        'arrears', v_arrears,
        'advance', v_advance,
        'payable', greatest(v_b.balance_due + v_arrears - v_advance, 0),
        'late_fee_rule', CASE v_set.late_fee_type
            WHEN 'flat' THEN inr_text(v_set.late_fee_amount) || ' after the due date'
            WHEN 'percentage' THEN trim_scale(v_set.late_fee_amount)::text || '% of the bill after the due date'
            ELSE NULL END
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 2. THE STATEMENT MATCH: by the flat's pay code, then by the sender's name
--    After the UTR and cheque matches, before the same-amount suggestion:
--      a. exactly one flat's code in the narration (letters and digits only, so
--         "SV 7K3Q", "SV-7K3Q" and "UPISV7K3QFLAT" all count) -> a pending UPI
--         payment for that flat, linked to the line ('flat_code'); "Verify all
--         matched" verifies it with the bank line's date
--      b. else exactly one flat whose active owner or tenant has every word of
--         3 or more letters of their name in the narration (at least two such
--         words, S16) -> suggested ('flat'); confirming it records the payment
--         for that flat (record_bank_receipt)
--    Two codes, or a name shared by two flats, never match or suggest.
--    S16: exactly one same-amount entry of another flat outranks a name.
--    S17: a code makes no payment when the flat's money of this amount is
--    already taken by another line or booked under another bank.
--    S5/S9: the flat's own pending or verified entry of the same amount (within
--    3 days, not linked) comes first: the code links it, the name suggests it,
--    confirming a flat suggestion links it (S10); nothing new is made.
--    S6/S11: a line whose payment the statement made cannot be unlinked until
--    that payment is rejected.
--    S12: a line whose code named a flat never gets a name suggestion.
-- ============================================================================

-- 017 allows 'payment', 'vendor_payment'; + 'flat'
ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS bank_transactions_suggested_kind_check;
ALTER TABLE bank_transactions ADD CONSTRAINT bank_transactions_suggested_kind_check
    CHECK (suggested_kind IN ('payment', 'vendor_payment', 'flat'));

-- 047 allows 'utr', 'reference', 'amount_date', 'manual', 'recorded', 'cheque'; + 'flat_code'
ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS bank_transactions_match_method_check;
ALTER TABLE bank_transactions ADD CONSTRAINT bank_transactions_match_method_check
    CHECK (match_method IN ('utr', 'reference', 'amount_date', 'manual', 'recorded', 'cheque', 'flat_code'));

-- The flats whose pay code appears in the text, once upper-cased and cut to letters and digits
CREATE OR REPLACE FUNCTION public.flats_by_code(p_society_id UUID, p_text TEXT)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(u.id ORDER BY u.id), '{}')
    FROM units u
    WHERE u.society_id = p_society_id AND u.pay_code IS NOT NULL
      AND position(u.pay_code IN regexp_replace(upper(coalesce(p_text, '')), '[^A-Z0-9]', '', 'g')) > 0
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The flats with an active owner or tenant whose name has every word of 3 or more letters present as a whole word
-- in the text. S16: the name needs at least two such words, so a one-word name ("Sunita") or a name with no such word
-- ("Om") never matches.
CREATE OR REPLACE FUNCTION public.flats_by_name(p_society_id UUID, p_text TEXT)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(DISTINCT m.unit_id), '{}')
    FROM society_memberships m
    JOIN units u ON u.id = m.unit_id AND u.society_id = p_society_id
    JOIN profiles pr ON pr.id = m.user_id
    WHERE m.society_id = p_society_id AND m.is_active AND m.role IN ('resident_owner', 'resident_tenant')
      AND (SELECT count(*) FROM regexp_split_to_table(upper(coalesce(pr.full_name, '')), '[^A-Z]+') w WHERE length(w) >= 3) >= 2
      AND NOT EXISTS (
          SELECT 1 FROM regexp_split_to_table(upper(coalesce(pr.full_name, '')), '[^A-Z]+') w
          WHERE length(w) >= 3 AND upper(coalesce(p_text, '')) !~ ('(^|[^A-Z])' || w || '([^A-Z]|$)'))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- A pending payment for the flat from a statement credit, entered as the committee by the importer. NULL when the
-- line's 12-digit UTR is already held by an active payment (a member typed it for another amount): the line then
-- falls through to the suggestions instead of aborting the import.
CREATE OR REPLACE FUNCTION public.statement_payment(p_line bank_transactions, p_unit_id UUID)
RETURNS UUID AS $$
DECLARE
    v_owner UUID;
    v_utr TEXT;
    v_id UUID;
BEGIN
    -- a run of exactly 12 digits (not part of a longer number, such as an account number)
    v_utr := substring(bank_line_text(p_line) FROM '(?:^|[^0-9])([0-9]{12})(?:[^0-9]|$)');
    IF v_utr IS NOT NULL AND EXISTS (
        SELECT 1 FROM payments WHERE society_id = p_line.society_id AND transaction_reference_utr = v_utr
          AND status IN ('pending_verification', 'verified')) THEN
        RETURN NULL;
    END IF;
    -- as record_bank_receipt: nobody joined yet means no payer yet; the owner who joins takes the payment
    SELECT m.user_id INTO v_owner FROM society_memberships m
    WHERE m.society_id = p_line.society_id AND m.unit_id = p_unit_id AND m.role = 'resident_owner' AND m.is_active
    ORDER BY m.created_at LIMIT 1;

    BEGIN
        INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method, transaction_reference_utr,
                              payment_date, status, bank_account_id, entered_by, entered_as)
        VALUES (p_line.society_id, p_unit_id, v_owner,
                'BNK-' || to_char(p_line.transaction_date, 'YYYYMMDD') || '-' || left(md5('flat_code:' || p_line.id::text), 6),
                p_line.amount, 'upi', coalesce(v_utr, 'BANK-' || left(p_line.id::text, 8)),
                p_line.transaction_date, 'pending_verification', p_line.bank_account_id, auth.uid(), 'committee')
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        -- the number is already taken: the line's earlier statement payment was rejected and the line unlinked (S11),
        -- so it is matched again; the line falls through instead of aborting the import
        RETURN NULL;
    END;
    RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public;

-- S5: the flat's own entries this credit could be: pending, or verified (S9: the committee verified a mistyped UTR from
-- its bank app), the same amount, dated within 3 days of the line, not linked to any line. Cash never comes through the
-- bank (047, I3), so a cash entry is never one of them; nor is a cheque (M4), which its own deposit line matches by
-- number. Linking a verified entry is safe: verify_matched_payments touches only pending ones. S13: an entry booked
-- under another bank is not this bank's credit.
CREATE OR REPLACE FUNCTION public.flat_open_payments(p_unit_id UUID, p_line bank_transactions)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(p.id ORDER BY p.payment_date, p.created_at), '{}')
    FROM payments p
    WHERE p.society_id = p_line.society_id AND p.unit_id = p_unit_id AND p.status IN ('pending_verification', 'verified')
      AND p.payment_method NOT IN ('cash', 'cheque')
      -- S13: as the UTR match, only an entry in the books under the line's own bank (or pending, with no bank yet)
      AND (p.bank_ledger_id = (SELECT ledger_id FROM bank_accounts WHERE id = p_line.bank_account_id)
           OR (p.status = 'pending_verification' AND p.bank_ledger_id IS NULL))
      AND abs(p.amount - p_line.amount) < 0.01
      AND abs(p.payment_date - p_line.transaction_date) <= 3
      AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- from 047_payment_details.sql; + after the UTR and cheque matches, a credit with exactly one flat's pay code links
-- that flat's own pending entry of the same amount (S5), else becomes a pending payment for the flat ('flat_code');
-- else a sender name fitting exactly one flat suggests that entry, else the flat ('flat'). A line whose code named a flat
-- never gets a name suggestion (S12). S16: one same-amount entry of another flat outranks the name. S17: no new payment
-- when the flat's money of this amount is already on another line or under another bank.
CREATE OR REPLACE FUNCTION public.match_bank_lines(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    r bank_transactions%ROWTYPE;
    v_text TEXT;
    v_id UUID;
    v_n INT;
    v_matched INT := 0;
    v_suggested INT := 0;
    v_ledger UUID;
    v_units UUID[];
    v_pending UUID[];
    v_code_flat BOOLEAN;
    v_near UUID;
BEGIN
    FOR r IN SELECT * FROM bank_transactions WHERE society_id = p_society_id AND match_kind IS NULL ORDER BY transaction_date LOOP
        v_text := bank_line_text(r);
        SELECT ledger_id INTO v_ledger FROM bank_accounts WHERE id = r.bank_account_id;
        v_id := NULL;

        IF r.type = 'credit' THEN
            -- Resident payment whose UTR appears in the narration
            SELECT p.id INTO v_id FROM payments p
            WHERE p.society_id = p_society_id AND p.status IN ('pending_verification', 'verified') AND p.payment_method <> 'cash'
              AND (p.bank_ledger_id = v_ledger OR (p.status = 'pending_verification' AND p.bank_ledger_id IS NULL))
              AND abs(p.amount - r.amount) < 0.01 AND length(p.transaction_reference_utr) >= 6
              AND position(upper(p.transaction_reference_utr) IN v_text) > 0
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id)
            ORDER BY p.payment_date LIMIT 1;
            IF v_id IS NOT NULL THEN
                UPDATE bank_transactions SET match_kind = 'payment', match_method = 'utr', reconciled_payment_id = v_id,
                       is_reconciled = true, matched_at = timezone('utc'::text, now()), suggested_kind = NULL, suggested_id = NULL
                WHERE id = r.id;
                v_matched := v_matched + 1;
                CONTINUE;
            END IF;
            -- 047: a pending cheque whose number appears in the narration (not inside a longer number), same amount,
            -- credited from its payment date up to 15 days later
            SELECT p.id INTO v_id FROM payments p
            WHERE p.society_id = p_society_id AND p.status = 'pending_verification' AND p.payment_method = 'cheque'
              AND (p.bank_ledger_id = v_ledger OR p.bank_ledger_id IS NULL)
              AND p.cheque_number IS NOT NULL
              AND abs(p.amount - r.amount) < 0.01
              AND r.transaction_date BETWEEN p.payment_date AND p.payment_date + 15
              AND v_text ~ ('(^|[^0-9])' || p.cheque_number || '([^0-9]|$)')
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id)
            ORDER BY p.payment_date, p.created_at LIMIT 1;
            IF v_id IS NOT NULL THEN
                UPDATE bank_transactions SET match_kind = 'payment', match_method = 'cheque', reconciled_payment_id = v_id,
                       is_reconciled = true, matched_at = timezone('utc'::text, now()), suggested_kind = NULL, suggested_id = NULL
                WHERE id = r.id;
                v_matched := v_matched + 1;
                CONTINUE;
            END IF;
            -- 048: exactly one flat's pay code in the narration -> the flat's own pending entry of the same amount if it
            -- has exactly one (S5: never the same money twice), else a new pending payment for the flat; linked here
            v_units := flats_by_code(p_society_id, v_text);
            v_code_flat := cardinality(v_units) = 1;
            IF v_code_flat THEN
                v_pending := flat_open_payments(v_units[1], r);
                IF cardinality(v_pending) = 1 THEN
                    v_id := v_pending[1];
                ELSIF cardinality(v_pending) = 0 AND NOT EXISTS (
                    -- S17: the flat's money of this amount may already be in the books: an entry of the same amount
                    -- within 3 days that another line already took (the same credit in a second export of the
                    -- statement), or that is booked under another bank. Then nothing is made; the committee decides.
                    -- (Cash never comes through the bank, so a cash entry never stops it.)
                    SELECT 1 FROM payments p
                    WHERE p.society_id = p_society_id AND p.unit_id = v_units[1]
                      AND p.status IN ('pending_verification', 'verified') AND p.payment_method <> 'cash'
                      AND abs(p.amount - r.amount) < 0.01
                      AND abs(p.payment_date - r.transaction_date) <= 3
                      AND (EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id AND b.id <> r.id)
                           OR (p.bank_ledger_id IS NOT NULL AND p.bank_ledger_id IS DISTINCT FROM v_ledger))) THEN
                    v_id := statement_payment(r, v_units[1]);
                ELSE
                    v_id := NULL; -- two or more entries could be this credit, or S17: leave it to the committee
                END IF;
                IF v_id IS NOT NULL THEN
                    UPDATE bank_transactions SET match_kind = 'payment', match_method = 'flat_code', reconciled_payment_id = v_id,
                           is_reconciled = true, matched_at = timezone('utc'::text, now()), suggested_kind = NULL, suggested_id = NULL
                    WHERE id = r.id;
                    v_matched := v_matched + 1;
                    CONTINUE;
                END IF;
            END IF;
            -- The same-amount candidates (used below, and by S16 before the name)
            SELECT count(*), min(p.id::text)::uuid INTO v_n, v_near FROM payments p
            WHERE p.society_id = p_society_id AND p.status IN ('pending_verification', 'verified') AND p.payment_method <> 'cash'
              AND (p.bank_ledger_id = v_ledger OR (p.status = 'pending_verification' AND p.bank_ledger_id IS NULL))
              AND abs(p.amount - r.amount) < 0.01
              AND CASE WHEN p.payment_method = 'cheque' THEN r.transaction_date BETWEEN p.payment_date AND p.payment_date + 15
                       ELSE abs(p.payment_date - r.transaction_date) <= 3 END
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id);
            -- 048: else the sender's name fits exactly one flat -> suggest the flat's own pending entry of the same
            -- amount if it has exactly one (S5), else the flat if it has none
            -- (S12: not when the code named a flat; such a line goes to the same-amount suggestion)
            v_units := CASE WHEN v_code_flat THEN '{}'::uuid[] ELSE flats_by_name(p_society_id, v_text) END;
            -- S16: exactly one same-amount entry, of another flat, outranks the name: that suggestion stands
            IF cardinality(v_units) = 1 AND v_n = 1
               AND (SELECT p.unit_id FROM payments p WHERE p.id = v_near) IS DISTINCT FROM v_units[1] THEN
                v_units := '{}'::uuid[];
            END IF;
            IF cardinality(v_units) = 1 THEN
                v_pending := flat_open_payments(v_units[1], r);
                IF cardinality(v_pending) = 1 THEN
                    UPDATE bank_transactions SET suggested_kind = 'payment', suggested_id = v_pending[1] WHERE id = r.id;
                    v_suggested := v_suggested + 1;
                    CONTINUE;
                ELSIF cardinality(v_pending) = 0 THEN
                    UPDATE bank_transactions SET suggested_kind = 'flat', suggested_id = v_units[1] WHERE id = r.id;
                    v_suggested := v_suggested + 1;
                    CONTINUE;
                END IF;
            END IF;
            -- Otherwise: one payment of the same amount within 3 days (a cheque: up to 15 days after its date) -> suggestion
            -- (the query is run above, before the name)
            IF v_n = 1 THEN
                UPDATE bank_transactions SET suggested_kind = 'payment', suggested_id = v_near WHERE id = r.id;
                v_suggested := v_suggested + 1;
            END IF;
        ELSE
            -- Vendor payment whose UTR / cheque reference appears in the narration
            SELECT vp.id INTO v_id FROM vendor_payments vp
            WHERE vp.society_id = p_society_id AND vp.status = 'recorded' AND vp.bank_ledger_id = v_ledger AND abs(vp.amount - r.amount) < 0.01
              AND length(coalesce(vp.reference, '')) >= 6 AND position(upper(vp.reference) IN v_text) > 0
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_vendor_payment_id = vp.id)
            ORDER BY vp.paid_on LIMIT 1;
            IF v_id IS NOT NULL THEN
                UPDATE bank_transactions SET match_kind = 'vendor_payment', match_method = 'reference', reconciled_vendor_payment_id = v_id,
                       is_reconciled = true, matched_at = timezone('utc'::text, now()), suggested_kind = NULL, suggested_id = NULL
                WHERE id = r.id;
                v_matched := v_matched + 1;
                CONTINUE;
            END IF;
            -- TDS deposit: same amount, near the date, narration names the challan or TDS
            SELECT c.id INTO v_id FROM tds_challans c
            WHERE c.society_id = p_society_id AND c.bank_ledger_id = v_ledger AND abs(c.amount - r.amount) < 0.01 AND abs(c.paid_on - r.transaction_date) <= 7
              AND (position(upper(c.challan_number) IN v_text) > 0 OR v_text ~ '(TDS|ITNS|CBDT|INCOME TAX|OLTAS)')
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_challan_id = c.id)
            ORDER BY c.paid_on LIMIT 1;
            IF v_id IS NOT NULL THEN
                UPDATE bank_transactions SET match_kind = 'tds_challan', match_method = 'reference', reconciled_challan_id = v_id,
                       is_reconciled = true, matched_at = timezone('utc'::text, now()), suggested_kind = NULL, suggested_id = NULL
                WHERE id = r.id;
                v_matched := v_matched + 1;
                CONTINUE;
            END IF;
            SELECT count(*), min(vp.id::text)::uuid INTO v_n, v_id FROM vendor_payments vp
            WHERE vp.society_id = p_society_id AND vp.status = 'recorded' AND vp.bank_ledger_id = v_ledger AND abs(vp.amount - r.amount) < 0.01
              AND abs(vp.paid_on - r.transaction_date) <= 5
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_vendor_payment_id = vp.id);
            IF v_n = 1 THEN
                UPDATE bank_transactions SET suggested_kind = 'vendor_payment', suggested_id = v_id WHERE id = r.id;
                v_suggested := v_suggested + 1;
            END IF;
        END IF;
    END LOOP;
    RETURN jsonb_build_object('matched', v_matched, 'suggested', v_suggested);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 017_bank_reconciliation.sql; + a suggested flat ('flat') records the credit as that flat's payment, unless the
-- flat now has an entry this credit could be (S10): one -> linked to it; two or more -> the committee picks by hand
CREATE OR REPLACE FUNCTION public.confirm_bank_suggestion(p_line_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_line bank_transactions;
    v_pending UUID[];
BEGIN
    v_line := bank_line_for_update(p_line_id);
    IF v_line.suggested_id IS NULL THEN
        RAISE EXCEPTION 'No suggestion on this line';
    END IF;
    IF v_line.suggested_kind = 'flat' THEN
        v_pending := flat_open_payments(v_line.suggested_id, v_line);
        IF cardinality(v_pending) = 1 THEN
            RETURN link_bank_line(p_line_id, 'payment', v_pending[1], 'Suggested match confirmed');
        ELSIF cardinality(v_pending) > 1 THEN
            RAISE EXCEPTION 'This flat has more than one payment of this amount; link the right one by hand';
        END IF;
        -- M8: the reference record_bank_receipt would give the payment (its own rule) is already on an active payment
        -- (a member typed this UTR for another amount): say so instead of a raw unique-index error
        IF EXISTS (
            SELECT 1 FROM payments p
            WHERE p.society_id = v_line.society_id AND p.status IN ('pending_verification', 'verified')
              AND p.transaction_reference_utr = coalesce(substring(bank_line_text(v_line) FROM '([0-9]{12})'),
                                                         v_line.reference_number, 'BANK-' || left(v_line.id::text, 8))) THEN
            RAISE EXCEPTION 'This bank reference is already on another payment; link it by hand';
        END IF;
        RETURN record_bank_receipt(p_line_id, v_line.suggested_id);
    END IF;
    RETURN link_bank_line(p_line_id, v_line.suggested_kind, v_line.suggested_id, 'Suggested match confirmed');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 017_bank_reconciliation.sql; + a 'flat_code' line whose payment was made from the statement (statement_payment:
-- entered as the committee, a BNK- number) is refused like a 'recorded' one (S6); one linked to a member's own entry
-- may still be unlinked; so may a statement-made one once its payment is rejected (S11: a code for the wrong flat)
CREATE OR REPLACE FUNCTION public.unlink_bank_line(p_line_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_line bank_transactions;
BEGIN
    v_line := bank_line_for_update(p_line_id);
    IF v_line.match_method = 'recorded'
       OR (v_line.match_method = 'flat_code' AND EXISTS (
           SELECT 1 FROM payments p WHERE p.id = v_line.reconciled_payment_id
             AND p.entered_as = 'committee' AND p.payment_number LIKE 'BNK-%' AND p.status <> 'rejected')) THEN
        RAISE EXCEPTION 'This payment was recorded from the statement; void or reject it in Payments instead';
    END IF;
    UPDATE bank_transactions SET match_kind = NULL, match_method = NULL, is_reconciled = false, reconciled_payment_id = NULL,
           reconciled_vendor_payment_id = NULL, reconciled_challan_id = NULL, matched_by = NULL, matched_at = NULL, match_note = NULL
    WHERE id = p_line_id;
    RETURN jsonb_build_object('status', 'open');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 3. A MEMBER ENTRY CANNOT RECORD AGAIN A PAYMENT THE STATEMENT ALREADY GAVE THE FLAT
-- ============================================================================
-- from 047_payment_details.sql; + the guard before the insert
CREATE OR REPLACE FUNCTION public.submit_payment(
    p_unit_id UUID,
    p_method TEXT,
    p_amount NUMERIC,
    p_payment_date DATE,
    p_details JSONB,
    p_bill_id UUID DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_society UUID;
    v_ref TEXT;
    v_number TEXT;
    v_id UUID;
    v_details JSONB := coalesce(p_details, '{}'::jsonb);
    v_by UUID;
    v_by_name TEXT;
    v_constraint TEXT;
BEGIN
    SELECT m.society_id INTO v_society
    FROM society_memberships m JOIN units u ON u.id = m.unit_id AND u.society_id = m.society_id
    WHERE m.unit_id = p_unit_id AND m.user_id = auth.uid() AND m.is_active
    LIMIT 1;
    IF v_society IS NULL THEN
        RAISE EXCEPTION 'You can only record payments for your own flat';
    END IF;
    IF p_bill_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM bills b WHERE b.id = p_bill_id AND b.unit_id = p_unit_id AND b.society_id = v_society) THEN
        RAISE EXCEPTION 'That bill is not for this flat';
    END IF;

    v_ref := payment_details_check(p_method, p_amount, p_payment_date, v_details, v_society);
    IF p_method = 'cash' THEN
        v_by := nullif(trim(coalesce(v_details ->> 'received_by_user_id', '')), '')::uuid;
        IF v_by IS NOT NULL THEN
            -- the receipt reads this stored name (a resident cannot read the committee's profiles)
            SELECT coalesce(nullif(trim(pr.full_name), ''), 'Committee member') INTO v_by_name FROM profiles pr WHERE pr.id = v_by;
        ELSE
            v_by_name := trim(v_details ->> 'received_by_name');
        END IF;
    END IF;

    LOOP
        v_number := 'PAY-' || upper(left(md5(gen_random_uuid()::text), 8));
        EXIT WHEN NOT EXISTS (SELECT 1 FROM payments WHERE society_id = v_society AND payment_number = v_number);
    END LOOP;

    -- The bank statement already gave this flat the payment (a credit matched by its pay code, made by the committee):
    -- a member entry of the same amount within 3 days of it would count it twice. (The same reference is left to the
    -- unique index below, which says "already been submitted".) M3: only a UPI or net-banking entry can be that
    -- credit; cash and a cheque are other money.
    IF p_method IN ('upi', 'neft_rtgs') AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.unit_id = p_unit_id AND p.society_id = v_society
          AND p.amount = round(p_amount, 2)
          AND p.status IN ('pending_verification', 'verified')
          AND p.entered_as = 'committee'
          AND p.transaction_reference_utr IS DISTINCT FROM v_ref
          AND EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id)
          AND abs(p.payment_date - p_payment_date) <= 3) THEN
        RAISE EXCEPTION 'The bank statement already shows this payment for your flat';
    END IF;

    BEGIN
        INSERT INTO payments (society_id, unit_id, user_id, bill_id, payment_number, amount, payment_method,
                              transaction_reference_utr, payment_date, status,
                              cheque_number, cheque_bank, cheque_date, received_by_user_id, received_by_name,
                              entered_by, entered_as)
        VALUES (v_society, p_unit_id, auth.uid(), p_bill_id, v_number, round(p_amount, 2), p_method,
                v_ref, p_payment_date, 'pending_verification',
                CASE WHEN p_method = 'cheque' THEN trim(v_details ->> 'cheque_number') END,
                CASE WHEN p_method = 'cheque' THEN trim(v_details ->> 'cheque_bank') END,
                CASE WHEN p_method = 'cheque' THEN (v_details ->> 'cheque_date')::date END,
                v_by,
                v_by_name,
                auth.uid(), 'member')
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'uq_payment_utr_active' THEN
            RAISE EXCEPTION 'This reference has already been submitted';
        END IF;
        RAISE;
    END;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_society, auth.uid(), 'payment.submitted', 'payment', v_id::text,
            jsonb_build_object('method', p_method, 'amount', round(p_amount, 2), 'payment_date', p_payment_date, 'reference', v_ref));

    RETURN jsonb_build_object('payment_id', v_id, 'payment_number', v_number, 'reference', v_ref);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.flat_open_payments(UUID, bank_transactions) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.unlink_bank_line(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlink_bank_line(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.flats_by_code(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flats_by_name(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.statement_payment(bank_transactions, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.match_bank_lines(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_bank_suggestion(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_bank_suggestion(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) TO authenticated;

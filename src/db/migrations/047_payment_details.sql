-- ============================================================================
-- 047 PAYMENT DETAILS: members and the committee record how a flat paid
--   A payment now says how the money came: UPI, net banking (NEFT / RTGS /
--   IMPS), cheque or cash, with that method's details. Members stop writing to
--   payments directly: every entry goes through a server function, so the rules
--   for each method live in one place.
--   1. New columns on payments (cheque, cash, who entered it, cleared, waiver)
--   2. payment_details_check(): the rules per method and the reference stored
--   3. submit_payment(): a member records a pending payment for their own flat
--   4. withdraw_payment(): a member takes back their own pending payment
--   5. record_payment(): the committee records cash (verified at once) or a
--      cheque (waits to clear) for a flat
--   6. verify_payment(): whoever keeps the books verifies; a cheque is Cleared
--      (verified) or Bounced (rejected with the reason)
--   7. The bank statement: match_bank_lines() finds cheques; verify_matched_payments()
--      and record_bank_receipt() verify for whoever keeps the books, the late fee
--      waiver by the bank line's date (payment_verify()); set_payment_bank()
--   8. RLS: no direct insert; whoever keeps the books sees the payments
--   9. Late fees follow the date paid: payment_cover(), late_fee_amount(),
--      run_late_fees(); the waiver on verify (payment_late_fee_waiver()); a part
--      cover that is rejected later is charged (bills.late_fee_held); the bank's
--      date charges a fee the typed date skipped (late_fee_by_bank_date());
--      cancelling a bill reverses the fee still on it (cancel_bill,
--      cancel_flat_charge)
--  10. Privileges
-- ============================================================================

-- ============================================================================
-- 1. COLUMNS
-- ============================================================================
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_number VARCHAR(6);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_bank VARCHAR(80);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cheque_date DATE;
-- Cash: the committee member it was handed to, or a name typed under "Someone else"
ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_by_user_id UUID REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS received_by_name VARCHAR(120);
-- Who made the entry: the member, or the committee member who recorded it for the flat
ALTER TABLE payments ADD COLUMN IF NOT EXISTS entered_by UUID REFERENCES profiles(id) ON DELETE SET NULL;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS entered_as VARCHAR(16) NOT NULL DEFAULT 'member'
    CHECK (entered_as IN ('member', 'committee'));
-- Cheque: when and by whom it was marked cleared
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cleared_by UUID REFERENCES profiles(id) ON DELETE SET NULL;
-- Late fee removed when this payment was verified
ALTER TABLE payments ADD COLUMN IF NOT EXISTS late_fee_waived NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Bills: a late fee charged while pending payments covered part of the bill (section 9). late_fee_held is each such
-- payment's rupees (payment id -> rupees); late_fee_charged_on is what the fee was charged on. When a held payment is
-- rejected (bounced, withdrawn), the next nightly run charges the fee on its rupees too.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS late_fee_held JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE bills ADD COLUMN IF NOT EXISTS late_fee_charged_on NUMERIC(12,2);

-- Payments made before 047 were entered by their payer, as members (entered_as defaults to 'member')
UPDATE payments SET entered_by = user_id WHERE entered_by IS NULL AND user_id IS NOT NULL;

-- ============================================================================
-- 2. THE RULES PER METHOD
--    Returns the reference to store in transaction_reference_utr, which keeps
--    the duplicate guard (uq_payment_utr_active):
--      UPI          the UTR, exactly 12 digits
--      Net banking  the UTR / reference no., 6 to 22 letters or digits
--      Cheque       CHQ <cheque no> <cheque date YYYYMMDD> <amount>; the bank
--                   name stays out, so "HDFC" and "HDFC Bank" are one cheque
--      Cash         CASH-<date paid YYYYMMDD>-<6 characters>, made here
--    The date paid is the society's today (India) or up to 365 days back.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.payment_details_check(
    p_method TEXT,
    p_amount NUMERIC,
    p_payment_date DATE,
    p_details JSONB,
    p_society_id UUID
)
RETURNS TEXT AS $$
DECLARE
    v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
    v_details JSONB := coalesce(p_details, '{}'::jsonb);
    v_ref TEXT := nullif(trim(coalesce(v_details ->> 'reference', '')), '');
    v_cheque_no TEXT := nullif(trim(coalesce(v_details ->> 'cheque_number', '')), '');
    v_cheque_bank TEXT := nullif(trim(coalesce(v_details ->> 'cheque_bank', '')), '');
    v_cheque_date DATE;
    v_by UUID;
    v_by_name TEXT := nullif(trim(coalesce(v_details ->> 'received_by_name', '')), '');
    v_cash TEXT;
BEGIN
    IF p_method IS NULL OR p_method NOT IN ('upi', 'neft_rtgs', 'cheque', 'cash') THEN
        RAISE EXCEPTION 'Choose UPI, Net banking, Cheque or Cash';
    END IF;
    IF p_amount IS NULL OR round(p_amount, 2) <= 0 THEN -- stored to the paisa
        RAISE EXCEPTION 'The amount must be more than 0';
    END IF;
    IF p_payment_date IS NULL THEN
        RAISE EXCEPTION 'Enter the date paid';
    END IF;
    IF p_payment_date > v_today THEN
        RAISE EXCEPTION 'The date paid cannot be in the future';
    END IF;
    IF p_payment_date < v_today - 365 THEN
        RAISE EXCEPTION 'The date paid cannot be more than 365 days ago';
    END IF;

    IF p_method = 'upi' THEN
        IF v_ref IS NULL OR v_ref !~ '^[0-9]{12}$' THEN
            RAISE EXCEPTION 'The UTR must be exactly 12 digits';
        END IF;
        RETURN v_ref;
    END IF;

    IF p_method = 'neft_rtgs' THEN
        IF v_ref IS NULL OR v_ref !~ '^[A-Za-z0-9]{6,22}$' THEN
            RAISE EXCEPTION 'The UTR / reference no. must be 6 to 22 letters or digits';
        END IF;
        RETURN upper(v_ref);
    END IF;

    IF p_method = 'cheque' THEN
        IF v_cheque_no IS NULL OR v_cheque_no !~ '^[0-9]{6}$' THEN
            RAISE EXCEPTION 'Cheque number must be 6 digits';
        END IF;
        IF v_cheque_bank IS NULL OR length(v_cheque_bank) < 2 OR length(v_cheque_bank) > 80 THEN
            RAISE EXCEPTION 'Enter the bank the cheque is drawn on (2 to 80 characters)';
        END IF;
        IF nullif(trim(coalesce(v_details ->> 'cheque_date', '')), '') IS NULL THEN
            RAISE EXCEPTION 'Enter the cheque date';
        END IF;
        v_cheque_date := (v_details ->> 'cheque_date')::date;
        -- A cheque is valid for 3 months from its date; a post-dated cheque is allowed
        IF v_cheque_date < (p_payment_date - interval '3 months')::date THEN
            RAISE EXCEPTION 'The cheque date cannot be more than 3 months before the date paid';
        END IF;
        RETURN 'CHQ ' || v_cheque_no || ' ' || to_char(v_cheque_date, 'YYYYMMDD') || ' ' || round(p_amount, 2)::text;
    END IF;

    -- Cash: handed to a committee member from the list, or to "Someone else" named here
    v_by := nullif(trim(coalesce(v_details ->> 'received_by_user_id', '')), '')::uuid;
    IF v_by IS NULL AND v_by_name IS NULL THEN
        RAISE EXCEPTION 'Choose who received the cash';
    END IF;
    IF v_by IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM society_memberships m
        WHERE m.society_id = p_society_id AND m.user_id = v_by AND m.is_active
          AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')) THEN
        RAISE EXCEPTION 'The person who received the cash must be on the committee; otherwise choose Someone else';
    END IF;
    IF v_by IS NULL AND (length(v_by_name) < 2 OR length(v_by_name) > 120) THEN
        RAISE EXCEPTION 'Enter the name of the person who received the cash (2 to 120 characters)';
    END IF;
    LOOP
        v_cash := 'CASH-' || to_char(p_payment_date, 'YYYYMMDD') || '-' || upper(left(md5(gen_random_uuid()::text), 6));
        EXIT WHEN NOT EXISTS (SELECT 1 FROM payments WHERE society_id = p_society_id AND transaction_reference_utr = v_cash);
    END LOOP;
    RETURN v_cash;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 3. SUBMIT: a member records a pending payment for their own flat
--    p_details keys: reference (UPI, net banking); cheque_number, cheque_bank,
--    cheque_date (cheque); received_by_user_id or received_by_name (cash).
-- ============================================================================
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

-- ============================================================================
-- 3b. THE COMMITTEE, for the "Handed to" list: a resident cannot read other members' rows
-- ============================================================================
CREATE OR REPLACE FUNCTION public.payment_receivers(p_society_id UUID)
RETURNS JSONB AS $$
BEGIN
    IF NOT (EXISTS (SELECT 1 FROM society_memberships m
                    WHERE m.society_id = p_society_id AND m.user_id = auth.uid() AND m.is_active)
            OR can_keep_books(p_society_id)) THEN
        RAISE EXCEPTION 'Only members of this society can see its committee';
    END IF;
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('user_id', x.user_id, 'name', x.name, 'role', x.role) ORDER BY x.name)
        FROM (
            SELECT DISTINCT ON (m.user_id) m.user_id, m.role,
                   coalesce(nullif(trim(pr.full_name), ''), 'Committee member') AS name
            FROM society_memberships m JOIN profiles pr ON pr.id = m.user_id
            WHERE m.society_id = p_society_id AND m.is_active
              AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            ORDER BY m.user_id, m.created_at
        ) x), '[]'::jsonb);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 4. WITHDRAW: a member takes back their own pending entry (wrong details);
--    it becomes rejected and its reference is free again
-- ============================================================================
CREATE OR REPLACE FUNCTION public.withdraw_payment(p_payment_id UUID)
RETURNS VOID AS $$
DECLARE
    v_payment payments%ROWTYPE;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND OR v_payment.user_id IS DISTINCT FROM auth.uid() OR v_payment.entered_as <> 'member' THEN
        RAISE EXCEPTION 'You can withdraw only your own payment';
    END IF;
    IF v_payment.status <> 'pending_verification' THEN
        RAISE EXCEPTION 'Only a pending payment can be withdrawn';
    END IF;
    -- A bank line already linked to it (matched by UTR, or recorded from the statement) is the bank's proof
    IF EXISTS (SELECT 1 FROM bank_transactions WHERE reconciled_payment_id = p_payment_id) THEN
        RAISE EXCEPTION 'The bank statement already shows this payment; ask the committee';
    END IF;
    UPDATE payments SET status = 'rejected', verification_notes = 'Withdrawn by member' WHERE id = p_payment_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_payment.society_id, auth.uid(), 'payment.withdrawn', 'payment', p_payment_id::text,
            jsonb_build_object('reference', v_payment.transaction_reference_utr, 'amount', v_payment.amount));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 5. RECORD: the committee (or the Accountant, or a CA with the accounts
--    permission) records money handed over for a flat
--      Cash    received by the person recording it; saved pending and verified
--              in the same call (receipt, allocation, Cash in Hand)
--      Cheque  waits to clear, as a member's cheque does
--    UPI and net banking come from the member or the bank statement.
--    The payment belongs to the flat's owner: the joined resident_owner, else
--    nobody yet (033: the owner who joins takes it; never units.current_owner_id,
--    which is the seller while an owner change waits), as record_bank_receipt.
--    Cash returns late_fee_waived, the late fee its verification removed.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.record_payment(
    p_unit_id UUID,
    p_method TEXT,
    p_amount NUMERIC,
    p_payment_date DATE,
    p_details JSONB
)
RETURNS JSONB AS $$
DECLARE
    v_unit units%ROWTYPE;
    v_owner UUID;
    v_details JSONB := coalesce(p_details, '{}'::jsonb);
    v_ref TEXT;
    v_number TEXT;
    v_id UUID;
    v_constraint TEXT;
    v_result JSONB;
BEGIN
    SELECT * INTO v_unit FROM units WHERE id = p_unit_id;
    IF NOT FOUND OR NOT can_keep_books(v_unit.society_id) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can record payments';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'cheque') THEN
        RAISE EXCEPTION 'The committee records cash or cheques; UPI and net banking come from the member or the bank statement';
    END IF;

    -- Cash was handed to the person recording it, who must be on the committee
    -- (a CA or platform admin off the committee records cheques only)
    IF p_method = 'cash' AND NOT (is_society_admin(v_unit.society_id) OR EXISTS (
        SELECT 1 FROM society_memberships m
        WHERE m.society_id = v_unit.society_id AND m.user_id = auth.uid() AND m.is_active
          AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member'))) THEN
        RAISE EXCEPTION 'Cash is recorded by the committee member who received it';
    END IF;
    IF p_method = 'cash' THEN
        v_details := (v_details - 'received_by_name') || jsonb_build_object('received_by_user_id', auth.uid());
    END IF;
    v_ref := payment_details_check(p_method, p_amount, p_payment_date, v_details, v_unit.society_id);

    SELECT m.user_id INTO v_owner FROM society_memberships m
    WHERE m.society_id = v_unit.society_id AND m.unit_id = p_unit_id AND m.role = 'resident_owner' AND m.is_active
    ORDER BY m.created_at LIMIT 1;

    LOOP
        v_number := 'PAY-' || upper(left(md5(gen_random_uuid()::text), 8));
        EXIT WHEN NOT EXISTS (SELECT 1 FROM payments WHERE society_id = v_unit.society_id AND payment_number = v_number);
    END LOOP;

    BEGIN
        INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method,
                              transaction_reference_utr, payment_date, status,
                              cheque_number, cheque_bank, cheque_date, received_by_user_id, received_by_name,
                              entered_by, entered_as)
        VALUES (v_unit.society_id, p_unit_id, v_owner, v_number, round(p_amount, 2), p_method,
                v_ref, p_payment_date, 'pending_verification',
                CASE WHEN p_method = 'cheque' THEN trim(v_details ->> 'cheque_number') END,
                CASE WHEN p_method = 'cheque' THEN trim(v_details ->> 'cheque_bank') END,
                CASE WHEN p_method = 'cheque' THEN (v_details ->> 'cheque_date')::date END,
                CASE WHEN p_method = 'cash' THEN auth.uid() END,
                CASE WHEN p_method = 'cash' THEN (SELECT coalesce(nullif(trim(pr.full_name), ''), 'Committee member') FROM profiles pr WHERE pr.id = auth.uid()) END,
                auth.uid(), 'committee')
        RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'uq_payment_utr_active' THEN
            RAISE EXCEPTION 'This reference has already been submitted';
        END IF;
        RAISE;
    END;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_unit.society_id, auth.uid(), 'payment.recorded', 'payment', v_id::text,
            jsonb_build_object('method', p_method, 'amount', round(p_amount, 2), 'payment_date', p_payment_date,
                               'reference', v_ref, 'unit_id', p_unit_id));

    IF p_method = 'cash' THEN
        v_result := verify_payment(v_id, true, NULL);
        RETURN jsonb_build_object('payment_id', v_id, 'status', v_result ->> 'status', 'receipt_number', v_result ->> 'receipt_number',
                                  'late_fee_waived', coalesce((v_result ->> 'late_fee_waived')::numeric, 0));
    END IF;
    RETURN jsonb_build_object('payment_id', v_id, 'status', 'pending_verification');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 6. VERIFY / REJECT A PAYMENT
--    from 006_billing.sql; + whoever keeps the books (can_keep_books: the
--    committee, the Accountant, a CA with the accounts permission); + a cheque
--    approved is Cleared (cleared_at / cleared_by), a cheque rejected is
--    Bounced ("Cheque bounced: <reason>"); + p_waive_late_fee: a late fee
--    charged before this on-time payment was reported comes off before the
--    payment is allocated (section 9). Allocation and receipt numbering are
--    unchanged. Approving is payment_verify() below, with the payment's own
--    date for the waiver.
--    The 3-argument function goes first, so 3-argument calls reach this one.
-- ============================================================================
DROP FUNCTION IF EXISTS public.verify_payment(UUID, BOOLEAN, TEXT);
CREATE OR REPLACE FUNCTION public.verify_payment(
    p_payment_id UUID,
    p_approve BOOLEAN,
    p_notes TEXT DEFAULT NULL,
    p_waive_late_fee BOOLEAN DEFAULT true
)
RETURNS JSONB AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_reason TEXT;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment not found';
    END IF;
    IF NOT can_keep_books(v_payment.society_id) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can verify payments';
    END IF;
    IF v_payment.status <> 'pending_verification' THEN
        RAISE EXCEPTION 'Payment is already %', v_payment.status;
    END IF;

    IF NOT p_approve THEN
        IF length(trim(coalesce(p_notes, ''))) = 0 THEN
            RAISE EXCEPTION 'A reason is required to reject a payment';
        END IF;
        v_reason := CASE WHEN v_payment.payment_method = 'cheque' THEN 'Cheque bounced: ' ELSE '' END || trim(p_notes);
        UPDATE payments
        SET status = 'rejected', verification_notes = v_reason,
            verified_by = auth.uid(), verified_at = timezone('utc'::text, now())
        WHERE id = p_payment_id;

        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (v_payment.society_id, auth.uid(), 'payment.rejected', 'payment', p_payment_id::text,
                jsonb_build_object('reason', v_reason, 'utr', v_payment.transaction_reference_utr));

        RETURN jsonb_build_object('status', 'rejected');
    END IF;

    -- Approve: the payment's own date decides the late fee waiver
    RETURN payment_verify(p_payment_id, p_notes, p_waive_late_fee, v_payment.payment_date);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Approve a pending payment: the late fee waiver (p_waive), allocation to the flat's bills, the receipt; a cheque is
-- Cleared. p_paid_on is the date the waiver goes by: the payment's own date from verify_payment, the bank line's date
-- from the bank statement paths (verify_matched_payments, record_bank_receipt), where the bank line is the evidence.
CREATE OR REPLACE FUNCTION public.payment_verify(p_payment_id UUID, p_notes TEXT, p_waive BOOLEAN, p_paid_on DATE)
RETURNS JSONB AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_bill RECORD;
    v_remaining NUMERIC;
    v_alloc NUMERIC;
    v_allocated NUMERIC := 0;
    v_receipt TEXT;
    v_next INT;
    v_waivers JSONB := '[]'::jsonb;
    v_waived NUMERIC := 0;
    v_w RECORD;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payment not found';
    END IF;
    IF NOT can_keep_books(v_payment.society_id) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can verify payments';
    END IF;
    IF v_payment.status <> 'pending_verification' THEN
        RAISE EXCEPTION 'Payment is already %', v_payment.status;
    END IF;

    -- Serialize receipt numbering per society
    PERFORM 1 FROM societies WHERE id = v_payment.society_id FOR UPDATE;
    SELECT count(*) + 1 INTO v_next
    FROM payments WHERE society_id = v_payment.society_id AND receipt_number IS NOT NULL;
    v_receipt := 'RCPT-' || to_char(current_date, 'YYYY') || '-' || lpad(v_next::text, 5, '0');

    -- 047: the late fee waiver, before allocation. The fee comes off the bill (fee, total, balance) and the books
    -- (bill.late_fee_waived: Dr 4100 / Cr 1200, the flat as party).
    PERFORM 1 FROM bills
    WHERE society_id = v_payment.society_id AND unit_id = v_payment.unit_id
      AND status IN ('issued', 'partially_paid', 'overdue')
    FOR UPDATE;
    IF coalesce(p_waive, false) THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object('bill_id', w.bill_id, 'bill_number', w.bill_number, 'amount', w.amount)),
                        '[]'::jsonb),
               coalesce(sum(w.amount), 0)
        INTO v_waivers, v_waived
        FROM late_fee_waiver_lines(p_payment_id, p_paid_on) w;

        -- A bill held since its fee was charged, that this payment (not one of the held) covers on time with no
        -- waiver: its rupees were paid on time too, so they come off what the fee is on (late_fee_charged_on, which
        -- may go below zero). A held payment rejected later then adds the fee only on what was really left unpaid.
        UPDATE bills b
        SET late_fee_charged_on = coalesce(b.late_fee_charged_on, 0) - c.covered,
            updated_at = timezone('utc'::text, now())
        FROM payment_cover_lines(v_payment.unit_id, ARRAY[p_payment_id], p_paid_on) c
        WHERE b.id = c.bill_id AND b.late_fee_held <> '{}'::jsonb AND NOT (b.late_fee_held ? p_payment_id::text)
          AND NOT (v_waivers @> jsonb_build_array(jsonb_build_object('bill_id', b.id)));

        FOR v_w IN SELECT * FROM jsonb_to_recordset(v_waivers) AS x(bill_id UUID, bill_number TEXT, amount NUMERIC) LOOP
            -- The fee left is what is not covered by this payment, every other pending payment counted as unpaid; so
            -- a part cover held when the fee was charged has nothing more to add if it is rejected (section 9)
            UPDATE bills
            SET interest_or_late_fee = interest_or_late_fee - v_w.amount,
                total_amount = total_amount - v_w.amount,
                balance_due = balance_due - v_w.amount,
                late_fee_held = '{}'::jsonb,
                updated_at = timezone('utc'::text, now())
            WHERE id = v_w.bill_id;
        END LOOP;
        PERFORM ledger_post_late_fee_waiver(p_payment_id, v_waivers, p_paid_on);
    END IF;

    v_remaining := v_payment.amount;
    FOR v_bill IN
        SELECT * FROM bills
        WHERE society_id = v_payment.society_id
          AND unit_id = v_payment.unit_id
          AND balance_due > 0
          AND status IN ('issued', 'partially_paid', 'overdue')
        ORDER BY (id = v_payment.bill_id) DESC NULLS LAST, due_date, bill_date, bill_number
        FOR UPDATE
    LOOP
        EXIT WHEN v_remaining <= 0;
        v_alloc := least(v_remaining, v_bill.balance_due);

        UPDATE bills
        SET amount_paid = amount_paid + v_alloc,
            balance_due = balance_due - v_alloc,
            status = CASE
                WHEN balance_due - v_alloc <= 0 THEN 'paid'
                WHEN status = 'overdue' THEN 'overdue'
                ELSE 'partially_paid'
            END,
            updated_at = timezone('utc'::text, now())
        WHERE id = v_bill.id;

        INSERT INTO payment_allocations (society_id, payment_id, bill_id, amount)
        VALUES (v_payment.society_id, p_payment_id, v_bill.id, v_alloc);

        v_remaining := v_remaining - v_alloc;
        v_allocated := v_allocated + v_alloc;
    END LOOP;

    UPDATE payments
    SET status = 'verified', receipt_number = v_receipt,
        verification_notes = nullif(trim(coalesce(p_notes, '')), ''),
        verified_by = auth.uid(), verified_at = timezone('utc'::text, now()),
        cleared_at = CASE WHEN payment_method = 'cheque' THEN now() END,
        cleared_by = CASE WHEN payment_method = 'cheque' THEN auth.uid() END,
        late_fee_waived = v_waived
    WHERE id = p_payment_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_payment.society_id, auth.uid(), 'payment.verified', 'payment', p_payment_id::text,
            jsonb_build_object('receipt', v_receipt, 'amount', v_payment.amount,
                               'allocated', v_allocated, 'utr', v_payment.transaction_reference_utr,
                               'late_fee_waived', v_waived, 'waived_on', v_waivers, 'paid_on', p_paid_on));

    RETURN jsonb_build_object(
        'status', 'verified',
        'receipt_number', v_receipt,
        'allocated', v_allocated,
        'unallocated', v_remaining,
        'late_fee_waived', v_waived
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 7. THE BANK STATEMENT: match cheques, verify what it shows
--    The bank line is the evidence: a matched cheque counts as Cleared, and
--    the late fee waiver goes by the bank line's date (on or before the due
--    date), not the date the member typed.
-- ============================================================================

-- 017 allows 'utr', 'reference', 'amount_date', 'manual', 'recorded'; + 'cheque'
ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS bank_transactions_match_method_check;
ALTER TABLE bank_transactions ADD CONSTRAINT bank_transactions_match_method_check
    CHECK (match_method IN ('utr', 'reference', 'amount_date', 'manual', 'recorded', 'cheque'));

-- from 023_bank_statement_ledgers.sql; + a credit whose narration has a pending cheque's number, of the same amount,
-- dated from the cheque's payment date up to 15 days later, matches it ('cheque'); a number without the amount does
-- not. The same-amount suggestion looks 15 days ahead for a cheque; other methods keep 3 days either side. Cash never
-- comes through the bank: it is neither matched nor suggested.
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
            -- Otherwise: one payment of the same amount within 3 days (a cheque: up to 15 days after its date) -> suggestion
            SELECT count(*), min(p.id::text)::uuid INTO v_n, v_id FROM payments p
            WHERE p.society_id = p_society_id AND p.status IN ('pending_verification', 'verified') AND p.payment_method <> 'cash'
              AND (p.bank_ledger_id = v_ledger OR (p.status = 'pending_verification' AND p.bank_ledger_id IS NULL))
              AND abs(p.amount - r.amount) < 0.01
              AND CASE WHEN p.payment_method = 'cheque' THEN r.transaction_date BETWEEN p.payment_date AND p.payment_date + 15
                       ELSE abs(p.payment_date - r.transaction_date) <= 3 END
              AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id);
            IF v_n = 1 THEN
                UPDATE bank_transactions SET suggested_kind = 'payment', suggested_id = v_id WHERE id = r.id;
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

-- from 023_bank_statement_ledgers.sql; + a credit is never linked to a cash payment (cash does not come through the bank)
CREATE OR REPLACE FUNCTION public.link_bank_line(p_line_id UUID, p_kind TEXT, p_target_id UUID, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_line bank_transactions;
    v_amount NUMERIC;
    v_ledger UUID;
    v_bank UUID;
BEGIN
    v_line := bank_line_for_update(p_line_id);
    IF v_line.match_kind IS NOT NULL THEN
        RAISE EXCEPTION 'This line is already matched — unlink it first';
    END IF;
    IF p_kind = 'payment' THEN
        IF v_line.type <> 'credit' THEN RAISE EXCEPTION 'A resident payment matches money coming in'; END IF;
        IF EXISTS (SELECT 1 FROM payments WHERE id = p_target_id AND society_id = v_line.society_id AND payment_method = 'cash') THEN
            RAISE EXCEPTION 'Cash does not come through the bank';
        END IF;
        SELECT amount INTO v_amount FROM payments WHERE id = p_target_id AND society_id = v_line.society_id
          AND status IN ('pending_verification', 'verified');
    ELSIF p_kind = 'vendor_payment' THEN
        IF v_line.type <> 'debit' THEN RAISE EXCEPTION 'A vendor payment matches money going out'; END IF;
        SELECT amount INTO v_amount FROM vendor_payments WHERE id = p_target_id AND society_id = v_line.society_id AND status = 'recorded';
    ELSIF p_kind = 'tds_challan' THEN
        IF v_line.type <> 'debit' THEN RAISE EXCEPTION 'A TDS deposit matches money going out'; END IF;
        SELECT amount INTO v_amount FROM tds_challans WHERE id = p_target_id AND society_id = v_line.society_id;
    ELSE
        RAISE EXCEPTION 'Unknown match type %', p_kind;
    END IF;
    IF v_amount IS NULL THEN
        RAISE EXCEPTION 'That record was not found';
    END IF;
    IF abs(v_amount - v_line.amount) >= 0.01 THEN
        RAISE EXCEPTION 'Amounts differ (₹% in the bank, ₹% in the books)', v_line.amount, v_amount;
    END IF;
    -- 023: a record matches only the statement of the bank it is in the books under
    SELECT ledger_id INTO v_ledger FROM bank_accounts WHERE id = v_line.bank_account_id;
    IF p_kind = 'payment' THEN
        SELECT bank_ledger_id INTO v_bank FROM payments WHERE id = p_target_id;
        IF v_bank IS NOT NULL AND v_bank <> v_ledger THEN
            RAISE EXCEPTION 'This payment is in % in the books — match it on that bank''s statement',
                (SELECT name FROM accounts WHERE id = v_bank);
        END IF;
    ELSE
        IF p_kind = 'vendor_payment' THEN
            SELECT bank_ledger_id INTO v_bank FROM vendor_payments WHERE id = p_target_id;
        ELSE
            SELECT bank_ledger_id INTO v_bank FROM tds_challans WHERE id = p_target_id;
        END IF;
        IF v_bank IS NULL THEN
            RAISE EXCEPTION 'This was paid in cash';
        ELSIF v_bank <> v_ledger THEN
            RAISE EXCEPTION 'This was paid from % in the books — match it on that bank''s statement',
                (SELECT name FROM accounts WHERE id = v_bank);
        END IF;
    END IF;

    UPDATE bank_transactions
    SET match_kind = p_kind, match_method = 'manual', is_reconciled = true,
        reconciled_payment_id = CASE WHEN p_kind = 'payment' THEN p_target_id END,
        reconciled_vendor_payment_id = CASE WHEN p_kind = 'vendor_payment' THEN p_target_id END,
        reconciled_challan_id = CASE WHEN p_kind = 'tds_challan' THEN p_target_id END,
        suggested_kind = NULL, suggested_id = NULL, matched_by = auth.uid(), matched_at = timezone('utc'::text, now()),
        match_note = nullif(trim(coalesce(p_note, '')), '')
    WHERE id = p_line_id;
    RETURN jsonb_build_object('status', 'matched');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 017_bank_reconciliation.sql; + whoever keeps the books; + each payment through payment_verify() with the bank
-- line's date for the late fee waiver (a matched cheque is Cleared there); + late_fee_waived, the total waived;
-- + a UPI or net banking payment credited more than a day after a bill's due date is charged the late fee its typed
-- date skipped, before it is allocated (late_fee_by_bank_date)
CREATE OR REPLACE FUNCTION public.verify_matched_payments(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    r RECORD;
    v_ids UUID[] := '{}';
    v_result JSONB;
    v_waived NUMERIC := 0;
BEGIN
    IF NOT can_keep_books(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can verify payments';
    END IF;
    FOR r IN
        SELECT p.id, b.transaction_date FROM bank_transactions b JOIN payments p ON p.id = b.reconciled_payment_id
        WHERE b.society_id = p_society_id AND p.status = 'pending_verification'
        ORDER BY b.transaction_date
    LOOP
        PERFORM late_fee_by_bank_date(r.id, r.transaction_date);
        v_result := payment_verify(r.id, 'Found in bank statement of ' || to_char(r.transaction_date, 'DD Mon YYYY'),
                                   true, r.transaction_date);
        v_ids := v_ids || r.id;
        v_waived := v_waived + coalesce((v_result ->> 'late_fee_waived')::numeric, 0);
    END LOOP;
    RETURN jsonb_build_object('verified', cardinality(v_ids), 'payment_ids', to_jsonb(v_ids), 'late_fee_waived', v_waived);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 033_flat_bills.sql; + entered by whoever keeps the books, as the committee (the owner cannot withdraw it);
-- + verified at once for anyone who keeps the books (the Accountant and a CA too, 047 / spec 5.9), the waiver by the
-- bank line's date. "Waiting for the committee to verify" stays only for a caller who may match but not verify.
-- + verified: a late fee skipped for a bill due more than a day before the credit is charged first (late_fee_by_bank_date).
CREATE OR REPLACE FUNCTION public.record_bank_receipt(p_line_id UUID, p_unit_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_line bank_transactions;
    v_unit units%ROWTYPE;
    v_owner UUID;
    v_utr TEXT;
    v_payment UUID;
    v_result JSONB;
BEGIN
    v_line := bank_line_for_update(p_line_id);
    IF v_line.type <> 'credit' OR v_line.match_kind IS NOT NULL THEN
        RAISE EXCEPTION 'Only an unmatched credit can be recorded as a payment';
    END IF;
    SELECT * INTO v_unit FROM units WHERE id = p_unit_id AND society_id = v_line.society_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Flat not found';
    END IF;
    SELECT m.user_id INTO v_owner FROM society_memberships m
    WHERE m.society_id = v_line.society_id AND m.unit_id = p_unit_id AND m.role = 'resident_owner' AND m.is_active
    ORDER BY m.created_at LIMIT 1;
    -- 033: nobody joined yet means no payer yet; the owner who joins takes the payment (never the seller)

    v_utr := coalesce(substring(bank_line_text(v_line) FROM '([0-9]{12})'), v_line.reference_number, 'BANK-' || left(v_line.id::text, 8));
    INSERT INTO payments (society_id, unit_id, user_id, payment_number, amount, payment_method, transaction_reference_utr,
                          payment_date, status, bank_account_id, entered_by, entered_as)
    VALUES (v_line.society_id, p_unit_id, v_owner, 'BNK-' || to_char(v_line.transaction_date, 'YYYYMMDD') || '-' || left(md5(v_line.id::text), 6),
            v_line.amount, CASE WHEN bank_line_text(v_line) ~ 'UPI' THEN 'upi' ELSE 'neft_rtgs' END, v_utr,
            v_line.transaction_date, 'pending_verification', v_line.bank_account_id, auth.uid(), 'committee')
    RETURNING id INTO v_payment;
    IF can_keep_books(v_line.society_id) THEN
        PERFORM late_fee_by_bank_date(v_payment, v_line.transaction_date);
        v_result := payment_verify(v_payment, 'Received in bank; recorded by the committee from the statement',
                                   true, v_line.transaction_date);
    ELSE
        -- A caller who may match lines but not verify points the credit at the flat; the committee verifies it
        v_result := jsonb_build_object('status', 'pending_verification');
    END IF;

    UPDATE bank_transactions
    SET match_kind = 'payment', match_method = 'recorded', is_reconciled = true, reconciled_payment_id = v_payment,
        suggested_kind = NULL, suggested_id = NULL, matched_by = auth.uid(), matched_at = timezone('utc'::text, now()),
        match_note = 'Recorded for flat ' || v_unit.unit_number
                     || CASE WHEN v_result ->> 'status' = 'pending_verification' THEN ' — waiting for the committee to verify' ELSE '' END
    WHERE id = p_line_id;
    RETURN v_result || jsonb_build_object('payment_id', v_payment);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 022_bank_ledgers.sql; + whoever keeps the books picks the bank before verifying
CREATE OR REPLACE FUNCTION public.set_payment_bank(p_payment_id UUID, p_bank_ledger_id UUID)
RETURNS VOID AS $$
DECLARE
    v_payment payments%ROWTYPE;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND OR NOT can_keep_books(v_payment.society_id) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can verify payments';
    END IF;
    IF v_payment.payment_method = 'cash' THEN
        RAISE EXCEPTION 'Cash payments go to Cash-in-Hand';
    END IF;
    IF v_payment.status <> 'pending_verification' THEN
        RAISE EXCEPTION 'This payment is already in the books — ask your CA to move it';
    END IF;
    IF EXISTS (SELECT 1 FROM bank_transactions WHERE reconciled_payment_id = p_payment_id) THEN
        RAISE EXCEPTION 'This payment is matched to a bank statement line — that bank decides';
    END IF;
    IF NOT is_bank_ledger(v_payment.society_id, p_bank_ledger_id) THEN
        RAISE EXCEPTION 'Choose a bank ledger of this society';
    END IF;
    UPDATE payments SET bank_ledger_id = p_bank_ledger_id WHERE id = p_payment_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 8. RLS
--    Members write payments only through submit_payment / withdraw_payment.
--    Whoever keeps the books (can_keep_books: the committee, the Accountant, a
--    CA with the accounts permission) sees the society's payments.
--    can_keep_books() is closed to clients (027), so a policy cannot call it;
--    it is is_platform_admin() OR is_society_admin() OR can_manage_accounts(),
--    and the policy already holds the first two.
-- ============================================================================
DROP POLICY IF EXISTS payments_resident_insert ON payments;
DROP POLICY IF EXISTS payments_select ON payments;
CREATE POLICY payments_select ON payments
    FOR SELECT USING (
        is_platform_admin()
        OR is_society_admin(society_id)
        OR user_id = auth.uid()
        OR has_professional_permission(society_id, 'view_payments')
        OR can_manage_accounts(society_id) -- with the two above: can_keep_books(society_id)
    );

-- ============================================================================
-- 9. LATE FEES FOLLOW THE DATE PAID
--    A pending payment counts for an overdue bill if it is dated on or before
--    that bill's due date. Pending money is laid over the flat's bills in the
--    order verify_payment allocates it (the payment's own bill first, then the
--    oldest due), each rupee once. The nightly run charges the fee only on what
--    is not covered; verifying a payment that was on time removes the part of a
--    fee already charged that the run would not have charged (the waiver).
-- ============================================================================

-- What each bill owes before its fee, covered on time by these payments: (bill, rupees), covered > 0 only.
-- A rupee laid on a bill it is late for is spent there (allocation pays that bill first, its fee included) but
-- covers nothing. p_paid_on, when given, is the date paid instead of the payments' own (the bank line's date when a
-- bank statement path verifies one payment).
-- payment_cover_lines gives it per payment (payment, bill, rupees); payment_cover adds them up per bill.
DROP FUNCTION IF EXISTS public.payment_cover(UUID, UUID[]);
CREATE OR REPLACE FUNCTION public.payment_cover_lines(p_unit_id UUID, p_payment_ids UUID[], p_paid_on DATE DEFAULT NULL)
RETURNS TABLE (payment_id UUID, bill_id UUID, covered NUMERIC) AS $$
#variable_conflict use_column
DECLARE
    v_used JSONB := '{}'::jsonb;     -- bill id -> rupees laid on it, on time or not
    v_p RECORD;
    v_b RECORD;
    v_key TEXT;
    v_remaining NUMERIC;
    v_give NUMERIC;
BEGIN
    FOR v_p IN
        SELECT py.id, py.amount, coalesce(p_paid_on, py.payment_date) AS payment_date, py.bill_id AS for_bill FROM payments py
        WHERE py.id = ANY (coalesce(p_payment_ids, '{}')) AND py.unit_id = p_unit_id
        ORDER BY py.payment_date, py.created_at, py.id
    LOOP
        v_remaining := v_p.amount;
        FOR v_b IN
            -- room: a bill this payment is late for takes its balance, fee included (allocation pays the fee too);
            -- a bill it is on time for takes what it owes before its fee
            SELECT bl.id, bl.due_date,
                   CASE WHEN v_p.payment_date > bl.due_date THEN greatest(bl.balance_due, 0)
                        ELSE greatest(bl.balance_due - bl.interest_or_late_fee, 0) END AS room
            FROM bills bl
            WHERE bl.unit_id = p_unit_id AND bl.status IN ('issued', 'partially_paid', 'overdue')
            ORDER BY (bl.id = v_p.for_bill) DESC NULLS LAST, bl.due_date, bl.bill_date, bl.bill_number
        LOOP
            EXIT WHEN v_remaining <= 0;
            v_key := v_b.id::text;
            v_give := least(v_remaining, v_b.room - coalesce((v_used ->> v_key)::numeric, 0));
            CONTINUE WHEN v_give <= 0;
            v_remaining := v_remaining - v_give;
            v_used := v_used || jsonb_build_object(v_key, coalesce((v_used ->> v_key)::numeric, 0) + v_give);
            IF v_p.payment_date <= v_b.due_date THEN
                -- a payment reaches a bill once in its walk, so one row per (payment, bill)
                payment_id := v_p.id;
                bill_id := v_b.id;
                covered := v_give;
                RETURN NEXT;
            END IF;
        END LOOP;
    END LOOP;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.payment_cover(p_unit_id UUID, p_payment_ids UUID[], p_paid_on DATE DEFAULT NULL)
RETURNS TABLE (bill_id UUID, covered NUMERIC) AS $$
    SELECT c.bill_id, sum(c.covered) FROM payment_cover_lines(p_unit_id, p_payment_ids, p_paid_on) c
    GROUP BY c.bill_id HAVING sum(c.covered) > 0
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The society's late fee on what was left unpaid at the due date: a flat fee in full if anything is, a percentage
-- on that part, none for 'none'
CREATE OR REPLACE FUNCTION public.late_fee_amount(p_society_id UUID, p_uncovered NUMERIC)
RETURNS NUMERIC AS $$
    SELECT coalesce((
        SELECT CASE s.late_fee_type
                   WHEN 'flat' THEN CASE WHEN p_uncovered > 0 THEN s.late_fee_amount ELSE 0 END
                   WHEN 'percentage' THEN round(greatest(p_uncovered, 0) * s.late_fee_amount / 100, 2)
                   ELSE 0
               END
        FROM society_settings s WHERE s.society_id = p_society_id), 0)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- Charge one bill's late fee, as the nightly run does: on its balance before the fee less what these pending
-- payments cover on time (payment_cover_lines). A part cover is held on the bill (late_fee_held, late_fee_charged_on)
-- so that rejecting one of those payments later charges the fee on its rupees too. Nothing to charge (fully covered, or
-- the society charges no fee) leaves late_fee_applied_at empty for the next night. The fee posts to the books through
-- trg_ledger_bill_late_fee (bill.late_fee, Dr 1200 / Cr 4100). Returns the fee charged.
CREATE OR REPLACE FUNCTION public.late_fee_charge(p_bill_id UUID, p_payment_ids UUID[])
RETURNS NUMERIC AS $$
DECLARE
    v_bill bills%ROWTYPE;
    v_held JSONB;
    v_covered NUMERIC;
    v_base NUMERIC;
    v_fee NUMERIC;
BEGIN
    SELECT * INTO v_bill FROM bills WHERE id = p_bill_id FOR UPDATE;
    IF NOT FOUND OR v_bill.late_fee_applied_at IS NOT NULL OR v_bill.is_opening_balance
       OR coalesce((SELECT late_fee_type FROM society_settings WHERE society_id = v_bill.society_id), 'none') = 'none' THEN
        RETURN 0;
    END IF;
    SELECT coalesce(jsonb_object_agg(c.payment_id::text, c.covered), '{}'::jsonb), coalesce(sum(c.covered), 0)
    INTO v_held, v_covered
    FROM payment_cover_lines(v_bill.unit_id, coalesce(p_payment_ids, '{}')) c
    WHERE c.bill_id = p_bill_id;
    v_base := greatest(greatest(v_bill.balance_due - v_bill.interest_or_late_fee, 0) - v_covered, 0);
    v_fee := late_fee_amount(v_bill.society_id, v_base);
    IF v_fee <= 0 THEN
        RETURN 0;
    END IF;

    INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
    VALUES (p_bill_id, 'Late payment charge', 1, v_fee, v_fee, v_fee);
    UPDATE bills
    SET status = 'overdue',
        interest_or_late_fee = interest_or_late_fee + v_fee,
        total_amount = total_amount + v_fee,
        balance_due = balance_due + v_fee,
        late_fee_applied_at = timezone('utc'::text, now()),
        late_fee_held = v_held,
        late_fee_charged_on = v_base,
        updated_at = timezone('utc'::text, now())
    WHERE id = p_bill_id;
    RETURN v_fee;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A bill charged while pending payments covered part of it: each held payment now rejected (bounced, withdrawn) adds
-- its rupees to what the fee is on, and the bill is charged the fee on that less the fee already on it (an on-time
-- payment verified since with no waiver took its rupees off, payment_verify); one verified is settled (its rupees
-- were on time). Posted as bill.late_fee_added (Dr 1200 / Cr 4100, the flat as party), one journal per bill and
-- payment: bill.late_fee is posted once per bill, so its trigger does not post this. A bill already paid opens again
-- for the fee. Returns (bills, rupees) added.
CREATE OR REPLACE FUNCTION public.late_fee_top_ups(p_society_id UUID)
RETURNS TABLE (bills_charged INT, total NUMERIC) AS $$
DECLARE
    v_bill bills%ROWTYPE;
    v_h RECORD;
    v_held JSONB;
    v_base NUMERIC;
    v_step NUMERIC;
    v_add NUMERIC;
    v_charged NUMERIC;
    v_posted BOOLEAN;
BEGIN
    bills_charged := 0;
    total := 0;
    FOR v_bill IN
        SELECT * FROM bills
        WHERE society_id = p_society_id AND late_fee_held <> '{}'::jsonb AND status <> 'cancelled'
        ORDER BY due_date, bill_date, bill_number
        FOR UPDATE
    LOOP
        v_held := v_bill.late_fee_held;
        v_base := coalesce(v_bill.late_fee_charged_on, 0);
        v_charged := v_bill.interest_or_late_fee;
        v_add := 0;
        v_posted := EXISTS (SELECT 1 FROM journal_entries j WHERE j.society_id = p_society_id
                            AND j.reference_event_type = 'bill.late_fee' AND j.reference_event_id = v_bill.id);
        FOR v_h IN
            SELECT e.key, e.value::numeric AS rupees, p.status, p.payment_number
            FROM jsonb_each_text(v_bill.late_fee_held) e LEFT JOIN payments p ON p.id = e.key::uuid
            ORDER BY p.payment_date, p.created_at, e.key
        LOOP
            CONTINUE WHEN v_h.status = 'pending_verification';
            v_held := v_held - v_h.key;
            CONTINUE WHEN v_h.status = 'verified';
            -- the fee on all that was not paid on time, less the fee already on the bill
            v_base := v_base + v_h.rupees;
            v_step := late_fee_amount(p_society_id, greatest(v_base, 0)) - v_charged;
            CONTINUE WHEN v_step <= 0;
            v_charged := v_charged + v_step;
            v_add := v_add + v_step;
            IF v_posted THEN
                PERFORM post_journal(p_society_id, current_date, 'bill.late_fee_added', md5(v_bill.id::text || v_h.key)::uuid,
                    'Late payment charge on bill ' || v_bill.bill_number || ': payment ' || coalesce(v_h.payment_number, v_h.key)
                        || ' that covered ' || inr_text(v_h.rupees) || ' of it on time was not received',
                    jsonb_build_array(
                        jsonb_build_object('code', '1200', 'amount', v_step, 'party', v_bill.unit_id::text),
                        jsonb_build_object('code', '4100', 'amount', -v_step)));
            END IF;
        END LOOP;

        IF v_add > 0 THEN
            INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
            VALUES (v_bill.id, 'Late payment charge', 1, v_add, v_add, v_add);
            bills_charged := bills_charged + 1;
            total := total + v_add;
        END IF;
        UPDATE bills
        SET late_fee_held = v_held,
            late_fee_charged_on = v_base,
            interest_or_late_fee = interest_or_late_fee + v_add,
            total_amount = total_amount + v_add,
            balance_due = balance_due + v_add,
            status = CASE WHEN v_add > 0 THEN 'overdue' ELSE status END,
            updated_at = timezone('utc'::text, now())
        WHERE id = v_bill.id;
    END LOOP;
    RETURN NEXT;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 010_launch.sql; + the fee is on what the flat's pending payments dated on or before the due date do not
-- cover (late_fee_charge). With nothing to charge, late_fee_applied_at stays empty, so if such a payment is rejected
-- the next night charges the fee; a part cover rejected since its fee was charged is charged first (late_fee_top_ups).
-- Same signature: apply_late_fees, apply_late_fees_all and the cron job are as before.
CREATE OR REPLACE FUNCTION public.run_late_fees(p_society_id UUID, p_as_of DATE)
RETURNS JSONB AS $$
DECLARE
    v_bill RECORD;
    v_fee NUMERIC;
    v_marked INT := 0;
    v_fees INT := 0;
    v_fee_total NUMERIC := 0;
BEGIN
    -- the fee on part covers that fell away, before this night's walk (an older bill's fee comes first, P13)
    SELECT t.bills_charged, t.total INTO v_fees, v_fee_total FROM late_fee_top_ups(p_society_id) t;

    FOR v_bill IN
        SELECT * FROM bills
        WHERE society_id = p_society_id
          AND due_date < p_as_of
          AND balance_due > 0
          AND status IN ('issued', 'partially_paid', 'overdue')
          AND NOT is_opening_balance
        -- a flat's older bill gets its fee before the cover walk reaches the later one (P13)
        ORDER BY due_date, bill_date, bill_number
        FOR UPDATE
    LOOP
        IF v_bill.status <> 'overdue' THEN
            v_marked := v_marked + 1;
        END IF;

        v_fee := late_fee_charge(v_bill.id, ARRAY(
                     SELECT p.id FROM payments p
                     WHERE p.society_id = p_society_id AND p.unit_id = v_bill.unit_id AND p.status = 'pending_verification'));
        IF v_fee > 0 THEN
            v_fees := v_fees + 1;
            v_fee_total := v_fee_total + v_fee;
        END IF;

        UPDATE bills SET status = 'overdue', updated_at = timezone('utc'::text, now()) WHERE id = v_bill.id;
    END LOOP;

    -- audit_logs.user_id is required; the nightly job runs without a user
    IF (v_marked > 0 OR v_fees > 0) AND auth.uid() IS NOT NULL THEN
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (p_society_id, auth.uid(), 'bills.late_fees_applied', 'society', p_society_id::text,
                jsonb_build_object('marked_overdue', v_marked, 'late_fees', v_fees, 'total', v_fee_total, 'as_of', p_as_of));
    END IF;

    RETURN jsonb_build_object('marked_overdue', v_marked, 'late_fees_applied', v_fees, 'late_fee_total', v_fee_total);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The bank statement paths (spec anti-goal 2, P21): a UPI or net banking payment the bank credited more than a day
-- after a bill's due date was late for that bill, whatever date the member typed. A past-due bill whose late fee was
-- skipped (the typed date covered it) is charged the fee now, before the payment is allocated, posted as the nightly
-- run posts it. The bank line is the evidence, so no UPI or net banking entry's typed date covers it here; an on-time
-- pending payment gets its share back as the waiver when it is verified. A cheque is exempt: its date is the handover,
-- so the flat's pending cheques dated on time do cover the bill (held, as the nightly run holds them). One day's grace
-- covers net banking that settles the next day. Returns the fee charged.
CREATE OR REPLACE FUNCTION public.late_fee_by_bank_date(p_payment_id UUID, p_paid_on DATE)
RETURNS NUMERIC AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_b RECORD;
    v_total NUMERIC := 0;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id;
    IF NOT FOUND OR p_paid_on IS NULL OR v_payment.status <> 'pending_verification'
       OR v_payment.payment_method NOT IN ('upi', 'neft_rtgs') THEN
        RETURN 0;
    END IF;
    FOR v_b IN
        SELECT id FROM bills
        WHERE society_id = v_payment.society_id AND unit_id = v_payment.unit_id
          AND status IN ('issued', 'partially_paid', 'overdue') AND balance_due > 0 AND NOT is_opening_balance
          AND late_fee_applied_at IS NULL
          AND due_date < current_date
          AND p_paid_on > due_date + 1
        ORDER BY due_date, bill_date, bill_number
    LOOP
        v_total := v_total + late_fee_charge(v_b.id, ARRAY(
                       SELECT p.id FROM payments p
                       WHERE p.society_id = v_payment.society_id AND p.unit_id = v_payment.unit_id
                         AND p.status = 'pending_verification' AND p.payment_method = 'cheque'));
    END LOOP;
    RETURN v_total;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The waiver a pending payment earns: for each bill it covers on time that already carries a late fee, the fee less
-- what the run would charge on what this payment leaves uncovered. The whole fee when it covers the bill's balance
-- before the fee; the covered share of a percentage fee; nothing for a flat fee on a part payment. p_paid_on: the date
-- the payment counts as paid (default its own payment_date; the bank line's date on the bank statement paths).
DROP FUNCTION IF EXISTS public.late_fee_waiver_lines(UUID);
CREATE OR REPLACE FUNCTION public.late_fee_waiver_lines(p_payment_id UUID, p_paid_on DATE DEFAULT NULL)
RETURNS TABLE (bill_id UUID, bill_number TEXT, amount NUMERIC) AS $$
    SELECT x.id, x.bill_number, x.amount
    FROM (
        SELECT b.id, b.bill_number::text AS bill_number, b.due_date, b.bill_date,
               greatest(b.interest_or_late_fee
                        - late_fee_amount(b.society_id, greatest(b.balance_due - b.interest_or_late_fee, 0) - c.covered), 0) AS amount
        FROM payments p
        CROSS JOIN LATERAL payment_cover(p.unit_id, ARRAY[p.id], p_paid_on) c
        JOIN bills b ON b.id = c.bill_id
        WHERE p.id = p_payment_id AND p.status = 'pending_verification'
          AND b.late_fee_applied_at IS NOT NULL AND b.interest_or_late_fee > 0
    ) x
    WHERE x.amount > 0
    ORDER BY x.due_date, x.bill_date, x.bill_number
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The verify dialog's offer: [{bill_id, bill_number, amount}] ("Remove ₹X of the late fee on bill B-…")
CREATE OR REPLACE FUNCTION public.payment_late_fee_waiver(p_payment_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_society UUID;
BEGIN
    SELECT society_id INTO v_society FROM payments WHERE id = p_payment_id;
    IF v_society IS NULL OR NOT can_keep_books(v_society) THEN
        RAISE EXCEPTION 'Only the committee or the Accountant can verify payments';
    END IF;
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('bill_id', w.bill_id, 'bill_number', w.bill_number, 'amount', w.amount))
        FROM late_fee_waiver_lines(p_payment_id) w), '[]'::jsonb);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The waiver in the books, as ledger_post_late_fee posts the fee, reversed: Dr 4100 / Cr 1200 for each bill, the
-- flat as party. One journal per payment (event id = the payment): a bill can be waived again by a later payment.
-- p_paid_on: the date the waiver went by, named in the narration (the bank's date when it differs from the payment's).
DROP FUNCTION IF EXISTS public.ledger_post_late_fee_waiver(UUID, JSONB);
CREATE OR REPLACE FUNCTION public.ledger_post_late_fee_waiver(p_payment_id UUID, p_waivers JSONB, p_paid_on DATE DEFAULT NULL)
RETURNS UUID AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_lines JSONB := '[]'::jsonb;
    v_w RECORD;
    v_numbers TEXT;
BEGIN
    SELECT * INTO v_payment FROM payments WHERE id = p_payment_id;
    IF NOT FOUND OR jsonb_array_length(coalesce(p_waivers, '[]'::jsonb)) = 0 THEN
        RETURN NULL;
    END IF;
    FOR v_w IN SELECT * FROM jsonb_to_recordset(p_waivers) AS x(bill_id UUID, bill_number TEXT, amount NUMERIC) LOOP
        v_lines := v_lines || jsonb_build_array(
            jsonb_build_object('code', '4100', 'amount', v_w.amount,
                               'narration', 'Late payment charge on bill ' || v_w.bill_number || ' waived'),
            jsonb_build_object('code', '1200', 'amount', -v_w.amount, 'party', v_payment.unit_id::text,
                               'narration', 'Late payment charge on bill ' || v_w.bill_number || ' waived'));
    END LOOP;
    SELECT string_agg(x ->> 'bill_number', ', ') INTO v_numbers FROM jsonb_array_elements(p_waivers) x;
    RETURN post_journal(
        v_payment.society_id, current_date, 'bill.late_fee_waived', p_payment_id,
        'Late payment charge waived on bill ' || v_numbers || ': payment ' || v_payment.payment_number
            || CASE WHEN p_paid_on IS NOT NULL AND p_paid_on <> v_payment.payment_date
                    THEN ' credited in the bank on ' || to_char(p_paid_on, 'DD-MM-YYYY')
                    ELSE ' dated ' || to_char(v_payment.payment_date, 'DD-MM-YYYY') END
            || ' was on time',
        v_lines
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Cancelling a bill takes off the late fee still on it: the fee charged (bill.late_fee and any bill.late_fee_added)
-- less what verifying payments waived (bill.late_fee_waived, keyed by the payment). ledger_reverse of bill.late_fee
-- alone would undo a fee already waived, or leave a fee added later. Dr 4100 / Cr 1200, the flat as party.
-- p_fee: the bill's interest_or_late_fee before it was cancelled. A bill whose fee never reached the books posts nothing.
CREATE OR REPLACE FUNCTION public.ledger_cancel_late_fee(p_bill_id UUID, p_fee NUMERIC, p_narration TEXT)
RETURNS UUID AS $$
DECLARE
    v_bill bills%ROWTYPE;
BEGIN
    SELECT * INTO v_bill FROM bills WHERE id = p_bill_id;
    IF NOT FOUND OR coalesce(p_fee, 0) <= 0 OR NOT EXISTS (
        SELECT 1 FROM journal_entries j WHERE j.society_id = v_bill.society_id
          AND j.reference_event_type = 'bill.late_fee' AND j.reference_event_id = p_bill_id) THEN
        RETURN NULL;
    END IF;
    RETURN post_journal(v_bill.society_id, current_date, 'bill.late_fee_cancelled', p_bill_id, p_narration,
        jsonb_build_array(
            jsonb_build_object('code', '1200', 'amount', -p_fee, 'party', v_bill.unit_id::text),
            jsonb_build_object('code', '4100', 'amount', p_fee)));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 011_integrity.sql; + the late fee still on the bill is reversed (ledger_cancel_late_fee), not bill.late_fee
CREATE OR REPLACE FUNCTION public.cancel_bill(p_bill_id UUID, p_reason TEXT)
RETURNS JSONB AS $$
DECLARE
    v_bill bills%ROWTYPE;
BEGIN
    SELECT * INTO v_bill FROM bills WHERE id = p_bill_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Bill not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_admin(v_bill.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can cancel bills';
    END IF;
    IF length(trim(coalesce(p_reason, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required to cancel a bill';
    END IF;
    IF v_bill.status = 'cancelled' THEN
        RAISE EXCEPTION 'Bill is already cancelled';
    END IF;
    IF v_bill.is_opening_balance THEN
        RAISE EXCEPTION 'Opening-balance arrears cannot be cancelled here; ask your CA for a correcting entry';
    END IF;
    IF v_bill.amount_paid > 0 OR EXISTS (SELECT 1 FROM payment_allocations WHERE bill_id = p_bill_id) THEN
        RAISE EXCEPTION 'This bill already has payments against it and cannot be cancelled';
    END IF;

    UPDATE bills SET status = 'cancelled', balance_due = 0, late_fee_held = '{}'::jsonb, updated_at = timezone('utc'::text, now())
    WHERE id = p_bill_id;

    PERFORM ledger_reverse(v_bill.society_id, 'bill.issued', v_bill.id, 'bill.cancelled', current_date,
                           'Bill ' || v_bill.bill_number || ' cancelled: ' || trim(p_reason));
    PERFORM ledger_cancel_late_fee(v_bill.id, v_bill.interest_or_late_fee, 'Late fee on bill ' || v_bill.bill_number || ' cancelled');

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, reason)
    VALUES (v_bill.society_id, auth.uid(), 'bill.cancelled', 'bill', p_bill_id::text,
            jsonb_build_object('bill_number', v_bill.bill_number, 'total', v_bill.total_amount, 'status', v_bill.status), trim(p_reason));

    RETURN jsonb_build_object('status', 'cancelled', 'bill_number', v_bill.bill_number);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 043_transfer.sql; + the late fee still on the bill is reversed (ledger_cancel_late_fee): a fee waived when an
-- on-time payment was verified is not reversed a second time
CREATE OR REPLACE FUNCTION public.cancel_flat_charge(p_bill_id UUID, p_reason TEXT)
RETURNS VOID AS $$
DECLARE
    v_bill bills%ROWTYPE;
    v_allocated NUMERIC;
    v_left NUMERIC;
    v_back NUMERIC;
    v_adv RECORD;
BEGIN
    SELECT * INTO v_bill FROM bills WHERE id = p_bill_id FOR UPDATE;
    IF NOT FOUND OR v_bill.status = 'cancelled' THEN
        RETURN;
    END IF;
    IF v_bill.amount_paid > 0 THEN
        SELECT coalesce(sum(amount), 0) INTO v_allocated FROM payment_allocations WHERE bill_id = p_bill_id;
        -- the rest came from opening advances (ledger_apply_advance uses them first); put it back, newest first
        v_left := greatest(v_bill.amount_paid - v_allocated, 0);
        FOR v_adv IN SELECT id, amount - remaining AS used FROM opening_advances
                     WHERE unit_id = v_bill.unit_id AND remaining < amount ORDER BY created_at DESC FOR UPDATE LOOP
            EXIT WHEN v_left <= 0;
            v_back := least(v_adv.used, v_left);
            UPDATE opening_advances SET remaining = remaining + v_back WHERE id = v_adv.id;
            v_left := v_left - v_back;
        END LOOP;
        DELETE FROM payment_allocations WHERE bill_id = p_bill_id;
        PERFORM post_journal(v_bill.society_id, current_date, 'advance.returned', v_bill.id,
            'Paid on bill ' || v_bill.bill_number || ' back to the flat''s advance: ' || p_reason,
            jsonb_build_array(
                jsonb_build_object('code', '1200', 'amount', v_bill.amount_paid, 'party', v_bill.unit_id::text),
                jsonb_build_object('code', '2300', 'amount', -v_bill.amount_paid, 'party', v_bill.unit_id::text)));
    END IF;
    UPDATE bills SET status = 'cancelled', amount_paid = 0, balance_due = 0, late_fee_held = '{}'::jsonb,
                     updated_at = timezone('utc'::text, now()) WHERE id = p_bill_id;
    PERFORM ledger_reverse(v_bill.society_id, 'bill.issued', v_bill.id, 'bill.cancelled', current_date,
                           'Bill ' || v_bill.bill_number || ' cancelled: ' || p_reason);
    PERFORM ledger_cancel_late_fee(v_bill.id, v_bill.interest_or_late_fee, 'Late fee on bill ' || v_bill.bill_number || ' cancelled');
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, reason)
    VALUES (v_bill.society_id, auth.uid(), 'bill.cancelled', 'bill', p_bill_id::text,
            jsonb_build_object('bill_number', v_bill.bill_number, 'total', v_bill.total_amount, 'status', v_bill.status,
                               'paid_back_to_advance', v_bill.amount_paid), p_reason);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 9b. NOTIFICATIONS SAY HOW THE FLAT PAID
--     from 030_notifications.sql. Who hears a payment is waiting: whoever can
--     verify it (the committee admins, the Accountant, a CA with the accounts
--     permission), never the one who entered it. Committee cash and bank
--     statement receipts are verified in the same call as they are inserted,
--     so the insert is silent and the verification tells the member
--     "Payment recorded". A payment the member withdrew tells nobody.
--     (notify_users still delivers only to active society members.)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.payment_verifier_ids(p_society_id UUID)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(DISTINCT u), '{}'::uuid[]) FROM (
        SELECT unnest(committee_admin_ids(p_society_id)) AS u
        UNION
        SELECT m.user_id FROM society_memberships m
        WHERE m.society_id = p_society_id AND m.is_active AND m.is_accountant
        UNION
        SELECT a.professional_user_id FROM society_professional_access a
        WHERE a.society_id = p_society_id AND a.status = 'active'
          AND (a.expires_at IS NULL OR a.expires_at > now()) AND a.permissions ? 'manage_accounts'
    ) x
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.trg_notify_payment()
RETURNS TRIGGER AS $$
DECLARE
    v_flat TEXT := coalesce((SELECT unit_number FROM units WHERE id = NEW.unit_id), '');
    v_entered UUID := coalesce(NEW.entered_by, NEW.user_id);
    v_verifiers UUID[];
    v_title TEXT;
BEGIN
    IF TG_OP = 'INSERT' AND NEW.status = 'pending_verification' THEN
        -- committee cash and bank statement receipts are verified in the same call
        IF NEW.entered_as = 'committee' AND NEW.payment_method <> 'cheque' THEN
            RETURN NULL;
        END IF;
        v_verifiers := array_remove(payment_verifier_ids(NEW.society_id), v_entered);
        IF NEW.payment_method = 'cash' AND NEW.received_by_user_id IS NOT NULL THEN
            v_verifiers := array_remove(v_verifiers, NEW.received_by_user_id);
            IF NEW.received_by_user_id IS DISTINCT FROM v_entered THEN
                PERFORM notify_users(NEW.society_id, ARRAY[NEW.received_by_user_id], 'payment_to_verify',
                    'Cash from Flat ' || v_flat || ': ' || money_text(NEW.amount),
                    'Did you receive it? Verify it in Payments.', 'payments', NEW.id);
            END IF;
        END IF;
        v_title := CASE NEW.payment_method WHEN 'cheque' THEN 'Cheque to clear' WHEN 'cash' THEN 'Cash to confirm' ELSE 'Payment to verify' END;
        PERFORM notify_users(NEW.society_id, v_verifiers, 'payment_to_verify',
            v_title || ': Flat ' || v_flat || ' · ' || money_text(NEW.amount), NULL, 'payments', NEW.id);
    ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'verified' THEN
        PERFORM notify_users(NEW.society_id, ARRAY[NEW.user_id], 'payment_result',
            CASE WHEN NEW.payment_method = 'cheque' THEN 'Cheque cleared'
                 WHEN NEW.entered_as = 'committee' THEN 'Payment recorded'
                 ELSE 'Payment verified' END,
            money_text(NEW.amount) || ' for Flat ' || v_flat || coalesce(' · receipt ' || NEW.receipt_number, ''), 'payments', NEW.id);
    ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'rejected' THEN
        IF NEW.verification_notes IS NOT DISTINCT FROM 'Withdrawn by member' THEN
            RETURN NULL;
        END IF;
        IF NEW.payment_method = 'cheque' THEN
            PERFORM notify_users(NEW.society_id, ARRAY[NEW.user_id], 'payment_result', 'Cheque bounced',
                regexp_replace(coalesce(NEW.verification_notes, ''), '^Cheque bounced: ', ''), 'payments', NEW.id);
        ELSE
            PERFORM notify_users(NEW.society_id, ARRAY[NEW.user_id], 'payment_result', 'Payment rejected',
                money_text(NEW.amount) || ' for Flat ' || v_flat || coalesce(' · receipt ' || NEW.receipt_number, ''), 'payments', NEW.id);
        END IF;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
DROP TRIGGER IF EXISTS trg_notify_payment ON payments;
CREATE TRIGGER trg_notify_payment AFTER INSERT OR UPDATE OF status ON payments FOR EACH ROW EXECUTE FUNCTION public.trg_notify_payment();

-- ============================================================================
-- 10. PRIVILEGES
-- ============================================================================
REVOKE ALL ON FUNCTION public.payment_details_check(TEXT, NUMERIC, DATE, JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.withdraw_payment(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.payment_receivers(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.record_payment(UUID, TEXT, NUMERIC, DATE, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.verify_payment(UUID, BOOLEAN, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.verify_matched_payments(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.payment_verify(UUID, TEXT, BOOLEAN, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.match_bank_lines(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_bank_receipt(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_bank_receipt(UUID, UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.set_payment_bank(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_payment_bank(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_payment(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.payment_receivers(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment(UUID, TEXT, NUMERIC, DATE, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.verify_payment(UUID, BOOLEAN, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.verify_matched_payments(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.payment_cover(UUID, UUID[], DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.payment_cover_lines(UUID, UUID[], DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.late_fee_charge(UUID, UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.late_fee_top_ups(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.late_fee_by_bank_date(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ledger_cancel_late_fee(UUID, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_flat_charge(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_bill(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_bill(UUID, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.link_bank_line(UUID, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_bank_line(UUID, TEXT, UUID, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.late_fee_amount(UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.run_late_fees(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.late_fee_waiver_lines(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ledger_post_late_fee_waiver(UUID, JSONB, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.payment_late_fee_waiver(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payment_late_fee_waiver(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.payment_verifier_ids(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_notify_payment() FROM PUBLIC, anon, authenticated;

-- A CA who keeps the books (manage_accounts) needs the society's flats to record and read payments,
-- even without view_units.
DROP POLICY IF EXISTS units_select ON units;
CREATE POLICY units_select ON units
    FOR SELECT USING (
        is_platform_admin()
        OR has_society_membership(society_id)
        OR has_professional_permission(society_id, 'view_units')
        OR has_professional_permission(society_id, 'manage_accounts')
    );

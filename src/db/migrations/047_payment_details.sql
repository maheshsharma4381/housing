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
--   5. RLS: no direct insert; whoever keeps the books sees the payments
--   6. Privileges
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
                CASE WHEN p_method = 'cash' AND v_by IS NULL THEN trim(v_details ->> 'received_by_name') END,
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
-- 5. RLS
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
-- 6. PRIVILEGES
-- ============================================================================
REVOKE ALL ON FUNCTION public.payment_details_check(TEXT, NUMERIC, DATE, JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.withdraw_payment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_payment(UUID, TEXT, NUMERIC, DATE, JSONB, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_payment(UUID) TO authenticated;

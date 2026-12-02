-- ============================================================================
-- 051 TDS WHEN THE BILL IS CREDITED, AND THE AUDIT TRAIL
--   1. TDS is due when the bill is credited to the vendor or paid, whichever comes first (s.194C / 194J). An approved
--      vendor bill now credits the vendor (2000) with the net amount and TDS Payable (2200) with its TDS; a payment
--      moves only the money. Bills approved before this keep their way (TDS moves to 2200 when paid), and so do
--      opening and imported payables, which have no approval journal: expense_tds_booked() tells them apart.
--      Payables and the TDS register follow.
--   2. The audit trail: who changed what, for the committee and for a CA or auditor with the Audit trail
--      permission. A professional reads it through audit_trail(), which leaves out members' email, mobile and phone;
--      the table itself is the committee's.
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- 1. TDS ON CREDIT
-- ============================================================================
-- Did this bill's approval journal already credit its TDS to 2200?
CREATE OR REPLACE FUNCTION public.expense_tds_booked(p_expense_id UUID)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM journal_entries j JOIN ledger_entries l ON l.journal_entry_id = j.id JOIN accounts a ON a.id = l.account_id
        WHERE j.reference_event_type = 'expense.approved' AND j.reference_event_id = p_expense_id AND a.code = '2200' AND l.amount < 0)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expense_tds_booked(UUID) FROM PUBLIC, anon, authenticated;

-- from 026_opening_balance.sql; + the TDS goes to 2200 now and the vendor is credited with the net
CREATE OR REPLACE FUNCTION public.ledger_post_expense_accrual(p_expense_id UUID)
RETURNS UUID AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_vendor TEXT;
    v_gst_input NUMERIC;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id;
    IF NOT FOUND OR v_exp.status NOT IN ('approved', 'paid') OR v_exp.is_opening_balance THEN
        RETURN NULL;
    END IF;
    -- Expenses paid before accrual accounting were posted on payment (cash basis)
    IF EXISTS (SELECT 1 FROM journal_entries WHERE society_id = v_exp.society_id
               AND reference_event_type = 'expense.paid' AND reference_event_id = v_exp.id) THEN
        RETURN NULL;
    END IF;
    -- a bill already part-paid the old way (TDS moved with its payments) keeps that way
    IF v_exp.tds_deducted > 0 THEN
        RETURN NULL;
    END IF;
    SELECT name INTO v_vendor FROM vendors WHERE id = v_exp.vendor_id;
    v_gst_input := CASE WHEN v_exp.gst_claimable THEN v_exp.gst_amount ELSE 0 END;

    RETURN post_journal(
        v_exp.society_id, coalesce(v_exp.invoice_date, v_exp.approved_at::date, current_date), 'expense.approved', v_exp.id,
        coalesce(v_exp.voucher_number, v_exp.expense_number) || ': ' || v_exp.title || coalesce(' (' || v_vendor || ')', coalesce(' (' || v_exp.payee_name || ')', '')),
        jsonb_build_array(
            jsonb_build_object('code', expense_debit_code(v_exp.society_id, v_exp.category, v_exp.expense_type, v_exp.asset_account_code),
                               'amount', v_exp.subtotal + v_exp.gst_amount - v_gst_input),
            jsonb_build_object('code', '1300', 'amount', v_gst_input),
            jsonb_build_object('code', '2000', 'amount', -(v_exp.subtotal + v_exp.gst_amount - v_exp.tds_amount)),
            jsonb_build_object('code', '2200', 'amount', -v_exp.tds_amount)
        )
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.ledger_post_expense_accrual(UUID) FROM PUBLIC, anon, authenticated;

-- from 022_bank_ledgers.sql; + a bill whose TDS was credited on approval: Dr 2000 / Cr bank for the money only
CREATE OR REPLACE FUNCTION public.record_vendor_payment(
    p_expense_id UUID,
    p_amount NUMERIC,
    p_tds NUMERIC DEFAULT NULL,
    p_mode TEXT DEFAULT 'neft',
    p_reference TEXT DEFAULT NULL,
    p_paid_on DATE DEFAULT NULL,
    p_proof_url TEXT DEFAULT NULL,
    p_bank_account_id UUID DEFAULT NULL,
    p_bank_ledger_id UUID DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_mode TEXT := lower(trim(coalesce(p_mode, '')));
    v_paid_on DATE := coalesce(p_paid_on, current_date);
    v_amount NUMERIC := round(coalesce(p_amount, 0), 2);
    v_outstanding NUMERIC;
    v_tds_left NUMERIC;
    v_tds NUMERIC;
    v_settle NUMERIC;
    v_final BOOLEAN;
    v_limit NUMERIC;
    v_id UUID;
    v_number TEXT;
    v_bank UUID;
    v_tds_booked BOOLEAN;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_admin(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can record expense payments';
    END IF;
    IF v_exp.status <> 'approved' THEN
        RAISE EXCEPTION 'Only approved expenses can be paid (this one is %)', v_exp.status;
    END IF;
    IF v_mode NOT IN ('neft', 'upi', 'cheque', 'cash') THEN
        RAISE EXCEPTION 'Payment mode must be NEFT, UPI, cheque or cash';
    END IF;
    IF v_amount < 0 THEN
        RAISE EXCEPTION 'Amount cannot be negative';
    END IF;
    IF v_paid_on > current_date THEN
        RAISE EXCEPTION 'Payment date cannot be in the future';
    END IF;
    IF p_bank_account_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM bank_accounts WHERE id = p_bank_account_id AND society_id = v_exp.society_id
    ) THEN
        RAISE EXCEPTION 'Bank account not found for this society';
    END IF;
    -- 022: the bank the money left from (cash goes to Cash-in-Hand)
    IF v_mode = 'cash' THEN
        v_bank := NULL;
    ELSIF p_bank_ledger_id IS NOT NULL THEN
        IF NOT is_bank_ledger(v_exp.society_id, p_bank_ledger_id) THEN
            RAISE EXCEPTION 'Choose a bank ledger of this society';
        END IF;
        v_bank := p_bank_ledger_id;
    ELSE
        v_bank := default_bank_ledger(v_exp.society_id, 'payment');
    END IF;

    v_outstanding := v_exp.subtotal + v_exp.gst_amount - v_exp.amount_settled;
    v_tds_left := v_exp.tds_amount - v_exp.tds_deducted;
    v_tds := coalesce(round(p_tds, 2), v_tds_left);       -- default: deduct the remaining TDS now
    IF v_tds < 0 OR v_tds > v_tds_left THEN
        RAISE EXCEPTION 'TDS for this payment can be at most ₹%', v_tds_left;
    END IF;
    v_settle := v_amount + v_tds;
    IF v_settle <= 0 THEN
        RAISE EXCEPTION 'Enter the amount paid';
    END IF;
    IF v_settle > v_outstanding + 0.005 THEN
        RAISE EXCEPTION 'This is more than the ₹% still payable', v_outstanding;
    END IF;
    v_final := abs(v_settle - v_outstanding) < 0.005;
    IF v_final AND v_tds <> v_tds_left THEN
        RAISE EXCEPTION 'Deduct the remaining TDS ₹% with the final payment', v_tds_left;
    END IF;
    IF v_exp.invoice_status = 'none' AND v_mode = 'cash' THEN
        SELECT voucher_cash_limit INTO v_limit FROM society_settings WHERE society_id = v_exp.society_id;
        v_limit := coalesce(v_limit, 5000);
        IF v_amount > v_limit THEN
            RAISE EXCEPTION 'Cash payments without an invoice are limited to ₹% — pay by UPI or bank', v_limit;
        END IF;
    END IF;

    -- Safety net for rows approved outside the normal flow
    PERFORM ledger_post_expense_accrual(v_exp.id);
    -- 051: a bill whose approval already credited the TDS to 2200 pays only the money now; an older bill (or an
    -- opening or imported payable) still moves its TDS to 2200 with the payment
    v_tds_booked := expense_tds_booked(v_exp.id);

    v_number := 'VP-' || lpad(next_society_number(v_exp.society_id, 'vendor_payments', 'payment_number', 'VP-')::text, 4, '0');
    INSERT INTO vendor_payments (society_id, expense_id, payment_number, paid_on, amount, tds_amount, mode, reference,
                                 bank_account_id, proof_url, created_by, bank_ledger_id)
    VALUES (v_exp.society_id, v_exp.id, v_number, v_paid_on, v_amount, v_tds, v_mode,
            nullif(trim(coalesce(p_reference, '')), ''), p_bank_account_id, p_proof_url, auth.uid(), v_bank)
    RETURNING id INTO v_id;

    PERFORM post_journal(
        v_exp.society_id, v_paid_on, 'vendor_payment.recorded', v_id,
        'Payment ' || v_number || ' for ' || coalesce(v_exp.voucher_number, v_exp.expense_number) || ' (' || upper(v_mode)
            || coalesce(' ' || nullif(trim(coalesce(p_reference, '')), ''), '') || ')',
        jsonb_build_array(
            jsonb_build_object('code', '2000', 'amount', CASE WHEN v_tds_booked THEN v_amount ELSE v_settle END),
            jsonb_build_object('code', CASE WHEN v_mode = 'cash' THEN '1100' ELSE (SELECT code FROM accounts WHERE id = v_bank) END, 'amount', -v_amount),
            jsonb_build_object('code', '2200', 'amount', CASE WHEN v_tds_booked THEN 0 ELSE -v_tds END)
        )
    );

    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses
    SET amount_settled = amount_settled + v_settle,
        tds_deducted = tds_deducted + v_tds,
        payment_status = CASE WHEN v_final THEN 'paid' ELSE 'partial' END,
        status = CASE WHEN v_final THEN 'paid' ELSE status END,
        paid_date = CASE WHEN v_final THEN v_paid_on ELSE paid_date END,
        payment_reference = coalesce(nullif(trim(coalesce(p_reference, '')), ''), payment_reference),
        updated_at = timezone('utc'::text, now())
    WHERE id = v_exp.id;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), 'expense.payment_recorded', 'expense', v_exp.id::text,
            jsonb_build_object('payment_number', v_number, 'amount', v_amount, 'tds', v_tds, 'mode', v_mode,
                               'reference', p_reference, 'outstanding', v_outstanding - v_settle));

    RETURN jsonb_build_object(
        'payment_id', v_id,
        'payment_number', v_number,
        'settled', v_settle,
        'outstanding', round(v_outstanding - v_settle, 2),
        'status', CASE WHEN v_final THEN 'paid' ELSE 'partial' END
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.record_vendor_payment(UUID, NUMERIC, NUMERIC, TEXT, TEXT, DATE, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_vendor_payment(UUID, NUMERIC, NUMERIC, TEXT, TEXT, DATE, TEXT, UUID, UUID) TO authenticated;

-- from 050_audit_fixes_2.sql; + TDS credited on approval is not owed to the vendor
CREATE OR REPLACE FUNCTION public.payables_ageing(p_society_id UUID, p_as_of DATE DEFAULT current_date)
RETURNS TABLE (expense_id UUID, expense_number TEXT, payee TEXT, title TEXT, bill_date DATE, outstanding NUMERIC, days INT, bucket TEXT) AS $$
DECLARE
    v_as_of DATE := coalesce(p_as_of, current_date);
BEGIN
    IF NOT can_view_expenses(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    RETURN QUERY
    WITH b AS (
        SELECT e.*, coalesce(e.invoice_date, e.approved_at::date, e.created_at::date) AS d,
               e.subtotal + e.gst_amount - e.amount_settled
               + coalesce((SELECT sum(vp.amount + vp.tds_amount) FROM vendor_payments vp
                           WHERE vp.expense_id = e.id AND vp.status = 'recorded' AND vp.paid_on > v_as_of), 0)
               -- 051: TDS credited to 2200 on approval is not owed to the vendor (ledger 2000 holds the net)
               - CASE WHEN expense_tds_booked(e.id) THEN e.tds_amount - e.tds_deducted
                          + coalesce((SELECT sum(vp.tds_amount) FROM vendor_payments vp
                                      WHERE vp.expense_id = e.id AND vp.status = 'recorded' AND vp.paid_on > v_as_of), 0)
                      ELSE 0 END
               -- an older bill paid in one go, before vendor payments existed
               + CASE WHEN e.status = 'paid' AND e.paid_date > v_as_of
                           AND NOT EXISTS (SELECT 1 FROM vendor_payments vp WHERE vp.expense_id = e.id)
                      THEN e.amount_settled ELSE 0 END AS owed
        FROM expenses e
        WHERE e.society_id = p_society_id AND e.status IN ('approved', 'paid')
    )
    SELECT b.id, coalesce(b.voucher_number, b.expense_number)::text, coalesce(v.name, b.payee_name, '—')::text, b.title::text,
           b.d, b.owed::numeric, (v_as_of - b.d)::int,
           CASE WHEN v_as_of - b.d <= 30 THEN '0-30' WHEN v_as_of - b.d <= 60 THEN '31-60' WHEN v_as_of - b.d <= 90 THEN '61-90' ELSE '90+' END
    FROM b LEFT JOIN vendors v ON v.id = b.vendor_id
    WHERE b.d <= v_as_of AND b.owed > 0
    ORDER BY b.d;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.payables_ageing(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payables_ageing(UUID, DATE) TO authenticated;

-- from 050_audit_fixes_2.sql; + a bill whose TDS was credited on approval shows once, on that day (the TDS belongs to
-- the month and quarter of the credit); older bills keep one row per payment
CREATE OR REPLACE FUNCTION public.tds_register(p_society_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (paid_on DATE, reference TEXT, expense_number TEXT, vendor TEXT, pan TEXT, entity TEXT,
               section TEXT, rate NUMERIC, taxable NUMERIC, amount_paid NUMERIC, tds NUMERIC) AS $$
BEGIN
    IF NOT (can_view_expenses(p_society_id) OR can_view_financials(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    PERFORM require_feature(p_society_id, 'tds_register', 'The TDS register');
    RETURN QUERY
    SELECT vp.paid_on, vp.payment_number::text, e.expense_number::text, coalesce(v.name, e.payee_name)::text,
           vendor_pan(v.pan, v.gstin), pan_entity(vendor_pan(v.pan, v.gstin)), e.tds_section::text, e.tds_rate,
           round(e.subtotal * vp.tds_amount / nullif(e.tds_amount, 0), 2), vp.amount, vp.tds_amount
    FROM vendor_payments vp JOIN expenses e ON e.id = vp.expense_id LEFT JOIN vendors v ON v.id = e.vendor_id
    WHERE vp.society_id = p_society_id AND vp.status = 'recorded' AND vp.tds_amount > 0 AND vp.paid_on BETWEEN p_from AND p_to
      AND NOT expense_tds_booked(e.id)
    UNION ALL
    -- 051: a bill whose TDS was credited on approval: one row on the day it was credited
    SELECT j.entry_date, coalesce(e.invoice_number, e.voucher_number, e.expense_number)::text, e.expense_number::text,
           coalesce(v.name, e.payee_name)::text, vendor_pan(v.pan, v.gstin), pan_entity(vendor_pan(v.pan, v.gstin)),
           e.tds_section::text, e.tds_rate, e.subtotal, e.subtotal + e.gst_amount - e.tds_amount, e.tds_amount
    FROM expenses e JOIN journal_entries j ON j.society_id = e.society_id AND j.reference_event_type = 'expense.approved'
                                          AND j.reference_event_id = e.id
    LEFT JOIN vendors v ON v.id = e.vendor_id
    WHERE e.society_id = p_society_id AND e.status IN ('approved', 'paid') AND e.tds_amount > 0
      AND j.entry_date BETWEEN p_from AND p_to AND expense_tds_booked(e.id)
    UNION ALL
    SELECT e.paid_date, coalesce(e.payment_reference, '—')::text, e.expense_number::text, coalesce(v.name, e.payee_name)::text,
           vendor_pan(v.pan, v.gstin), pan_entity(vendor_pan(v.pan, v.gstin)), e.tds_section::text, e.tds_rate,
           e.subtotal, e.net_payable, e.tds_amount
    FROM expenses e LEFT JOIN vendors v ON v.id = e.vendor_id
    WHERE e.society_id = p_society_id AND e.status = 'paid' AND e.tds_amount > 0 AND e.paid_date BETWEEN p_from AND p_to
      AND NOT EXISTS (SELECT 1 FROM vendor_payments vp WHERE vp.expense_id = e.id)
    ORDER BY 1, 2;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.tds_register(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tds_register(UUID, DATE, DATE) TO authenticated;

-- ============================================================================
-- 2. THE AUDIT TRAIL
-- ============================================================================
-- A copy of a logged value without members' contact details (any key naming an email, mobile or phone, at any depth)
CREATE OR REPLACE FUNCTION public.strip_contacts(p JSONB)
RETURNS JSONB AS $$
BEGIN
    IF jsonb_typeof(p) = 'object' THEN
        RETURN coalesce((SELECT jsonb_object_agg(k, strip_contacts(v)) FROM jsonb_each(p) AS e(k, v)
                         WHERE k !~* '(email|mobile|phone)'), '{}'::jsonb);
    ELSIF jsonb_typeof(p) = 'array' THEN
        RETURN coalesce((SELECT jsonb_agg(strip_contacts(x) ORDER BY i)
                         FROM jsonb_array_elements(p) WITH ORDINALITY AS a(x, i)), '[]'::jsonb);
    END IF;
    RETURN p;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = public;
REVOKE ALL ON FUNCTION public.strip_contacts(JSONB) FROM PUBLIC, anon, authenticated;

-- The society's log, newest first, from p_from to p_to (inclusive, India dates), a page at a time; p_search matches the
-- action or the item. The committee sees it as logged; a CA or auditor with the Audit trail permission without contacts.
CREATE OR REPLACE FUNCTION public.audit_trail(p_society_id UUID, p_from DATE, p_to DATE, p_search TEXT DEFAULT NULL,
                                              p_offset INT DEFAULT 0, p_limit INT DEFAULT 200)
RETURNS TABLE (id UUID, at TIMESTAMPTZ, actor TEXT, action TEXT, entity_type TEXT, entity_id TEXT,
               old_value JSONB, new_value JSONB, reason TEXT) AS $$
DECLARE
    v_committee BOOLEAN := is_platform_admin() OR is_committee_viewer(p_society_id);
    v_search TEXT := nullif(trim(coalesce(p_search, '')), '');
BEGIN
    IF NOT (v_committee OR has_professional_permission(p_society_id, 'view_audit_logs')) THEN
        RAISE EXCEPTION 'You do not have access to this society''s audit trail';
    END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
        RAISE EXCEPTION 'Choose a date range';
    END IF;
    RETURN QUERY
    SELECT l.id, l.timestamp, coalesce(nullif(p.full_name, ''), CASE WHEN v_committee THEN p.email END, 'Someone')::text,
           l.action::text, l.entity_type::text, l.entity_id::text,
           CASE WHEN v_committee THEN l.old_value ELSE strip_contacts(l.old_value) END,
           CASE WHEN v_committee THEN l.new_value ELSE strip_contacts(l.new_value) END,
           l.reason
    FROM audit_logs l LEFT JOIN profiles p ON p.id = l.user_id
    WHERE l.society_id = p_society_id
      AND (l.timestamp AT TIME ZONE 'Asia/Kolkata')::date BETWEEN p_from AND p_to
      AND (v_search IS NULL OR l.action ILIKE '%' || v_search || '%' OR l.entity_type ILIKE '%' || v_search || '%'
           OR l.entity_id ILIKE '%' || v_search || '%')
    ORDER BY l.timestamp DESC, l.id
    OFFSET greatest(coalesce(p_offset, 0), 0) LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.audit_trail(UUID, DATE, DATE, TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.audit_trail(UUID, DATE, DATE, TEXT, INT, INT) TO authenticated;

-- from 002_rls_policies.sql; the table is the committee's (a read-only committee member included); a professional reads
-- the log through audit_trail(), without members' contact details
DROP POLICY IF EXISTS audit_logs_select ON audit_logs;
CREATE POLICY audit_logs_select ON audit_logs
    FOR SELECT USING (is_platform_admin() OR (society_id IS NOT NULL AND is_committee_viewer(society_id)));

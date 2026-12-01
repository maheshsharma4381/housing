-- ============================================================================
-- 050 AUDIT FIXES, PART 2 (December 2026 audit, the important findings)
--   1. Professionals: last year's audited figures are entered only by the committee or whoever keeps the books, and
--      never for a locked year; outside consultants no longer get members' emails in Member Dues; a CA whose grant
--      is revoked or expired loses their remarks and pending proposals; a remark is born open with no committee reply,
--      and only its author closes it.
--   2. Accounting: an opening payable is not moved to assets; depreciation is not charged again on a WDV brought in
--      at a year end, and an asset is sold only after the last year's depreciation; the comparatives use last year's
--      audited I&E and Balance Sheet lines separately; GST summary counts only bills and vendor bills; the TDS register
--      splits part-payments and counts challans by month; an approved expense leaves only through Void, and an edited
--      pending one loses its approvals.
--   3. Money: the statement deposit of a cheque already marked Cleared links to that cheque instead of a second payment.
--   4. Schedules: Member Dues and Payables are as at the chosen date; the Trial Balance shows this year's income and
--      expense with earlier years' surplus on one brought-forward line.
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- 1. PROFESSIONALS
-- ============================================================================
-- from 027_ca_workspace.sql; + only the committee or whoever keeps the books (CA / Accountant with manage_accounts,
-- the committee member who keeps the books), never for a locked year, and the old figures go to the audit log.
-- A read-only grant (Financial reports) used to overwrite the 'audited' previous-year column.
CREATE OR REPLACE FUNCTION public.save_prior_year_balances(p_society_id UUID, p_fy_end DATE, p_lines JSONB)
RETURNS JSONB AS $$
DECLARE
    v_line JSONB;
    v_code TEXT;
    v_amount NUMERIC;
    v_count INT := 0;
    v_sum NUMERIC := 0;
    v_old JSONB;
BEGIN
    IF NOT can_keep_books(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee or whoever keeps the books can enter last year''s figures';
    END IF;
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 OR p_fy_end >= current_date THEN
        RAISE EXCEPTION 'Choose a financial year that has ended (31 March)';
    END IF;
    IF books_locked_until(p_society_id) >= p_fy_end THEN
        RAISE EXCEPTION 'The books up to % are locked, so last year''s figures cannot change', to_char(books_locked_until(p_society_id), 'DD Mon YYYY');
    END IF;

    SELECT jsonb_object_agg(account_code, amount ORDER BY account_code) INTO v_old
    FROM prior_year_balances WHERE society_id = p_society_id AND fy_end = p_fy_end;
    DELETE FROM prior_year_balances WHERE society_id = p_society_id AND fy_end = p_fy_end;
    FOR v_line IN SELECT * FROM jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) LOOP
        v_code := v_line ->> 'code';
        v_amount := round(coalesce((v_line ->> 'amount')::numeric, 0), 2);
        CONTINUE WHEN v_amount = 0;
        IF NOT EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND code = v_code) THEN
            RAISE EXCEPTION 'Unknown account code %', v_code;
        END IF;
        INSERT INTO prior_year_balances (society_id, fy_end, account_code, amount, entered_by)
        VALUES (p_society_id, p_fy_end, v_code, v_amount, auth.uid());
        v_count := v_count + 1;
        v_sum := v_sum + v_amount;
    END LOOP;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (p_society_id, auth.uid(), 'reports.prior_year_saved', 'society', p_society_id::text,
            CASE WHEN v_old IS NOT NULL THEN jsonb_build_object('fy_end', p_fy_end, 'balances', v_old) END,
            jsonb_build_object('fy_end', p_fy_end, 'lines', v_count, 'difference', v_sum));
    RETURN jsonb_build_object('lines', v_count, 'difference', v_sum);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.save_prior_year_balances(UUID, DATE, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_prior_year_balances(UUID, DATE, JSONB) TO authenticated;

-- from 033_flat_bills.sql; + the member's email only for the committee (a CA or consultant sees the name)
CREATE OR REPLACE FUNCTION public.member_dues(p_society_id UUID, p_as_of DATE DEFAULT current_date)
RETURNS TABLE (
    unit_number TEXT, wing TEXT, owner_name TEXT, owner_email TEXT,
    bills_count INT, outstanding NUMERIC, oldest_due_date DATE, days_overdue INT
) AS $$
DECLARE
    v_contacts BOOLEAN;
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    v_contacts := is_platform_admin() OR is_committee_viewer(p_society_id);
    RETURN QUERY
    SELECT u.unit_number::TEXT, w.name::TEXT,
           coalesce(o.full_name, c.owner_name, 'Not joined yet')::TEXT, CASE WHEN v_contacts THEN o.email::TEXT END,
           count(*)::INT, sum(b.balance_due)::NUMERIC, min(b.due_date),
           greatest(p_as_of - min(b.due_date), 0)::INT
    FROM bills b
    JOIN units u ON u.id = b.unit_id
    JOIN wings w ON w.id = u.wing_id
    LEFT JOIN unit_owner_contacts c ON c.unit_id = u.id
    LEFT JOIN LATERAL (
        SELECT p.full_name, p.email FROM society_memberships m JOIN profiles p ON p.id = m.user_id
        WHERE m.unit_id = u.id AND m.role = 'resident_owner' AND m.is_active
        ORDER BY m.created_at LIMIT 1
    ) o ON true
    WHERE b.society_id = p_society_id
      AND b.balance_due > 0
      AND b.status IN ('issued', 'partially_paid', 'overdue')
    GROUP BY u.id, u.unit_number, w.name, o.full_name, o.email, c.owner_name
    ORDER BY sum(b.balance_due) DESC, u.unit_number;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.member_dues(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.member_dues(UUID, DATE) TO authenticated;

-- from 009_professional.sql; + the author reads and edits their remarks only while their grant is active
DROP POLICY IF EXISTS audit_remarks_select ON audit_remarks;
CREATE POLICY audit_remarks_select ON audit_remarks
    FOR SELECT USING (is_platform_admin() OR is_society_admin(society_id)
                      OR (author_id = auth.uid() AND has_active_professional_grant(society_id)));
DROP POLICY IF EXISTS audit_remarks_update ON audit_remarks;
CREATE POLICY audit_remarks_update ON audit_remarks
    FOR UPDATE USING (is_society_admin(society_id) OR (author_id = auth.uid() AND has_active_professional_grant(society_id)))
    WITH CHECK (is_society_admin(society_id) OR (author_id = auth.uid() AND has_active_professional_grant(society_id)));

-- A new remark is open, with no committee reply (a CA could insert one 'answered' by a committee member)
CREATE OR REPLACE FUNCTION public.audit_remarks_new()
RETURNS TRIGGER AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;
    NEW.status := 'open';
    NEW.response := NULL;
    NEW.responded_by := NULL;
    NEW.responded_at := NULL;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.audit_remarks_new() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_audit_remarks_new ON audit_remarks;
CREATE TRIGGER trg_audit_remarks_new BEFORE INSERT ON audit_remarks
    FOR EACH ROW EXECUTE FUNCTION public.audit_remarks_new();

-- from 009_professional.sql; + only the professional who raised a remark closes it (the committee answers it)
CREATE OR REPLACE FUNCTION public.audit_remarks_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_admin BOOLEAN := is_platform_admin() OR is_society_admin(OLD.society_id);
    v_author BOOLEAN := OLD.author_id = auth.uid();
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.society_id IS DISTINCT FROM OLD.society_id OR NEW.author_id IS DISTINCT FROM OLD.author_id THEN
        RAISE EXCEPTION 'Remark ownership cannot change';
    END IF;
    -- Committee responds; only the author edits the observation itself
    IF NOT v_author AND (NEW.remark IS DISTINCT FROM OLD.remark OR NEW.reference IS DISTINCT FROM OLD.reference
                         OR NEW.module IS DISTINCT FROM OLD.module OR NEW.severity IS DISTINCT FROM OLD.severity) THEN
        RAISE EXCEPTION 'Only the professional who wrote the remark can edit it';
    END IF;
    IF NOT v_author AND NOT is_platform_admin() AND NEW.status IS DISTINCT FROM OLD.status
       AND (NEW.status = 'closed' OR OLD.status = 'closed') THEN
        RAISE EXCEPTION 'Only the professional who raised the remark can close or reopen it';
    END IF;
    IF NOT v_admin AND (NEW.response IS DISTINCT FROM OLD.response) THEN
        RAISE EXCEPTION 'Only the society committee can respond to a remark';
    END IF;
    IF NOT v_admin AND NEW.status = 'responded' AND OLD.status <> 'responded' THEN
        RAISE EXCEPTION 'Only the society committee can respond to a remark';
    END IF;
    IF NEW.response IS DISTINCT FROM OLD.response AND NEW.response IS NOT NULL THEN
        NEW.responded_by := auth.uid();
        NEW.responded_at := timezone('utc'::text, now());
        IF NEW.status = 'open' THEN
            NEW.status := 'responded';
        END IF;
    ELSE
        NEW.responded_by := OLD.responded_by;
        NEW.responded_at := OLD.responded_at;
    END IF;
    NEW.updated_at := timezone('utc'::text, now());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 014_ca_workspace.sql; + the proposer must still have access, and the withdrawal is audit-logged
CREATE OR REPLACE FUNCTION public.withdraw_adjustment(p_proposal_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_p adjustment_proposals%ROWTYPE;
BEGIN
    SELECT * INTO v_p FROM adjustment_proposals WHERE id = p_proposal_id FOR UPDATE;
    IF NOT FOUND OR v_p.proposed_by <> auth.uid() OR NOT can_propose_adjustment(v_p.society_id) THEN
        RAISE EXCEPTION 'Proposal not found';
    END IF;
    IF v_p.status <> 'pending' THEN
        RAISE EXCEPTION 'This proposal is already %', v_p.status;
    END IF;
    UPDATE adjustment_proposals SET status = 'withdrawn', decided_at = timezone('utc'::text, now()) WHERE id = p_proposal_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value)
    VALUES (v_p.society_id, auth.uid(), 'adjustment.withdrawn', 'adjustment_proposal', p_proposal_id::text,
            jsonb_build_object('proposal_number', v_p.proposal_number, 'kind', v_p.kind));
    RETURN jsonb_build_object('status', 'withdrawn');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.withdraw_adjustment(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_adjustment(UUID) TO authenticated;

-- ============================================================================
-- 2. ACCOUNTING
-- ============================================================================
-- An opening payable was last year's expense: it sits only in the opening balance, so moving it to assets would
-- credit this year's expense head for money it never carried (a false surplus and an asset with no cost behind it).
CREATE OR REPLACE FUNCTION public.trg_capitalise_not_opening()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.kind = 'capitalise' AND EXISTS (SELECT 1 FROM expenses WHERE id = NEW.expense_id AND is_opening_balance) THEN
        RAISE EXCEPTION 'An opening payable belongs to an earlier year; correct the opening balance instead of moving it to assets';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_capitalise_not_opening() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_capitalise_not_opening ON adjustment_proposals;
CREATE TRIGGER trg_capitalise_not_opening BEFORE INSERT ON adjustment_proposals
    FOR EACH ROW EXECUTE FUNCTION public.trg_capitalise_not_opening();

-- from 027_ca_workspace.sql; + an asset brought in at its WDV as at a year end is not depreciated again for that
-- year or any year before it
CREATE OR REPLACE FUNCTION public.preview_depreciation(p_society_id UUID, p_fy_end DATE)
RETURNS TABLE (
    asset_id UUID, asset_number TEXT, name TEXT, account_code TEXT, put_to_use_date DATE,
    opening_wdv NUMERIC, additions NUMERIC, rate NUMERIC, half_rate BOOLEAN, depreciation NUMERIC, closing_wdv NUMERIC
) AS $$
DECLARE
    v_start DATE;
BEGIN
    IF NOT (is_platform_admin() OR can_view_financials(p_society_id) OR has_professional_permission(p_society_id, 'view_expenses')
             OR can_manage_accounts(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s assets';
    END IF;
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 THEN
        RAISE EXCEPTION 'A financial year ends on 31 March';
    END IF;
    v_start := (p_fy_end - interval '1 year' + interval '1 day')::date;

    RETURN QUERY
    WITH acc AS (
        SELECT l.asset_id AS id, sum(l.amount) AS dep
        FROM depreciation_lines l JOIN depreciation_runs r ON r.id = l.run_id
        WHERE r.society_id = p_society_id AND r.fy_end < v_start
        GROUP BY l.asset_id
    ), base AS (
        SELECT a.*, coalesce(acc.dep, 0) AS acc_dep,
               (a.opening_as_of IS NULL AND a.put_to_use_date >= v_start) AS is_addition
        FROM fixed_assets a LEFT JOIN acc ON acc.id = a.id
        WHERE a.society_id = p_society_id AND a.status = 'active' AND a.put_to_use_date <= p_fy_end
          AND (a.opening_as_of IS NULL OR a.opening_as_of < p_fy_end)
    ), calc AS (
        SELECT b.*,
               CASE WHEN b.is_addition THEN 0 ELSE greatest(coalesce(b.opening_wdv, b.cost) - b.acc_dep, 0) END AS wdv_open,
               CASE WHEN b.is_addition THEN b.cost ELSE 0 END AS adds,
               (b.is_addition AND (p_fy_end - b.put_to_use_date + 1) < 180) AS half
        FROM base b
    ), dep AS (
        SELECT c.*,
               least(c.wdv_open + c.adds,
                     round(CASE WHEN c.dep_method = 'slm' THEN coalesce(c.opening_wdv, c.cost) ELSE c.wdv_open + c.adds END
                           * c.dep_rate / 100 * CASE WHEN c.half THEN 0.5 ELSE 1 END, 0)) AS amount
        FROM calc c
    )
    SELECT d.id, d.asset_number::text, d.name::text, d.account_code::text, d.put_to_use_date,
           d.wdv_open, d.adds, d.dep_rate, d.half, d.amount, d.wdv_open + d.adds - d.amount
    FROM dep d
    ORDER BY d.asset_number;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.preview_depreciation(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_depreciation(UUID, DATE) TO authenticated;

-- An asset sold after a year end must carry that year's depreciation first: once sold it leaves the run, and the
-- missing depreciation would turn up as a loss on sale in the next year
CREATE OR REPLACE FUNCTION public.trg_dispose_after_depreciation()
RETURNS TRIGGER AS $$
DECLARE
    v_prev DATE;
BEGIN
    IF NEW.status <> 'disposed' OR OLD.status = 'disposed' OR NEW.disposed_on IS NULL THEN
        RETURN NEW;
    END IF;
    -- the last 31 March before the sale
    v_prev := fy_start_of(NEW.disposed_on) - 1;
    IF NOT EXISTS (SELECT 1 FROM depreciation_runs WHERE society_id = NEW.society_id AND fy_end = v_prev)
       AND EXISTS (SELECT 1 FROM preview_depreciation(NEW.society_id, v_prev) p WHERE p.asset_id = NEW.id AND p.depreciation > 0) THEN
        RAISE EXCEPTION 'Post depreciation for the year ending % first, then record the sale', to_char(v_prev, 'DD Mon YYYY');
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_dispose_after_depreciation() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_dispose_after_depreciation ON fixed_assets;
CREATE TRIGGER trg_dispose_after_depreciation BEFORE UPDATE OF status ON fixed_assets
    FOR EACH ROW EXECUTE FUNCTION public.trg_dispose_after_depreciation();

-- from 014_ca_workspace.sql; + the audited column is used only when last year's I&E lines were entered
-- (Balance Sheet lines alone no longer blank the I&E comparatives)
CREATE OR REPLACE FUNCTION public.income_expenditure_compare(p_society_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (type TEXT, code TEXT, name TEXT, current NUMERIC, previous NUMERIC, previous_source TEXT) AS $$
DECLARE
    v_prev_end DATE;
    v_audited BOOLEAN;
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    v_prev_end := fy_start_of(p_from) - 1;
    v_audited := EXISTS (SELECT 1 FROM prior_year_balances p JOIN accounts a ON a.society_id = p.society_id AND a.code = p.account_code
                         WHERE p.society_id = p_society_id AND p.fy_end = v_prev_end AND a.type IN ('income', 'expense'));

    RETURN QUERY
    WITH cur AS (
        SELECT l.account_id, sum(l.amount) AS amt FROM ledger_entries l
        WHERE l.society_id = p_society_id AND l.date BETWEEN p_from AND p_to GROUP BY 1
    ), prev_books AS (
        SELECT l.account_id, sum(l.amount) AS amt FROM ledger_entries l
        WHERE l.society_id = p_society_id AND l.date BETWEEN fy_start_of(v_prev_end) AND v_prev_end GROUP BY 1
    ), prev AS (
        SELECT a.id AS account_id, p.amount AS amt FROM prior_year_balances p
        JOIN accounts a ON a.society_id = p.society_id AND a.code = p.account_code
        WHERE v_audited AND p.society_id = p_society_id AND p.fy_end = v_prev_end
        UNION ALL
        SELECT account_id, amt FROM prev_books WHERE NOT v_audited
    )
    SELECT a.type::text, a.code::text, a.name::text,
           (CASE WHEN a.type = 'income' THEN -1 ELSE 1 END * coalesce(c.amt, 0))::numeric,
           (CASE WHEN a.type = 'income' THEN -1 ELSE 1 END * coalesce(pv.amt, 0))::numeric,
           CASE WHEN v_audited THEN 'audited' ELSE 'books' END
    FROM accounts a
    LEFT JOIN cur c ON c.account_id = a.id
    LEFT JOIN prev pv ON pv.account_id = a.id
    WHERE a.society_id = p_society_id AND a.type IN ('income', 'expense')
      AND (coalesce(c.amt, 0) <> 0 OR coalesce(pv.amt, 0) <> 0)
    ORDER BY a.type DESC, a.code;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- from 014_ca_workspace.sql; + the audited column is used only when last year's Balance Sheet lines were entered
-- (I&E lines alone used to blank every asset, liability and fund)
CREATE OR REPLACE FUNCTION public.balance_sheet_compare(p_society_id UUID, p_as_of DATE DEFAULT current_date)
RETURNS TABLE (type TEXT, code TEXT, name TEXT, current NUMERIC, previous NUMERIC, previous_source TEXT, previous_as_of DATE) AS $$
DECLARE
    v_prev_end DATE;
    v_audited BOOLEAN;
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    v_prev_end := fy_start_of(p_as_of) - 1;
    v_audited := EXISTS (SELECT 1 FROM prior_year_balances p JOIN accounts a ON a.society_id = p.society_id AND a.code = p.account_code
                         WHERE p.society_id = p_society_id AND p.fy_end = v_prev_end AND a.type IN ('asset', 'liability', 'equity'));

    RETURN QUERY
    WITH cur AS (
        SELECT l.account_id, sum(l.amount) AS amt FROM ledger_entries l
        WHERE l.society_id = p_society_id AND l.date <= p_as_of GROUP BY 1
    ), prev AS (
        SELECT a.id AS account_id, p.amount AS amt FROM prior_year_balances p
        JOIN accounts a ON a.society_id = p.society_id AND a.code = p.account_code
        WHERE v_audited AND p.society_id = p_society_id AND p.fy_end = v_prev_end
        UNION ALL
        SELECT l.account_id, sum(l.amount) FROM ledger_entries l
        WHERE NOT v_audited AND l.society_id = p_society_id AND l.date <= v_prev_end GROUP BY 1
    )
    SELECT a.type::text, a.code::text, a.name::text, coalesce(c.amt, 0)::numeric, coalesce(pv.amt, 0)::numeric,
           CASE WHEN v_audited THEN 'audited' ELSE 'books' END, v_prev_end
    FROM accounts a
    LEFT JOIN cur c ON c.account_id = a.id
    LEFT JOIN prev pv ON pv.account_id = a.id
    WHERE a.society_id = p_society_id AND (coalesce(c.amt, 0) <> 0 OR coalesce(pv.amt, 0) <> 0)
    ORDER BY a.code;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.income_expenditure_compare(UUID, DATE, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.balance_sheet_compare(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.income_expenditure_compare(UUID, DATE, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.balance_sheet_compare(UUID, DATE) TO authenticated;

-- from 014_ca_workspace.sql; output GST is what the bills charged and input is what vendor bills claimed. GST paid to
-- the government or set off (Dr 2100 / Cr 1300) no longer lowers them. Imported vouchers carry no event meaning, so
-- their credits to 2100 count as output and their debits to 1300 as input.
CREATE OR REPLACE FUNCTION public.gst_summary(p_society_id UUID, p_from DATE, p_to DATE)
RETURNS JSONB AS $$
DECLARE
    v_output NUMERIC;
    v_input NUMERIC;
    v_blocked NUMERIC;
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    SELECT -coalesce(sum(l.amount), 0) INTO v_output
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id JOIN journal_entries j ON j.id = l.journal_entry_id
    WHERE l.society_id = p_society_id AND a.code = '2100' AND l.date BETWEEN p_from AND p_to
      AND (j.reference_event_type LIKE 'bill.%' OR (j.reference_event_type LIKE 'import.%' AND l.amount < 0));
    SELECT coalesce(sum(l.amount), 0) INTO v_input
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id JOIN journal_entries j ON j.id = l.journal_entry_id
    WHERE l.society_id = p_society_id AND a.code = '1300' AND l.date BETWEEN p_from AND p_to
      AND (j.reference_event_type LIKE 'expense.%' OR (j.reference_event_type LIKE 'import.%' AND l.amount > 0));
    SELECT coalesce(sum(gst_amount), 0) INTO v_blocked FROM expenses
    WHERE society_id = p_society_id AND status IN ('approved', 'paid') AND NOT gst_claimable AND gst_amount > 0
      AND coalesce(invoice_date, approved_at::date) BETWEEN p_from AND p_to;
    RETURN jsonb_build_object('output_gst', v_output, 'input_claimed', v_input, 'input_not_claimed', v_blocked,
                              'net_payable', v_output - v_input);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.gst_summary(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gst_summary(UUID, DATE, DATE) TO authenticated;

-- from 015_saas_billing.sql; + a part-payment row shows its share of the bill's taxable amount, not the whole bill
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

-- TDS deposited for the months of a period (by the month the TDS belongs to, not the challan's payment date), for
-- anyone who can read the TDS register (tds_challans itself needs the expenses or ledger grant)
CREATE OR REPLACE FUNCTION public.tds_deposited(p_society_id UUID, p_from DATE, p_to DATE)
RETURNS NUMERIC AS $$
BEGIN
    IF NOT (can_view_expenses(p_society_id) OR can_view_financials(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    RETURN (SELECT coalesce(sum(amount), 0) FROM tds_challans
            WHERE society_id = p_society_id AND period_month BETWEEN date_trunc('month', p_from)::date AND p_to);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.tds_deposited(UUID, DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tds_deposited(UUID, DATE, DATE) TO authenticated;

-- An approved or paid expense has entries in the books: only void_expense (which reverses them) or the payment
-- workflow moves it on. 008 let a committee admin set it back to draft or pending (and then delete it), or mark it
-- voided, straight in the table. A pending expense whose amounts, party or head change loses the approvals given
-- for the old figures.
CREATE OR REPLACE FUNCTION public.trg_expense_status_rules()
RETURNS TRIGGER AS $$
BEGIN
    IF auth.uid() IS NULL OR coalesce(current_setting('sahvaas.expense_workflow', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    IF OLD.status IN ('approved', 'paid') AND NEW.status IS DISTINCT FROM OLD.status THEN
        RAISE EXCEPTION 'An approved expense is in the books: use Void, which reverses its entries';
    END IF;
    IF OLD.status = 'pending_approval' AND NEW.status = 'pending_approval'
       AND (NEW.subtotal, NEW.gst_amount, NEW.gst_claimable, NEW.tds_amount, NEW.vendor_id, NEW.payee_name, NEW.category,
            NEW.expense_type, NEW.asset_account_code, NEW.invoice_number, NEW.invoice_date, NEW.title)
           IS DISTINCT FROM
           (OLD.subtotal, OLD.gst_amount, OLD.gst_claimable, OLD.tds_amount, OLD.vendor_id, OLD.payee_name, OLD.category,
            OLD.expense_type, OLD.asset_account_code, OLD.invoice_number, OLD.invoice_date, OLD.title) THEN
        DELETE FROM expense_approvals WHERE expense_id = OLD.id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_expense_status_rules() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_expense_status_rules ON expenses;
CREATE TRIGGER trg_expense_status_rules BEFORE UPDATE ON expenses
    FOR EACH ROW EXECUTE FUNCTION public.trg_expense_status_rules();

-- ============================================================================
-- 3. MONEY
-- ============================================================================
-- from 048_statement_flat_code.sql; + a cheque the committee already marked Cleared by hand, of the same amount, from
-- the cheque's date up to 15 days later (the cheque match's window). It had no bank line, so its deposit on the
-- statement made a new payment by the flat's code, or a "Record & verify" suggestion by the sender's name: the same
-- money booked twice. Now that deposit links to (or is suggested as) the cheque itself. A pending cheque still links
-- only by its number (M4).
CREATE OR REPLACE FUNCTION public.flat_open_payments(p_unit_id UUID, p_line bank_transactions)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(p.id ORDER BY p.payment_date, p.created_at), '{}')
    FROM payments p
    WHERE p.society_id = p_line.society_id AND p.unit_id = p_unit_id AND p.status IN ('pending_verification', 'verified')
      AND (p.payment_method NOT IN ('cash', 'cheque') OR (p.payment_method = 'cheque' AND p.status = 'verified'))
      -- S13: as the UTR match, only an entry in the books under the line's own bank (or pending, with no bank yet)
      AND (p.bank_ledger_id = (SELECT ledger_id FROM bank_accounts WHERE id = p_line.bank_account_id)
           OR (p.status = 'pending_verification' AND p.bank_ledger_id IS NULL))
      AND abs(p.amount - p_line.amount) < 0.01
      AND CASE WHEN p.payment_method = 'cheque' THEN p_line.transaction_date BETWEEN p.payment_date AND p.payment_date + 15
               ELSE abs(p.payment_date - p_line.transaction_date) <= 3 END
      AND NOT EXISTS (SELECT 1 FROM bank_transactions b WHERE b.reconciled_payment_id = p.id)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.flat_open_payments(UUID, bank_transactions) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 4. SCHEDULES AS AT THE CHOSEN DATE
-- ============================================================================
-- from 050 section 1 (033_flat_bills.sql); + as at p_as_of: bills dated after it are left out, and money received
-- after it (by its payment date, as the ledger books it) is added back, so the schedule agrees with ledger 1200
CREATE OR REPLACE FUNCTION public.member_dues(p_society_id UUID, p_as_of DATE DEFAULT current_date)
RETURNS TABLE (
    unit_number TEXT, wing TEXT, owner_name TEXT, owner_email TEXT,
    bills_count INT, outstanding NUMERIC, oldest_due_date DATE, days_overdue INT
) AS $$
DECLARE
    v_contacts BOOLEAN;
    v_as_of DATE := coalesce(p_as_of, current_date);
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    v_contacts := is_platform_admin() OR is_committee_viewer(p_society_id);
    RETURN QUERY
    WITH due AS (
        SELECT b.id, b.unit_id, b.due_date,
               b.balance_due + coalesce((SELECT sum(pa.amount) FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id
                                         WHERE pa.bill_id = b.id AND p.payment_date > v_as_of), 0) AS owed
        FROM bills b
        WHERE b.society_id = p_society_id AND b.bill_date <= v_as_of
          AND b.status IN ('issued', 'partially_paid', 'overdue', 'paid')
    )
    SELECT u.unit_number::TEXT, w.name::TEXT,
           coalesce(o.full_name, c.owner_name, 'Not joined yet')::TEXT, CASE WHEN v_contacts THEN o.email::TEXT END,
           count(*)::INT, sum(d.owed)::NUMERIC, min(d.due_date),
           greatest(v_as_of - min(d.due_date), 0)::INT
    FROM due d
    JOIN units u ON u.id = d.unit_id
    JOIN wings w ON w.id = u.wing_id
    LEFT JOIN unit_owner_contacts c ON c.unit_id = u.id
    LEFT JOIN LATERAL (
        SELECT p.full_name, p.email FROM society_memberships m JOIN profiles p ON p.id = m.user_id
        WHERE m.unit_id = u.id AND m.role = 'resident_owner' AND m.is_active
        ORDER BY m.created_at LIMIT 1
    ) o ON true
    WHERE d.owed > 0
    GROUP BY u.id, u.unit_number, w.name, o.full_name, o.email, c.owner_name
    ORDER BY sum(d.owed) DESC, u.unit_number;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.member_dues(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.member_dues(UUID, DATE) TO authenticated;

-- from 014_ca_workspace.sql; + as at p_as_of: bills dated after it are left out, and vendor payments made after it
-- (amount + TDS, as they settle the bill) are added back, so the schedule agrees with ledger 2000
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

-- from 007_ledger.sql; + income and expense heads count only the financial year of p_as_of. Earlier years' surplus or
-- deficit is one line, 'Income & Expenditure A/c (brought forward)', so the Trial Balance still balances and its
-- nominal heads agree with that year's Income & Expenditure (there is no year-end closing entry in the books).
CREATE OR REPLACE FUNCTION public.trial_balance(p_society_id UUID, p_as_of DATE DEFAULT current_date)
RETURNS TABLE (code TEXT, name TEXT, type TEXT, debit NUMERIC, credit NUMERIC) AS $$
DECLARE
    v_as_of DATE := coalesce(p_as_of, current_date);
    v_start DATE := fy_start_of(coalesce(p_as_of, current_date));
BEGIN
    IF NOT can_view_financials(p_society_id) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    RETURN QUERY
    WITH t AS (
        SELECT a.code::TEXT AS code, a.name::TEXT AS name, a.type::TEXT AS type, sum(l.amount) AS bal
        FROM accounts a
        JOIN ledger_entries l ON l.account_id = a.id AND l.date <= v_as_of
             AND (a.type NOT IN ('income', 'expense') OR l.date >= v_start)
        WHERE a.society_id = p_society_id
        GROUP BY a.code, a.name, a.type
        UNION ALL
        SELECT 'I&E', 'Income & Expenditure A/c (brought forward)', 'equity', sum(l.amount)
        FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
        WHERE l.society_id = p_society_id AND a.type IN ('income', 'expense') AND l.date < v_start
    )
    SELECT t.code, t.name, t.type, greatest(t.bal, 0)::NUMERIC, greatest(-t.bal, 0)::NUMERIC
    FROM t
    WHERE coalesce(t.bal, 0) <> 0
    ORDER BY t.code = 'I&E', t.code;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.trial_balance(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trial_balance(UUID, DATE) TO authenticated;

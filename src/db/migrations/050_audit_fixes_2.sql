-- ============================================================================
-- 050 AUDIT FIXES, PART 2 (December 2026 audit, the important findings)
--   1. Professionals: last year's audited figures are entered only by the committee or whoever keeps the books, and
--      never for a locked year; outside consultants no longer get members' emails in Member Dues; a CA whose grant
--      is revoked or expired loses their remarks and pending proposals; a remark is born open with no committee reply,
--      and only its author closes it.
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

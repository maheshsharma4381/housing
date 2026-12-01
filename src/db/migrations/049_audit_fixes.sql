-- ============================================================================
-- 049 AUDIT FIXES (December 2026 audit)
--   1. Voiding a bill the CA had capitalised also reverses the capitalisation journal, so the asset ledger and the
--      revenue head go back to nil with the register asset.
--   2. Nobody writes society_memberships directly. Committee roles change only through change_committee_role (045),
--      a resident is removed through remove_member, and only the Secretary, Chairman or society admin can invite
--      someone into a committee role (so a Treasurer cannot promote themself or demote the Secretary).
--   3. A CA, auditor or consultant never sees flat owners' email or mobile (029 let any professional with report access
--      read every owner period, past and present, with its contacts).
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- 1. VOIDING A CAPITALISED BILL
-- ============================================================================
-- from 026_opening_balance.sql; + the approved 'capitalise' proposals of the bill are reversed with it
CREATE OR REPLACE FUNCTION public.void_expense(p_expense_id UUID, p_reason TEXT)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_vp RECORD;
    v_cap RECORD;
    v_asset fixed_assets%ROWTYPE;
    v_reversed BOOLEAN := false;
    v_reason TEXT := trim(coalesce(p_reason, ''));
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_admin(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can void expenses';
    END IF;
    IF length(v_reason) = 0 THEN
        RAISE EXCEPTION 'A reason is required to void an expense';
    END IF;
    IF v_exp.status = 'voided' THEN
        RAISE EXCEPTION 'Expense is already voided';
    END IF;
    IF v_exp.is_opening_balance THEN
        RAISE EXCEPTION 'An opening payable cannot be voided — it came from the approved opening balance';
    END IF;

    SELECT * INTO v_asset FROM fixed_assets WHERE expense_id = p_expense_id;
    IF FOUND THEN
        IF EXISTS (SELECT 1 FROM depreciation_lines WHERE asset_id = v_asset.id) THEN
            RAISE EXCEPTION 'Depreciation is already posted on asset %; record a disposal instead', v_asset.asset_number;
        END IF;
        IF v_asset.status = 'disposed' THEN
            RAISE EXCEPTION 'Asset % is already disposed', v_asset.asset_number;
        END IF;
        UPDATE fixed_assets SET status = 'voided', updated_at = timezone('utc'::text, now()) WHERE id = v_asset.id;
    END IF;

    FOR v_vp IN SELECT * FROM vendor_payments WHERE expense_id = p_expense_id AND status = 'recorded' ORDER BY created_at LOOP
        PERFORM ledger_reverse(v_exp.society_id, 'vendor_payment.recorded', v_vp.id, 'vendor_payment.voided', current_date,
                               'Payment ' || v_vp.payment_number || ' reversed: ' || v_reason);
        UPDATE vendor_payments SET status = 'voided' WHERE id = v_vp.id;
        v_reversed := true;
    END LOOP;

    -- 049: the CA's capitalisation of this bill (Dr asset / Cr revenue head) goes with it; without this the asset
    -- ledger kept a debit with no register asset behind it and the revenue head ended in credit
    FOR v_cap IN SELECT id, proposal_number FROM adjustment_proposals
                 WHERE expense_id = p_expense_id AND kind = 'capitalise' AND status = 'approved' ORDER BY decided_at LOOP
        IF ledger_reverse(v_exp.society_id, 'adjustment.approved', v_cap.id, 'adjustment.voided', current_date,
                          v_cap.proposal_number || ' reversed: ' || coalesce(v_exp.voucher_number, v_exp.expense_number)
                          || ' voided: ' || v_reason) IS NOT NULL THEN
            v_reversed := true;
        END IF;
    END LOOP;

    IF ledger_reverse(v_exp.society_id, 'expense.approved', v_exp.id, 'expense.voided', current_date,
                      coalesce(v_exp.voucher_number, v_exp.expense_number) || ' voided: ' || v_reason) IS NOT NULL THEN
        v_reversed := true;
    END IF;
    IF ledger_reverse(v_exp.society_id, 'expense.paid', v_exp.id, 'expense.voided', current_date,
                      'Expense ' || v_exp.expense_number || ' voided: ' || v_reason) IS NOT NULL THEN
        v_reversed := true;
    END IF;

    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses SET status = 'voided', updated_at = timezone('utc'::text, now()) WHERE id = p_expense_id;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, reason)
    VALUES (v_exp.society_id, auth.uid(), 'expense.voided', 'expense', p_expense_id::text,
            jsonb_build_object('expense_number', v_exp.expense_number, 'status', v_exp.status, 'net_payable', v_exp.net_payable,
                               'amount_settled', v_exp.amount_settled), v_reason);

    RETURN jsonb_build_object('status', 'voided', 'reversed', v_reversed);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.void_expense(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_expense(UUID, TEXT) TO authenticated;

-- ============================================================================
-- 2. MEMBERSHIPS CHANGE ONLY THROUGH FUNCTIONS
-- ============================================================================
-- 002 let any committee admin (the Treasurer included) insert, update or delete membership rows. That skipped every
-- rule in change_committee_role: a Treasurer could make themself Chairman, switch off the Secretary, or add themself
-- as owner of every flat (and so vote in polls for each). Reading stays as it was (memberships_select).
DROP POLICY IF EXISTS memberships_admin_write ON society_memberships;

-- Taking a resident (owner or tenant) off the society; committee members leave through "Take off committee"
CREATE OR REPLACE FUNCTION public.remove_member(p_membership_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_m society_memberships%ROWTYPE;
BEGIN
    SELECT * INTO v_m FROM society_memberships WHERE id = p_membership_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_admin(v_m.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can remove members';
    END IF;
    IF v_m.role NOT IN ('resident_owner', 'resident_tenant') THEN
        RAISE EXCEPTION 'Take them off the committee first';
    END IF;
    IF NOT v_m.is_active THEN
        RAISE EXCEPTION 'This member is already removed';
    END IF;

    UPDATE society_memberships SET is_active = false, updated_at = timezone('utc'::text, now()) WHERE id = p_membership_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value)
    VALUES (v_m.society_id, auth.uid(), 'member.removed', 'society_membership', p_membership_id::text,
            jsonb_build_object('user_id', v_m.user_id, 'role', v_m.role, 'unit_id', v_m.unit_id));
    RETURN jsonb_build_object('membership_id', p_membership_id, 'is_active', false);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.remove_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_member(UUID) TO authenticated;

-- An invite into a committee role is a committee-role change: only the Secretary, Chairman or society admin (045)
CREATE OR REPLACE FUNCTION public.can_invite_role(p_society_id UUID, p_role TEXT)
RETURNS BOOLEAN AS $$
    SELECT is_platform_admin()
        OR (p_role IN ('resident_owner', 'resident_tenant') AND is_society_admin(p_society_id))
        OR has_society_role(p_society_id, ARRAY['society_admin', 'secretary', 'chairman'])
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.can_invite_role(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_invite_role(UUID, TEXT) TO authenticated;

-- from 005_onboarding.sql; + the role must be one the inviter may give
DROP POLICY IF EXISTS member_invites_admin_insert ON member_invites;
CREATE POLICY member_invites_admin_insert ON member_invites
    FOR INSERT WITH CHECK (
        (is_platform_admin() OR is_society_admin(society_id))
        AND can_invite_role(society_id, role)
        AND invited_by = auth.uid()
        AND status = 'pending'
        AND accepted_user_id IS NULL
        AND (
            unit_id IS NULL
            OR EXISTS (SELECT 1 FROM units u WHERE u.id = member_invites.unit_id AND u.society_id = member_invites.society_id)
        )
    );

-- from 005_onboarding.sql; + an edited invite must still carry a role the editor may give (revoking stays open)
DROP POLICY IF EXISTS member_invites_admin_update ON member_invites;
CREATE POLICY member_invites_admin_update ON member_invites
    FOR UPDATE USING (is_platform_admin() OR is_society_admin(society_id))
    WITH CHECK ((is_platform_admin() OR is_society_admin(society_id)) AND (status = 'revoked' OR can_invite_role(society_id, role)));

-- ============================================================================
-- 3. OWNER CONTACTS STAY WITH THE COMMITTEE
-- ============================================================================
-- from 029_owner_change.sql (can_view_financials let any professional with view_reports or view_ledger in)
DROP POLICY IF EXISTS unit_ownerships_select ON unit_ownerships;
CREATE POLICY unit_ownerships_select ON unit_ownerships FOR SELECT
    USING (is_platform_admin() OR is_committee_viewer(society_id));

-- from 029_owner_change.sql; + the email and mobile only for the committee (a CA still sees who owned the flat when)
CREATE OR REPLACE FUNCTION public.flat_owner_periods(p_unit_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_society UUID;
    v_contacts BOOLEAN;
BEGIN
    SELECT society_id INTO v_society FROM units WHERE id = p_unit_id;
    IF v_society IS NULL OR NOT can_view_financials(v_society) THEN
        RAISE EXCEPTION 'You do not have access to this society''s accounts';
    END IF;
    v_contacts := is_platform_admin() OR is_committee_viewer(v_society);
    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                   'id', o.id, 'owner_name', o.owner_name,
                   'owner_email', CASE WHEN v_contacts THEN o.owner_email END,
                   'owner_mobile', CASE WHEN v_contacts THEN o.owner_mobile END,
                   'from_date', o.from_date, 'to_date', o.to_date, 'joined', o.owner_user_id IS NOT NULL
               ) ORDER BY o.from_date, o.created_at)
        FROM unit_ownerships o WHERE o.unit_id = p_unit_id
    ), '[]'::jsonb);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.flat_owner_periods(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.flat_owner_periods(UUID) TO authenticated;

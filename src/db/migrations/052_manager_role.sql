-- ============================================================================
-- 052 THE MANAGER DOES THE WORK, THE COMMITTEE APPROVES
--   1. A new society role, Manager (society staff or an agency), invited by the
--      committee with an optional access-until date, only on the Basic or Pro
--      plan. The committee check splits in two:
--        is_society_approver()  the committee roles (today's is_society_admin)
--        is_society_admin()     may do the work: the committee, a valid Manager,
--                               or a member with "Does the society's work"
--                               (is_accountant) ticked
--      A Manager whose date has passed, or whose society left Basic/Pro, has
--      no access at all.
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- 1. MANAGER ROLE AND THE WORK / APPROVE SPLIT
-- ============================================================================
ALTER TABLE society_memberships ADD COLUMN IF NOT EXISTS access_until DATE;
ALTER TABLE member_invites ADD COLUMN IF NOT EXISTS access_until DATE;

ALTER TABLE society_memberships DROP CONSTRAINT IF EXISTS society_memberships_role_check;
ALTER TABLE society_memberships ADD CONSTRAINT society_memberships_role_check CHECK (role IN (
    'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member', 'manager', 'resident_owner', 'resident_tenant'
));
ALTER TABLE member_invites DROP CONSTRAINT IF EXISTS member_invites_role_check;
ALTER TABLE member_invites ADD CONSTRAINT member_invites_role_check CHECK (role IN (
    'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member', 'manager', 'resident_owner', 'resident_tenant'
));

-- The Manager is a Basic / Pro feature
ALTER TABLE subscription_plans DROP CONSTRAINT IF EXISTS chk_plan_feature_keys;
ALTER TABLE subscription_plans ADD CONSTRAINT chk_plan_feature_keys CHECK (
    feature_keys <@ ARRAY['ca_portal', 'asset_register', 'gst_recon', 'tds_register', 'bank_match', 'tally_export', 'manager']::text[]
);
UPDATE subscription_plans SET feature_keys = array_append(feature_keys, 'manager')
WHERE tier_code IN ('basic', 'pro') AND NOT ('manager' = ANY(feature_keys));

-- The committee roles: they approve, pay and govern (the body of is_society_admin from 010_launch.sql)
CREATE OR REPLACE FUNCTION public.is_society_approver(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_society_id
          AND m.user_id = auth.uid()
          AND m.is_active = true
          AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
    )
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.is_society_approver(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_society_approver(UUID) TO authenticated;

-- The signed-in user is this society's Manager, their access date has not passed, and the plan includes a Manager
CREATE OR REPLACE FUNCTION public.is_valid_manager(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_society_id
          AND m.user_id = auth.uid()
          AND m.is_active = true
          AND m.role = 'manager'
          AND (m.access_until IS NULL OR m.access_until >= current_date)
    ) AND society_has_feature(p_society_id, 'manager')
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.is_valid_manager(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_valid_manager(UUID) TO authenticated;

-- Someone other than the committee roles does the work: a valid Manager, or a member with the tick
CREATE OR REPLACE FUNCTION public.society_has_worker(p_society_id UUID)
RETURNS BOOLEAN AS $$
BEGIN
    IF NOT (is_platform_admin() OR is_committee_viewer(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can see who does the society''s work';
    END IF;
    RETURN EXISTS (
        SELECT 1 FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_society_id AND m.is_active = true
          AND (
              m.is_accountant
              OR (m.role = 'manager' AND (m.access_until IS NULL OR m.access_until >= current_date)
                  AND society_has_feature(p_society_id, 'manager'))
          )
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_has_worker(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_has_worker(UUID) TO authenticated;

-- from 010_launch.sql; now "may do the work": the committee, a valid Manager, or a member with the tick.
-- is_committee_viewer() (012) reads this, so a valid Manager is a committee viewer too.
CREATE OR REPLACE FUNCTION public.is_society_admin(target_society_id UUID)
RETURNS BOOLEAN AS $$
BEGIN
    RETURN is_society_approver(target_society_id)
        OR is_valid_manager(target_society_id)
        OR EXISTS (
            SELECT 1 FROM society_memberships m
            JOIN societies s ON s.id = m.society_id AND s.is_active = true
            WHERE m.society_id = target_society_id
              AND m.user_id = auth.uid()
              AND m.is_active = true
              AND m.is_accountant
        );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- from 010_launch.sql; + a Manager whose access ended, or whose society left Basic/Pro, is not a member
CREATE OR REPLACE FUNCTION public.has_society_membership(target_society_id UUID)
RETURNS BOOLEAN AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM society_memberships m
    JOIN societies s ON s.id = m.society_id AND s.is_active = true
    WHERE m.society_id = target_society_id
      AND m.user_id = auth.uid()
      AND m.is_active = true
      AND (m.role <> 'manager' OR is_valid_manager(target_society_id))
  );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- from 027_ca_workspace.sql; + a valid Manager keeps the books
CREATE OR REPLACE FUNCTION public.can_manage_accounts(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT is_platform_admin() OR has_professional_permission(p_society_id, 'manage_accounts')
        OR EXISTS (
            SELECT 1 FROM society_memberships m
            JOIN societies s ON s.id = m.society_id AND s.is_active = true
            WHERE m.society_id = p_society_id AND m.user_id = auth.uid() AND m.is_active = true AND m.is_accountant
        )
        OR is_valid_manager(p_society_id)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- from 049_audit_fixes.sql; + a Manager is invited by the committee, and only on Basic or Pro
CREATE OR REPLACE FUNCTION public.can_invite_role(p_society_id UUID, p_role TEXT)
RETURNS BOOLEAN AS $$
    SELECT CASE WHEN p_role = 'manager' THEN
            (is_platform_admin() OR is_society_approver(p_society_id)) AND society_has_feature(p_society_id, 'manager')
        ELSE
            is_platform_admin()
            OR (p_role IN ('resident_owner', 'resident_tenant') AND is_society_admin(p_society_id))
            OR has_society_role(p_society_id, ARRAY['society_admin', 'secretary', 'chairman'])
        END
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.can_invite_role(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_invite_role(UUID, TEXT) TO authenticated;

-- A Manager invite on a plan without the Manager says why (before the row-level check refuses it)
CREATE OR REPLACE FUNCTION public.trg_member_invite_manager_plan()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.role = 'manager' AND NEW.status = 'pending' AND NOT society_has_feature(NEW.society_id, 'manager') THEN
        RAISE EXCEPTION 'A Manager needs the Basic or Pro plan — upgrade under Plan & Billing';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_member_invite_manager_plan() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_member_invite_manager_plan ON member_invites;
CREATE TRIGGER trg_member_invite_manager_plan
    BEFORE INSERT OR UPDATE OF role, status ON member_invites
    FOR EACH ROW EXECUTE FUNCTION public.trg_member_invite_manager_plan();

-- Only the committee roles may invite themselves (e.g. "Add own flat"). A Manager or a ticked member who could
-- would get a resident row that outlives their access, and become a flat's owner without the committee.
CREATE OR REPLACE FUNCTION public.trg_member_invite_not_self()
RETURNS TRIGGER AS $$
DECLARE
    v_email TEXT;
    v_mobile TEXT;
BEGIN
    IF auth.uid() IS NULL OR NEW.status <> 'pending' OR is_platform_admin() OR is_society_approver(NEW.society_id) THEN
        RETURN NEW;
    END IF;
    SELECT lower(email) INTO v_email FROM auth.users WHERE id = auth.uid();
    v_mobile := normalize_mobile(current_verified_phone());
    IF (v_email IS NOT NULL AND lower(NEW.email) = v_email)
       OR (v_mobile IS NOT NULL AND normalize_mobile(NEW.mobile) = v_mobile) THEN
        RAISE EXCEPTION 'Ask the committee to add you to a flat.';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_member_invite_not_self() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_member_invite_not_self ON member_invites;
CREATE TRIGGER trg_member_invite_not_self
    BEFORE INSERT OR UPDATE ON member_invites
    FOR EACH ROW EXECUTE FUNCTION public.trg_member_invite_not_self();

-- from 031_joining_link.sql; + the membership takes the invite's access-until date (claim_my_invites and
-- respond_to_invite both accept through here); + an invite someone sent themselves is accepted only while they
-- are on the committee (rows from before trg_member_invite_not_self)
CREATE OR REPLACE FUNCTION public.accept_member_invite_row(p_invite member_invites, p_uid UUID)
RETURNS VOID AS $$
BEGIN
    IF p_invite.invited_by = p_uid AND NOT EXISTS (
        SELECT 1 FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_invite.society_id AND m.user_id = p_uid AND m.is_active = true
          AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
    ) THEN
        RAISE EXCEPTION 'Ask the committee to add you to a flat.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM society_memberships
        WHERE society_id = p_invite.society_id AND user_id = p_uid
          AND unit_id IS NOT DISTINCT FROM p_invite.unit_id
    ) THEN
        UPDATE society_memberships
        SET role = p_invite.role, access_until = p_invite.access_until, is_active = true,
            updated_at = timezone('utc'::text, now())
        WHERE society_id = p_invite.society_id AND user_id = p_uid
          AND unit_id IS NOT DISTINCT FROM p_invite.unit_id;
    ELSE
        INSERT INTO society_memberships (society_id, user_id, role, unit_id, access_until)
        VALUES (p_invite.society_id, p_uid, p_invite.role, p_invite.unit_id, p_invite.access_until);
    END IF;

    IF p_invite.unit_id IS NOT NULL THEN
        IF p_invite.role = 'resident_owner' THEN
            UPDATE units SET current_owner_id = p_uid, updated_at = timezone('utc'::text, now())
            WHERE id = p_invite.unit_id;
        ELSIF p_invite.role = 'resident_tenant' THEN
            UPDATE units SET current_tenant_id = p_uid, occupancy_status = 'tenant_occupied',
                             updated_at = timezone('utc'::text, now())
            WHERE id = p_invite.unit_id;
        END IF;
    END IF;

    -- Ownership history (029 / 031): the waiting owner change, or the flat's first owner
    IF p_invite.unit_id IS NOT NULL AND p_invite.role = 'resident_owner' THEN
        PERFORM attach_flat_owner(p_invite.society_id, p_invite.unit_id, p_uid, p_invite.id);
    END IF;

    UPDATE member_invites
    SET status = 'accepted', accepted_user_id = p_uid, accepted_at = timezone('utc'::text, now())
    WHERE id = p_invite.id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_invite.society_id, p_uid, 'invite.accepted', 'member_invite', p_invite.id::text,
            jsonb_build_object('role', p_invite.role, 'unit_id', p_invite.unit_id, 'until', p_invite.access_until));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.accept_member_invite_row(member_invites, UUID) FROM PUBLIC, anon, authenticated;

-- from 028_assets_and_banks.sql; + approving is for the committee roles (is_society_approver): a Manager or a
-- ticked plain committee member now passes is_society_admin, and must not decide
CREATE OR REPLACE FUNCTION public.decide_adjustment(p_proposal_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_p adjustment_proposals%ROWTYPE;
    v_exp expenses%ROWTYPE;
    v_journal UUID;
    v_who TEXT;
    v_pending INT;
    v_move RECORD;
BEGIN
    SELECT * INTO v_p FROM adjustment_proposals WHERE id = p_proposal_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Proposal not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_p.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve adjustments';
    END IF;
    IF v_p.status <> 'pending' THEN
        RAISE EXCEPTION 'This proposal is already %', v_p.status;
    END IF;
    IF v_p.proposed_by = auth.uid() THEN
        RAISE EXCEPTION 'You proposed this adjustment; another committee member must decide';
    END IF;
    IF NOT p_approve AND length(trim(coalesce(p_note, ''))) = 0 THEN
        RAISE EXCEPTION 'Give a reason for rejecting';
    END IF;

    IF p_approve AND v_p.kind = 'year_lock' THEN
        -- A year lock: checked again now, then the books up to entry_date are locked; no journal
        IF EXISTS (SELECT 1 FROM financial_year_locks WHERE society_id = v_p.society_id AND fy_end >= v_p.entry_date) THEN
            RAISE EXCEPTION 'This year is already locked';
        END IF;
        SELECT count(*) INTO v_pending FROM adjustment_proposals
        WHERE society_id = v_p.society_id AND status = 'pending' AND kind <> 'year_lock' AND entry_date <= v_p.entry_date;
        IF v_pending > 0 THEN
            RAISE EXCEPTION 'Decide the % pending adjustment(s) for this year first', v_pending;
        END IF;
        IF EXISTS (SELECT 1 FROM opening_balances WHERE society_id = v_p.society_id AND status = 'submitted' AND audited_as_of <= v_p.entry_date) THEN
            RAISE EXCEPTION 'Approve or send back the submitted opening balance first';
        END IF;
        INSERT INTO financial_year_locks (society_id, fy_end, locked_by, note)
        VALUES (v_p.society_id, v_p.entry_date, v_p.proposed_by, v_p.reason);
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (v_p.society_id, auth.uid(), 'books.year_locked', 'society', v_p.society_id::text,
                jsonb_build_object('fy_end', v_p.entry_date, 'note', v_p.reason, 'proposal', v_p.proposal_number));
    ELSIF p_approve AND v_p.kind = 'bank_move' THEN
        -- A bank move: the entry must still be as proposed; post the move, then re-point the entry
        SELECT * INTO v_move FROM bank_move_entry(v_p.society_id, v_p.move_entity_type, v_p.move_entity_id);
        IF NOT FOUND OR NOT v_move.usable OR v_move.matched OR v_move.from_ledger IS DISTINCT FROM v_p.move_from_ledger_id THEN
            RAISE EXCEPTION 'This entry has changed since the proposal — ask for a new one';
        END IF;
        SELECT full_name INTO v_who FROM profiles WHERE id = v_p.proposed_by;
        v_journal := post_journal(v_p.society_id, v_p.entry_date, 'adjustment.approved', v_p.id,
                                  v_p.proposal_number || ' (' || coalesce(v_who, 'CA') || '): ' || v_p.reason, v_p.lines);
        PERFORM set_config('sahvaas.bank_move', 'on', true);
        IF v_p.move_entity_type = 'payment' THEN
            UPDATE payments SET bank_ledger_id = v_p.move_to_ledger_id WHERE id = v_p.move_entity_id;
        ELSIF v_p.move_entity_type = 'vendor_payment' THEN
            UPDATE vendor_payments SET bank_ledger_id = v_p.move_to_ledger_id WHERE id = v_p.move_entity_id;
        ELSE
            UPDATE tds_challans SET bank_ledger_id = v_p.move_to_ledger_id WHERE id = v_p.move_entity_id;
        END IF;
        PERFORM set_config('sahvaas.bank_move', 'off', true);
    ELSIF p_approve THEN
        IF v_p.kind = 'capitalise' THEN
            SELECT * INTO v_exp FROM expenses WHERE id = v_p.expense_id FOR UPDATE;
            IF v_exp.status NOT IN ('approved', 'paid') OR v_exp.expense_type <> 'revenue' THEN
                RAISE EXCEPTION 'The expense has changed since this proposal (now %) — ask for a new proposal', v_exp.status;
            END IF;
        END IF;
        SELECT full_name INTO v_who FROM profiles WHERE id = v_p.proposed_by;
        v_journal := post_journal(v_p.society_id, v_p.entry_date, 'adjustment.approved', v_p.id,
                                  v_p.proposal_number || ' (' || coalesce(v_who, 'CA') || '): ' || v_p.reason, v_p.lines);
        IF v_p.kind = 'capitalise' THEN
            PERFORM set_config('sahvaas.expense_workflow', 'on', true);
            UPDATE expenses SET expense_type = 'capital', asset_account_code = v_p.asset_account_code,
                                updated_at = timezone('utc'::text, now())
            WHERE id = v_exp.id;
            PERFORM set_config('sahvaas.expense_workflow', 'off', true);
            PERFORM create_asset_for_expense(v_exp.id);
        END IF;
    END IF;

    UPDATE adjustment_proposals
    SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
        decided_by = auth.uid(), decided_at = timezone('utc'::text, now()),
        decision_note = nullif(trim(coalesce(p_note, '')), ''), journal_id = v_journal
    WHERE id = p_proposal_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
    VALUES (v_p.society_id, auth.uid(), CASE WHEN p_approve THEN 'adjustment.approved' ELSE 'adjustment.rejected' END,
            'adjustment_proposal', p_proposal_id::text, jsonb_build_object('number', v_p.proposal_number, 'journal', v_journal),
            nullif(trim(coalesce(p_note, '')), ''));
    RETURN jsonb_build_object('status', CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, 'journal_id', v_journal);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

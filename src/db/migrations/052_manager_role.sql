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
--   2. Every decision (bills, joins, flat requests, books), vendor payment and
--      governance step (roles, plan, settings, bank / UPI, CA access) is for
--      the committee roles only. The approvals a bill needs never exceed the
--      committee members other than its maker, so an approval cannot get stuck.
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

-- ============================================================================
-- 2. DECISIONS, VENDOR PAYMENTS AND SETTINGS ARE COMMITTEE-ONLY
-- ============================================================================
-- A Manager or a member with "Does the society's work" passes is_society_admin (they do the work). Every decision,
-- every vendor payment and every governance step below is for the committee roles: is_society_approver.

-- from 033_flat_bills.sql; + the committee roles decide (is_society_approver); + the approvals needed are the
-- society's setting but never more than the committee members other than the maker (an approval cannot get stuck)
CREATE OR REPLACE FUNCTION public.decide_expense(p_expense_id UUID, p_approve BOOLEAN, p_notes TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_required INT;
    v_approvals INT;
    v_self BOOLEAN;
    v_approvers INT;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve expenses';
    END IF;
    IF v_exp.status <> 'pending_approval' THEN
        RAISE EXCEPTION 'Expense is %, not pending approval', v_exp.status;
    END IF;
    -- The maker cannot approve, unless they are the society's only committee member (033, spec 9.3)
    v_self := v_exp.created_by = auth.uid();
    IF v_self AND NOT sole_committee_admin(v_exp.society_id) THEN
        RAISE EXCEPTION 'You created this expense; another committee member must approve it';
    END IF;
    IF EXISTS (SELECT 1 FROM expense_approvals WHERE expense_id = p_expense_id AND approver_id = auth.uid()) THEN
        RAISE EXCEPTION 'You have already recorded your decision on this expense';
    END IF;
    IF NOT p_approve AND length(trim(coalesce(p_notes, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required to reject an expense';
    END IF;

    INSERT INTO expense_approvals (society_id, expense_id, approver_id, decision, notes)
    VALUES (v_exp.society_id, p_expense_id, auth.uid(), CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, nullif(trim(coalesce(p_notes, '')), ''));

    SELECT CASE WHEN require_two_step_expense_approval THEN 2 ELSE 1 END INTO v_required
    FROM society_settings WHERE society_id = v_exp.society_id;
    v_required := coalesce(v_required, 1);
    -- 052: never more approvals than the committee members who can give them, the maker excluded (minimum 1)
    SELECT count(DISTINCT m.user_id) INTO v_approvers FROM society_memberships m
    WHERE m.society_id = v_exp.society_id AND m.is_active
      AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
      AND m.user_id IS DISTINCT FROM v_exp.created_by;
    v_required := greatest(1, least(v_required, v_approvers));
    IF sole_committee_admin(v_exp.society_id) THEN
        v_required := 1; -- a single member cannot be two approvers, whoever made the bill
    END IF;

    SELECT count(*) INTO v_approvals FROM expense_approvals WHERE expense_id = p_expense_id AND decision = 'approved';

    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    IF NOT p_approve THEN
        UPDATE expenses SET status = 'rejected', updated_at = timezone('utc'::text, now()) WHERE id = p_expense_id;
    ELSIF v_approvals >= v_required THEN
        UPDATE expenses SET status = 'approved', approved_by = auth.uid(), approved_at = timezone('utc'::text, now()),
                            updated_at = timezone('utc'::text, now())
        WHERE id = p_expense_id;
    END IF;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), CASE WHEN p_approve AND v_self THEN 'expense.self_approved' WHEN p_approve THEN 'expense.approved' ELSE 'expense.rejected' END,
            'expense', p_expense_id::text, jsonb_build_object('approvals', v_approvals, 'required', v_required, 'notes', p_notes));

    RETURN jsonb_build_object(
        'status', CASE WHEN NOT p_approve THEN 'rejected' WHEN v_approvals >= v_required THEN 'approved' ELSE 'pending_approval' END,
        'approvals', v_approvals,
        'required', v_required
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 031_joining_link.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.decide_join_request(
    p_request_id UUID, p_approve BOOLEAN, p_unit_id UUID DEFAULT NULL, p_role TEXT DEFAULT 'resident_owner', p_note TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_r join_requests%ROWTYPE;
    v_soc TEXT;
BEGIN
    SELECT * INTO v_r FROM join_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Request not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_r.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can decide join requests';
    END IF;
    IF v_r.status <> 'pending' THEN
        RAISE EXCEPTION 'This request is already %', v_r.status;
    END IF;
    SELECT name INTO v_soc FROM societies WHERE id = v_r.society_id;

    IF p_approve THEN
        IF p_unit_id IS NULL OR NOT EXISTS (SELECT 1 FROM units WHERE id = p_unit_id AND society_id = v_r.society_id) THEN
            RAISE EXCEPTION 'Choose the flat';
        END IF;
        IF coalesce(p_role, '') NOT IN ('resident_owner', 'resident_tenant') THEN
            RAISE EXCEPTION 'Role must be owner or tenant';
        END IF;
        PERFORM upsert_flat_membership(v_r.society_id, v_r.user_id, p_unit_id, p_role);
        IF p_role = 'resident_owner' THEN
            PERFORM attach_flat_owner(v_r.society_id, p_unit_id, v_r.user_id, NULL);
        ELSE
            UPDATE units SET current_tenant_id = v_r.user_id, occupancy_status = 'tenant_occupied',
                             updated_at = timezone('utc'::text, now())
            WHERE id = p_unit_id;
        END IF;
        UPDATE join_requests SET status = 'approved', unit_id = p_unit_id, role = p_role, decided_by = auth.uid(),
                                 decided_at = timezone('utc'::text, now()), decision_note = nullif(trim(coalesce(p_note, '')), '')
        WHERE id = p_request_id;
        PERFORM notify_users(NULL, ARRAY[v_r.user_id], 'join_result', 'You have joined ' || v_soc,
            'Flat ' || (SELECT unit_number FROM units WHERE id = p_unit_id), NULL, p_request_id);
    ELSE
        IF length(trim(coalesce(p_note, ''))) = 0 THEN
            RAISE EXCEPTION 'Give a reason for rejecting';
        END IF;
        UPDATE join_requests SET status = 'rejected', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()),
                                 decision_note = trim(p_note)
        WHERE id = p_request_id;
        PERFORM notify_users(NULL, ARRAY[v_r.user_id], 'join_result', 'Your request to join ' || v_soc || ' was not approved',
            trim(p_note), NULL, p_request_id);
    END IF;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_r.society_id, auth.uid(), CASE WHEN p_approve THEN 'join.approved' ELSE 'join.rejected' END, 'join_request',
            p_request_id::text, jsonb_build_object('unit_id', p_unit_id, 'role', p_role));
    RETURN jsonb_build_object('status', CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 043_transfer.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.decide_request(p_request_id UUID, p_decision TEXT, p_note TEXT)
RETURNS JSONB AS $$
DECLARE
    v_r flat_requests%ROWTYPE;
    v_type TEXT;
    v_note TEXT := nullif(trim(coalesce(p_note, '')), '');
    v_missing TEXT;
    v_on DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
    v_doc JSONB;
    v_seq INT;
    v_letter UUID;
    v_number TEXT;
    v_tenancy UUID;
    v_set society_settings%ROWTYPE;
    v_charge NUMERIC;
    v_deposit NUMERIC;
    v_bill UUID;
    v_shifting UUID;
    v_dues NUMERIC;
    v_xfer JSONB;
    v_xfer_date DATE;
    v_cert TEXT;
    v_told UUID[];
BEGIN
    SELECT * INTO v_r FROM flat_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND OR NOT is_society_approver(v_r.society_id) THEN
        RAISE EXCEPTION 'Only the committee can decide requests';
    END IF;
    IF coalesce(p_decision, '') NOT IN ('approve', 'changes', 'reject') THEN
        RAISE EXCEPTION 'Choose approve, changes or reject';
    END IF;
    IF v_r.status NOT IN ('submitted', 'changes_asked') THEN
        RAISE EXCEPTION 'This request has already been decided';
    END IF;
    IF v_r.status = 'changes_asked' AND p_decision <> 'reject' THEN
        RAISE EXCEPTION 'Wait for the applicant to send the changes';
    END IF;
    SELECT name INTO v_type FROM noc_types WHERE id = v_r.noc_type_id;
    v_type := coalesce(v_type, CASE v_r.kind WHEN 'tenancy' THEN 'Tenant registration' WHEN 'shifting' THEN 'Shifting' ELSE initcap(v_r.kind) END);

    IF p_decision = 'changes' THEN
        IF length(coalesce(v_note, '')) NOT BETWEEN 3 AND 500 THEN
            RAISE EXCEPTION 'Write what needs to change';
        END IF;
        UPDATE flat_requests SET status = 'changes_asked', committee_note = v_note WHERE id = p_request_id;
        INSERT INTO request_events (request_id, actor, action, note) VALUES (p_request_id, auth.uid(), 'changes_asked', v_note);
        PERFORM notify_users(v_r.society_id, ARRAY[v_r.applicant_id], 'request', 'Changes needed: ' || v_type, v_note, 'requests', p_request_id);
        RETURN jsonb_build_object('status', 'changes_asked');
    END IF;

    IF p_decision = 'reject' THEN
        IF length(coalesce(v_note, '')) NOT BETWEEN 3 AND 500 THEN
            RAISE EXCEPTION 'Write the reason';
        END IF;
        UPDATE flat_requests SET status = 'rejected', committee_note = v_note, decided_at = now(), decided_by = auth.uid()
        WHERE id = p_request_id;
        INSERT INTO request_events (request_id, actor, action, note) VALUES (p_request_id, auth.uid(), 'rejected', v_note);
        PERFORM notify_users(v_r.society_id, ARRAY[v_r.applicant_id], 'request',
            CASE WHEN v_r.kind = 'noc' THEN 'NOC request declined: ' ELSE 'Request declined: ' END || v_type, v_note, 'requests', p_request_id);
        RETURN jsonb_build_object('status', 'rejected');
    END IF;

    -- approve: every required document is there
    SELECT c ->> 'label' INTO v_missing
    FROM jsonb_array_elements(v_r.checklist) WITH ORDINALITY AS t(c, i)
    WHERE coalesce((c ->> 'required')::boolean, false)
      AND NOT EXISTS (SELECT 1 FROM request_documents d WHERE d.request_id = p_request_id AND d.item_key = c ->> 'key')
    ORDER BY i LIMIT 1;
    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'Add "%" before approving', v_missing;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM society_memberships m WHERE m.unit_id = v_r.unit_id AND m.user_id = v_r.applicant_id AND m.is_active)
       AND NOT EXISTS (SELECT 1 FROM society_memberships m WHERE m.society_id = v_r.society_id AND m.user_id = v_r.applicant_id
                       AND m.is_active AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')) THEN
        RAISE EXCEPTION 'The applicant is no longer a member of this flat';
    END IF;
    -- 043: a society can require the shifting booked first (a move-in for a tenant, a move-out for a sale)
    -- A renewal is the same tenant staying, so no move. A sale needs the move-out approved: once the flat is sold
    -- the seller is no longer a member and a booking still waiting could never be approved.
    IF v_r.kind IN ('tenancy', 'transfer')
       AND NOT (v_r.kind = 'tenancy' AND v_r.details ->> 'renews_id' IS NOT NULL)
       AND coalesce((SELECT shifting_required FROM society_settings WHERE society_id = v_r.society_id), false)
       AND NOT EXISTS (SELECT 1 FROM flat_requests s
                       WHERE s.unit_id = v_r.unit_id AND s.kind = 'shifting'
                         AND s.status IN ('approved', CASE v_r.kind WHEN 'tenancy' THEN 'submitted' ELSE 'approved' END)
                         AND s.details ->> 'direction' = CASE v_r.kind WHEN 'tenancy' THEN 'in' ELSE 'out' END
                         AND s.submitted_at >= v_r.submitted_at - interval '60 days') THEN
        RAISE EXCEPTION 'Book the move-% shifting for this flat first', CASE v_r.kind WHEN 'tenancy' THEN 'in' ELSE 'out' END;
    END IF;

    -- 043: a transfer needs the fees billed, the original share certificate in hand and no dues
    IF v_r.kind = 'transfer' THEN
        -- transfer_flat_owner would overwrite a change that waits for its new owner (2F's correction path)
        IF EXISTS (SELECT 1 FROM unit_ownerships WHERE unit_id = v_r.unit_id AND to_date IS NULL AND owner_user_id IS NULL) THEN
            RAISE EXCEPTION 'This flat has an owner change waiting for the new owner to join';
        END IF;
        IF NOT v_r.details ? 'fees_billed_at' THEN
            RAISE EXCEPTION 'Bill the transfer fees first (₹0 if none)';
        END IF;
        IF NOT coalesce((v_r.details ->> 'certificate_received')::boolean, false) THEN
            RAISE EXCEPTION 'Tick that the original share certificate is received';
        END IF;
        v_dues := flat_dues_on(v_r.unit_id, greatest(v_on, current_date));
        IF v_dues > 0 THEN
            RAISE EXCEPTION 'Clear dues of % before the transfer', inr_text(v_dues);
        END IF;
    END IF;

    UPDATE flat_requests SET status = 'approved', committee_note = v_note, decided_at = now(), decided_by = auth.uid()
    WHERE id = p_request_id;
    INSERT INTO request_events (request_id, actor, action, note) VALUES (p_request_id, auth.uid(), 'approved', v_note);

    -- 041: an approved tenant registration records the tenancy and invites the tenant
    IF v_r.kind = 'tenancy' THEN
        v_tenancy := approve_tenancy(v_r);
        PERFORM notify_users(v_r.society_id, (
            SELECT array_agg(DISTINCT x) FROM (
                SELECT v_r.applicant_id AS x
                UNION SELECT m.user_id FROM society_memberships m
                WHERE m.unit_id = v_r.unit_id AND m.is_active
                  AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            ) y WHERE x IS NOT NULL AND x <> auth.uid()
        ), 'request', 'Tenant registered for flat ' || flat_label(v_r.unit_id), NULL, 'requests', p_request_id);
        RETURN jsonb_build_object('status', 'approved', 'tenancy_id', v_tenancy);
    END IF;

    -- 042: an approved shifting bills the society's charge and refundable deposit for that direction
    IF v_r.kind = 'shifting' THEN
        SELECT * INTO v_set FROM society_settings WHERE society_id = v_r.society_id;
        v_charge := coalesce(CASE v_r.details ->> 'direction' WHEN 'in' THEN v_set.move_in_charge ELSE v_set.move_out_charge END, 0);
        v_deposit := coalesce(CASE v_r.details ->> 'direction' WHEN 'in' THEN v_set.move_in_deposit ELSE v_set.move_out_deposit END, 0);
        v_bill := charge_flat(v_r.unit_id, jsonb_build_array(
            jsonb_build_object('rule_key', 'shifting_charge', 'amount', v_charge,
                'description', 'Shifting charges (' || CASE v_r.details ->> 'direction' WHEN 'in' THEN 'moving in' ELSE 'moving out' END || ')'),
            jsonb_build_object('rule_key', 'shifting_deposit', 'amount', v_deposit, 'description', 'Shifting deposit (refundable)')),
            greatest(v_on + 7, (v_r.details ->> 'date')::date));
        INSERT INTO shiftings (society_id, unit_id, request_id, direction, shift_date, shift_time, vehicle,
                               charge_amount, deposit_amount, bill_id, deposit_status)
        VALUES (v_r.society_id, v_r.unit_id, p_request_id, v_r.details ->> 'direction', (v_r.details ->> 'date')::date,
                (v_r.details ->> 'time')::time, nullif(v_r.details ->> 'vehicle', ''), v_charge, v_deposit, v_bill,
                CASE WHEN v_deposit > 0 THEN 'held' ELSE 'none' END)
        RETURNING id INTO v_shifting;
        PERFORM notify_users(v_r.society_id, (
            SELECT array_agg(DISTINCT x) FROM (
                SELECT v_r.applicant_id AS x
                UNION SELECT m.user_id FROM society_memberships m
                WHERE m.unit_id = v_r.unit_id AND m.is_active
                  AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            ) y WHERE x IS NOT NULL AND x <> auth.uid()
        ), 'request', 'Shifting approved for flat ' || flat_label(v_r.unit_id) || ' on '
                      || to_char((v_r.details ->> 'date')::date, 'DD Mon YYYY'), NULL, 'requests', p_request_id);
        RETURN jsonb_build_object('status', 'approved', 'shifting_id', v_shifting, 'bill_id', v_bill);
    END IF;

    -- 043: an approved transfer runs the owner change (Phase 2F) and records the share certificate
    IF v_r.kind = 'transfer' THEN
        -- told before the change: notifications go to active members, and the seller's owners stop being ones
        SELECT array_agg(DISTINCT x) INTO v_told FROM (
            SELECT v_r.applicant_id AS x
            UNION SELECT m.user_id FROM society_memberships m
            WHERE m.unit_id = v_r.unit_id AND m.is_active
              AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            UNION SELECT unnest(society_managers(v_r.society_id))
        ) y WHERE x IS NOT NULL AND x <> auth.uid();
        PERFORM notify_users(v_r.society_id, v_told, 'request', 'Transfer approved for flat ' || flat_label(v_r.unit_id),
                             NULL, 'requests', p_request_id);
        -- current_date, the day transfer_flat_owner checks against
        v_xfer_date := coalesce((v_r.details ->> 'transfer_date')::date, current_date);
        v_xfer := transfer_flat_owner(v_r.unit_id, v_r.details ->> 'buyer_name', v_r.details ->> 'buyer_email',
                                      v_r.details ->> 'buyer_mobile', v_xfer_date);
        -- a seller on the committee keeps the committee role but not the flat (transfer_flat_owner ends owner memberships only)
        UPDATE society_memberships SET unit_id = NULL, updated_at = timezone('utc'::text, now())
        WHERE unit_id = v_r.unit_id AND is_active AND role IN ('society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member');
        SELECT coalesce(v_r.details ->> 'share_certificate_no', share_certificate_no) INTO v_cert FROM units WHERE id = v_r.unit_id;
        UPDATE units SET share_certificate_no = v_cert, updated_at = timezone('utc'::text, now()) WHERE id = v_r.unit_id;
        UPDATE flat_requests SET details = details || jsonb_strip_nulls(jsonb_build_object(
                'transfer_date', v_xfer_date,
                'endorsed_on', coalesce((v_r.details ->> 'endorsed_on')::date, v_xfer_date),
                'share_certificate_no', v_cert,
                'ownership_id', v_xfer -> 'ownership_id', 'invite_id', v_xfer -> 'invite_id'))
        WHERE id = p_request_id;
        RETURN jsonb_build_object('status', 'approved', 'ownership_id', v_xfer -> 'ownership_id', 'invite_id', v_xfer -> 'invite_id');
    END IF;

    IF v_r.kind = 'noc' THEN
        PERFORM 1 FROM societies WHERE id = v_r.society_id FOR UPDATE;  -- one number at a time per society
        v_doc := render_noc(p_request_id, v_on);
        SELECT coalesce(max(seq), 0) + 1 INTO v_seq FROM noc_letters WHERE society_id = v_r.society_id AND fy = fy_label(v_on);
        v_number := 'NOC/' || fy_label(v_on) || '/' || lpad(v_seq::text, 3, '0');
        INSERT INTO noc_letters (society_id, request_id, number, fy, seq, issued_on, type_name, title, body, signatory,
                                 issued_to, flat_label, dues_amount, created_by)
        VALUES (v_r.society_id, p_request_id, v_number, fy_label(v_on), v_seq, v_on, v_doc ->> 'type_name', v_doc ->> 'title',
                v_doc ->> 'body', v_doc ->> 'signatory', v_doc ->> 'issued_to', v_doc ->> 'flat_label',
                (v_doc ->> 'dues_amount')::numeric, auth.uid())
        RETURNING id INTO v_letter;
        PERFORM notify_users(v_r.society_id, ARRAY[v_r.applicant_id], 'request', 'NOC approved: ' || v_type, v_number, 'requests', p_request_id);
        RETURN jsonb_build_object('status', 'approved', 'letter_id', v_letter, 'number', v_number);
    END IF;

    PERFORM notify_users(v_r.society_id, ARRAY[v_r.applicant_id], 'request', 'Request approved: ' || v_type, v_note, 'requests', p_request_id);
    RETURN jsonb_build_object('status', 'approved');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 026_opening_balance.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.decide_opening_balance(p_society_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_ob opening_balances%ROWTYPE;
    v_problem TEXT;
    v_line RECORD;
    v_cycle UUID;
    v_bill UUID;
    v_seq INT := 0;
    v_dues NUMERIC := 0;
    v_advance NUMERIC := 0;
    v_payable NUMERIC := 0;
    v_tagged JSONB := '[]'::jsonb;
    v_lines JSONB := '[]'::jsonb;
    v_applied JSONB := '[]'::jsonb;
    v_open RECORD;
    v_adv UUID;
    v_used NUMERIC;
    v_alloc NUMERIC;
    v_vseq INT := 0;
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve the opening balance';
    END IF;
    SELECT * INTO v_ob FROM opening_balances WHERE society_id = p_society_id FOR UPDATE;
    IF NOT FOUND OR v_ob.status <> 'submitted' THEN
        RAISE EXCEPTION 'There is no opening balance waiting for approval';
    END IF;
    IF v_ob.submitted_by = auth.uid() THEN
        RAISE EXCEPTION 'You submitted this opening balance; another committee member must approve it';
    END IF;

    IF NOT p_approve THEN
        IF length(trim(coalesce(p_note, ''))) = 0 THEN
            RAISE EXCEPTION 'Give a reason for rejecting';
        END IF;
        UPDATE opening_balances
        SET status = 'draft', decision_note = trim(p_note), decided_by = auth.uid(),
            decided_at = timezone('utc'::text, now()), updated_at = timezone('utc'::text, now())
        WHERE society_id = p_society_id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
        VALUES (p_society_id, auth.uid(), 'opening_balance.rejected', 'opening_balance', p_society_id::text, '{}'::jsonb, trim(p_note));
        RETURN jsonb_build_object('status', 'rejected');
    END IF;

    v_problem := opening_balance_problem(p_society_id);
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION '%', v_problem;
    END IF;

    -- 1. The audited balance sheet, exactly as entered
    PERFORM post_journal(p_society_id, v_ob.audited_as_of, 'opening.balance', p_society_id,
        'Opening balances as on ' || to_char(v_ob.audited_as_of, 'DD-Mon-YYYY') || ' (audited balance sheet)',
        (SELECT coalesce(jsonb_agg(jsonb_build_object('code', x ->> 'code', 'amount', (x ->> 'amount')::numeric)), '[]'::jsonb)
         FROM jsonb_array_elements(v_ob.audited_lines) x));

    -- 2. The catch-up entry
    IF jsonb_array_length(v_ob.catchup_lines) > 0 THEN
        PERFORM post_journal(p_society_id, v_ob.live_on, 'opening.catchup', p_society_id,
            'Catch-up entry from ' || to_char(v_ob.audited_as_of + 1, 'DD-Mon-YYYY') || ' to ' || to_char(v_ob.live_on - 1, 'DD-Mon-YYYY'),
            v_ob.catchup_lines);
    END IF;

    -- 3. Flat-wise dues become opening bills the owners can pay (they post nothing themselves)
    FOR v_line IN
        SELECT u.id AS unit_id, (x ->> 'amount')::numeric AS amount
        FROM jsonb_array_elements(v_ob.flat_lines) x
        JOIN units u ON u.id::text = x ->> 'unit_id'
        JOIN wings w ON w.id = u.wing_id
        WHERE (x ->> 'amount')::numeric > 0
        ORDER BY w.name, u.unit_number
    LOOP
        IF v_cycle IS NULL THEN
            INSERT INTO billing_cycles (society_id, cycle_name, period_start, period_end, due_date, status)
            VALUES (p_society_id, 'Opening balance (dues)', v_ob.live_on, v_ob.live_on, v_ob.live_on, 'published')
            RETURNING id INTO v_cycle;
        END IF;
        v_seq := v_seq + 1;
        INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
                           subtotal_amount, total_amount, amount_paid, balance_due, status, is_opening_balance)
        VALUES (p_society_id, v_cycle, v_line.unit_id, opening_unit_owner(v_line.unit_id), 'OB-' || lpad(v_seq::text, 4, '0'),
                v_ob.live_on, v_ob.live_on, v_line.amount, v_line.amount, 0, v_line.amount, 'issued', true)
        RETURNING id INTO v_bill;
        INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
        VALUES (v_bill, 'Opening balance (dues as on ' || to_char(v_ob.live_on, 'DD-Mon-YYYY') || ')', 1,
                v_line.amount, v_line.amount, v_line.amount);
        v_dues := v_dues + v_line.amount;
        v_tagged := v_tagged || jsonb_build_object('code', '1200', 'amount', v_line.amount, 'party', v_line.unit_id::text,
            'narration', 'Opening dues — ' || party_name(p_society_id, 'flat', v_line.unit_id::text));
    END LOOP;

    -- 4. Flat-wise advances: held for the flat and used on its open bills now, then on new bills
    FOR v_line IN
        SELECT u.id AS unit_id, -(x ->> 'amount')::numeric AS amount
        FROM jsonb_array_elements(v_ob.flat_lines) x
        JOIN units u ON u.id::text = x ->> 'unit_id'
        JOIN wings w ON w.id = u.wing_id
        WHERE (x ->> 'amount')::numeric < 0
        ORDER BY w.name, u.unit_number
    LOOP
        v_advance := v_advance + v_line.amount;
        v_tagged := v_tagged || jsonb_build_object('code', '2300', 'amount', -v_line.amount, 'party', v_line.unit_id::text,
            'narration', 'Opening advance — ' || party_name(p_society_id, 'flat', v_line.unit_id::text));

        INSERT INTO opening_advances (society_id, unit_id, amount, remaining, as_of)
        VALUES (p_society_id, v_line.unit_id, v_line.amount, v_line.amount, v_ob.live_on)
        RETURNING id INTO v_adv;
        v_used := 0;
        FOR v_open IN
            SELECT b.id, b.balance_due FROM bills b
            WHERE b.society_id = p_society_id AND b.unit_id = v_line.unit_id AND b.balance_due > 0
              AND b.status IN ('issued', 'partially_paid', 'overdue')
            ORDER BY b.due_date, b.bill_date, b.bill_number
            FOR UPDATE
        LOOP
            EXIT WHEN v_used >= v_line.amount;
            v_alloc := least(v_open.balance_due, v_line.amount - v_used);
            UPDATE bills
            SET amount_paid = amount_paid + v_alloc,
                balance_due = balance_due - v_alloc,
                status = CASE WHEN balance_due - v_alloc <= 0 THEN 'paid' ELSE 'partially_paid' END,
                updated_at = timezone('utc'::text, now())
            WHERE id = v_open.id;
            v_used := v_used + v_alloc;
        END LOOP;
        IF v_used > 0 THEN
            UPDATE opening_advances SET remaining = remaining - v_used WHERE id = v_adv;
            v_applied := v_applied || jsonb_build_object('id', v_adv, 'unit_id', v_line.unit_id, 'used', v_used);
        END IF;
    END LOOP;

    -- 5. Vendor-wise payables: an approved bill per vendor, paid like any other
    FOR v_line IN
        SELECT v.id AS vendor_id, (x ->> 'amount')::numeric AS amount
        FROM jsonb_array_elements(v_ob.vendor_lines) x
        JOIN vendors v ON v.id::text = x ->> 'vendor_id'
        ORDER BY v.name
    LOOP
        v_payable := v_payable + v_line.amount;
        v_tagged := v_tagged || jsonb_build_object('code', '2000', 'amount', -v_line.amount, 'party', v_line.vendor_id::text,
            'narration', 'Opening payable — ' || party_name(p_society_id, 'vendor', v_line.vendor_id::text));

        v_vseq := v_vseq + 1;
        PERFORM set_config('sahvaas.expense_workflow', 'on', true);
        PERFORM set_config('sahvaas.opening_payable', 'on', true);
        INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, gst_amount, tds_amount,
                              invoice_number, invoice_date, expense_type, status, approved_by, approved_at, is_opening_balance)
        VALUES (p_society_id, v_line.vendor_id, 'other',
                'Opening balance (payable as on ' || to_char(v_ob.live_on, 'DD-Mon-YYYY') || ')',
                v_line.amount, 0, 0, 'OB-' || lpad(v_vseq::text, 4, '0'), v_ob.live_on, 'revenue', 'approved',
                auth.uid(), timezone('utc'::text, now()), true);
        PERFORM set_config('sahvaas.opening_payable', 'off', true);
        PERFORM set_config('sahvaas.expense_workflow', 'off', true);
    END LOOP;

    -- 6. Move those amounts from the control ledgers onto each flat and vendor
    IF v_dues <> 0 THEN
        v_lines := v_lines || jsonb_build_object('code', '1200', 'amount', -v_dues, 'narration', 'Members'' dues moved to flats');
    END IF;
    IF v_advance <> 0 THEN
        v_lines := v_lines || jsonb_build_object('code', '2300', 'amount', v_advance, 'narration', 'Advances moved to flats');
    END IF;
    IF v_payable <> 0 THEN
        v_lines := v_lines || jsonb_build_object('code', '2000', 'amount', v_payable, 'narration', 'Sundry Creditors moved to vendors');
    END IF;
    PERFORM post_journal(p_society_id, v_ob.live_on, 'opening.parties', p_society_id,
        'Opening dues, advances and payables by flat and vendor as on ' || to_char(v_ob.live_on, 'DD-Mon-YYYY'),
        v_lines || v_tagged);

    -- 7. Opening advances used on bills already issued
    FOR v_line IN
        SELECT (x ->> 'id')::uuid AS id, (x ->> 'unit_id')::uuid AS unit_id, (x ->> 'used')::numeric AS used
        FROM jsonb_array_elements(v_applied) x
    LOOP
        PERFORM post_journal(p_society_id, current_date, 'opening_advance.applied', v_line.id,
            'Opening advance adjusted against bills of ' || party_name(p_society_id, 'flat', v_line.unit_id::text),
            jsonb_build_array(
                jsonb_build_object('code', '2300', 'amount', v_line.used, 'party', v_line.unit_id::text),
                jsonb_build_object('code', '1200', 'amount', -v_line.used, 'party', v_line.unit_id::text)));
    END LOOP;

    UPDATE opening_balances
    SET status = 'approved', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()),
        updated_at = timezone('utc'::text, now())
    WHERE society_id = p_society_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'opening_balance.approved', 'opening_balance', p_society_id::text,
            jsonb_build_object('audited_as_of', v_ob.audited_as_of, 'live_on', v_ob.live_on, 'opening_bills', v_seq,
                               'dues', v_dues, 'advances', v_advance, 'payables', v_payable));
    RETURN jsonb_build_object('status', 'approved', 'opening_bills', v_seq);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.decide_books_import(p_society_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_note TEXT := nullif(btrim(coalesce(p_note, '')), '');
    v_society TEXT := (SELECT name FROM societies WHERE id = p_society_id);
    v_targets JSONB;
    v_match JSONB;
    v_totals JSONB;
    v_row RECORD;
    v_code TEXT;
    v_next INT;
    v_lines JSONB;
    v_named JSONB;
    v_accounts JSONB;
    v_vouchers JSONB;
    v_prior JSONB;
    v_prior_filled BOOLEAN := false;
    v_cycle UUID;
    v_bill_no INT;
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve the import';
    END IF;
    SELECT * INTO v_imp FROM book_imports WHERE society_id = p_society_id AND status <> 'undone' FOR UPDATE;
    IF v_imp.status IS DISTINCT FROM 'submitted' THEN
        RAISE EXCEPTION 'There is no import waiting for approval';
    END IF;
    -- whoever uploaded the file is a preparer too, even when someone else submitted it (Ruling R21)
    IF v_imp.submitted_by = auth.uid() OR v_imp.prepared_by = auth.uid() THEN
        RAISE EXCEPTION 'You submitted this; another committee member must approve it';
    END IF;

    IF NOT coalesce(p_approve, false) THEN
        IF v_note IS NULL THEN
            RAISE EXCEPTION 'Give a reason for rejecting';
        END IF;
        UPDATE book_imports
        SET status = 'draft', decision_note = v_note, decided_by = auth.uid(), decided_at = timezone('utc'::text, now()),
            submitted_by = NULL, submitted_at = NULL, updated_at = timezone('utc'::text, now())
        WHERE id = v_imp.id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
        VALUES (p_society_id, auth.uid(), 'books_import.rejected', 'books_import', v_imp.id::text, '{}'::jsonb, v_note);
        -- no society on it: the preparer is often the society's CA, who is not a member (notify_users skips non-members)
        PERFORM notify_users(NULL, ARRAY[v_imp.prepared_by, v_imp.submitted_by], 'books_import',
            'Books import sent back: ' || v_note, v_society, 'opening', v_imp.id);
        RETURN books_import(p_society_id);
    END IF;

    -- The society first, as post_journal and verify_payment lock it: no app entry dated on or before D, no bill or
    -- payment for a flat, can come in between the checks below and the posting (journal numbers need it too)
    PERFORM 1 FROM societies WHERE id = p_society_id FOR UPDATE;

    -- The checks again: no problems, then (below) a trial balance that matches
    SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) INTO v_targets FROM book_import_targets(v_imp.id) t;
    IF EXISTS (SELECT 1 FROM book_import_problem_list(v_imp.id, v_targets)) THEN
        RAISE EXCEPTION 'Fix the problems first';
    END IF;

    -- 1. Every name the rows use for the first time becomes a ledger under its head, or a vendor (name only)
    FOR v_row IN
        SELECT t.target, t.head, t.name FROM jsonb_to_recordset(v_targets) AS t(row_no INT, name TEXT, head TEXT, target TEXT)
        WHERE t.target ~ '^[NW]:'
        ORDER BY t.row_no
    LOOP
        IF v_row.target LIKE 'N:%' THEN
            PERFORM import_add_ledger(p_society_id, import_head_group(v_row.head), v_row.name);
        ELSE
            INSERT INTO vendors (society_id, name, phone) VALUES (p_society_id, v_row.name, '');
        END IF;
    END LOOP;
    -- now every row names an existing ledger, flat, vendor or asset type, and the match is keyed by them
    SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) INTO v_targets FROM book_import_targets(v_imp.id) t;
    v_match := book_import_match_of(v_imp.id, v_targets, 0);
    IF NOT (v_match ->> 'can_submit')::boolean THEN
        RAISE EXCEPTION '%', v_match ->> 'blocker';
    END IF;
    v_totals := book_import_totals(v_match);

    -- Lookups for the writing below, each a JSONB value worked out once rather than a join: the planner has no
    -- statistics on rows this transaction writes, and a join it misjudges reads the 50,000 lines once per row
    -- of the other side. v_named: a ledger name's first Ledgers row, {code, party, head, name}.
    SELECT coalesce(jsonb_object_agg(n.norm, jsonb_build_object('code', n.code, 'party', n.party, 'head', n.head, 'name', n.name)),
                    '{}'::jsonb)
    INTO v_named
    FROM (
        SELECT DISTINCT ON (l.norm) l.norm, l.name, l.head,
               coalesce(t.code, CASE WHEN t.unit_id IS NOT NULL THEN '1200' ELSE '2000' END) AS code,
               coalesce(t.unit_id, t.vendor_id)::text AS party
        FROM book_import_ledgers l
        JOIN jsonb_to_recordset(v_targets) AS t(row_no INT, code TEXT, unit_id UUID, vendor_id UUID) ON t.row_no = l.row_no
        WHERE l.import_id = v_imp.id
        ORDER BY l.norm, l.row_no
    ) n;
    SELECT coalesce(jsonb_object_agg(a.code, a.id), '{}'::jsonb) INTO v_accounts
    FROM accounts a WHERE a.society_id = p_society_id AND a.is_active;
    -- the opening and the vouchers are written without post_journal, so its check is made here
    SELECT n.value ->> 'code' INTO v_code FROM jsonb_each(v_named) n WHERE NOT v_accounts ? (n.value ->> 'code') LIMIT 1;
    IF v_code IS NOT NULL THEN
        RAISE EXCEPTION 'Ledger % is inactive', v_code;
    END IF;

    -- Register assets: each fixed-asset opening (at cost, written down by its accumulated depreciation) and each
    -- purchase in the period (a debit on a fixed-asset row), put to use on the voucher's date
    v_next := next_society_number(p_society_id, 'fixed_assets', 'asset_number', 'FA-');
    INSERT INTO fixed_assets (society_id, asset_number, name, account_code, put_to_use_date, cost, opening_wdv, opening_as_of,
                              dep_rate, created_by, book_import_id)
    SELECT p_society_id, 'FA-' || lpad((v_next - 1 + row_number() OVER (ORDER BY a.kind, a.row_no))::text, 4, '0'),
           a.name, a.code, a.put_to_use, a.cost, a.wdv, a.as_of, asset_dep_rate(p_society_id, a.code), auth.uid(), v_imp.id
    FROM (
        SELECT 0 AS kind, l.row_no, l.name, v_named -> l.norm ->> 'code' AS code, l.put_to_use, l.opening AS cost,
               l.opening - l.acc_dep AS wdv, v_imp.fy_start - 1 AS as_of
        FROM book_import_ledgers l
        WHERE l.import_id = v_imp.id AND l.head = 'fixed_asset' AND l.opening > 0
        UNION ALL
        SELECT 1, li.row_no, (v_named -> li.norm ->> 'name') || ' (' || concat_ws(' ', li.voucher_type, li.voucher_no) || ')',
               v_named -> li.norm ->> 'code', li.entry_date, li.amount, NULL, NULL
        FROM book_import_lines li
        WHERE li.import_id = v_imp.id AND li.amount > 0 AND v_named -> li.norm ->> 'head' = 'fixed_asset'
    ) a;

    -- 2 and 3. The opening and every voucher, one journal each, written together rather than one post_journal call
    -- each. Here a voucher is known by its first row (the opening by 0). The journals are numbered the opening
    -- first, then by date and first row; each line keeps post_journal's running balance.
    SELECT count(*) INTO v_next FROM journal_entries WHERE society_id = p_society_id;  -- the society is locked (above)
    SELECT jsonb_object_agg(v.first_row::text, jsonb_build_object(
               'id', gen_random_uuid(), 'journal', CASE WHEN v.posts THEN gen_random_uuid() END, 'key', v.voucher_key,
               'date', v.entry_date, 'type', v.voucher_type, 'no', v.voucher_no, 'narration', v.narration,
               'number', CASE WHEN v.posts THEN 'JV-' || lpad((v_next + v.seq)::text, 6, '0') END))
    INTO v_vouchers
    FROM (
        SELECT u.*, count(*) FILTER (WHERE u.posts) OVER (ORDER BY u.entry_date, u.first_row) AS seq
        FROM (
            SELECT 0 AS first_row, 'opening' AS voucher_key, v_imp.fy_start - 1 AS entry_date, 'Opening' AS voucher_type,
                   NULL::text AS voucher_no, 'Imported opening balances as on ' || to_char(v_imp.fy_start - 1, 'DD-Mon-YYYY') AS narration,
                   EXISTS (SELECT 1 FROM book_import_ledgers l WHERE l.import_id = v_imp.id
                           GROUP BY v_named -> l.norm ->> 'code', v_named -> l.norm ->> 'party' HAVING sum(l.opening) <> 0) AS posts
            UNION ALL
            SELECT min(li.row_no), book_import_voucher_key(li.entry_date, lower(coalesce(li.voucher_type, '')), li.voucher_no),
                   li.entry_date, (array_agg(li.voucher_type ORDER BY li.row_no))[1], li.voucher_no,
                   'Imported ' || coalesce((array_agg(li.voucher_type ORDER BY li.row_no))[1], 'voucher') || ' ' || li.voucher_no
                       || coalesce(': ' || (array_agg(li.narration ORDER BY li.row_no) FILTER (WHERE li.narration IS NOT NULL))[1], ''),
                   bool_or(li.amount <> 0)
            FROM book_import_lines li
            WHERE li.import_id = v_imp.id
            GROUP BY li.entry_date, lower(coalesce(li.voucher_type, '')), li.voucher_no
        ) u
    ) v;

    INSERT INTO journal_entries (id, society_id, entry_number, entry_date, reference_event_type, reference_event_id, narration, is_posted)
    SELECT (e.value ->> 'journal')::uuid, p_society_id, e.value ->> 'number', (e.value ->> 'date')::date,
           CASE WHEN e.key = '0' THEN 'import.opening' ELSE 'import.voucher' END, (e.value ->> 'id')::uuid, e.value ->> 'narration', true
    FROM jsonb_each(v_vouchers) e
    WHERE e.value ->> 'journal' IS NOT NULL;
    INSERT INTO book_import_vouchers (id, import_id, voucher_key, entry_date, voucher_type, voucher_no, journal_entry_id)
    SELECT (e.value ->> 'id')::uuid, v_imp.id, e.value ->> 'key', (e.value ->> 'date')::date, e.value ->> 'type',
           e.value ->> 'no', (e.value ->> 'journal')::uuid
    FROM jsonb_each(v_vouchers) e;

    SELECT coalesce(jsonb_object_agg(l.account_id, l.amount), '{}'::jsonb) INTO v_prior
    FROM (SELECT account_id, sum(amount) AS amount FROM ledger_entries WHERE society_id = p_society_id GROUP BY account_id) l;
    INSERT INTO ledger_entries (society_id, account_id, journal_entry_id, date, amount, balance_after, narration, party_key)
    SELECT p_society_id, x.account_id, x.journal_id, x.entry_date, x.amount,
           coalesce((v_prior ->> x.account_id::text)::numeric, 0)
               + sum(x.amount) OVER (PARTITION BY x.account_id ORDER BY x.number, x.seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
           x.narration, x.party
    FROM (
        SELECT (v_accounts ->> y.code)::uuid AS account_id, (y.voucher ->> 'journal')::uuid AS journal_id,
               (y.voucher ->> 'date')::date AS entry_date, y.voucher ->> 'number' AS number, y.party, y.amount,
               coalesce(y.narration, y.voucher ->> 'narration') AS narration, y.seq
        FROM (
            -- the opening: each target's openings added
            SELECT v_vouchers -> '0' AS voucher, v_named -> l.norm ->> 'code' AS code, v_named -> l.norm ->> 'party' AS party,
                   sum(l.opening) AS amount, NULL::text AS narration, min(l.row_no) AS seq
            FROM book_import_ledgers l
            WHERE l.import_id = v_imp.id
            GROUP BY 2, 3
            UNION ALL
            -- every voucher line, its narration kept
            SELECT v_vouchers -> z.first_row::text, v_named -> z.norm ->> 'code', v_named -> z.norm ->> 'party', z.amount,
                   z.narration, z.row_no
            FROM (
                SELECT li.norm, li.amount, li.narration, li.row_no,
                       min(li.row_no) OVER (PARTITION BY li.entry_date, lower(coalesce(li.voucher_type, '')), li.voucher_no) AS first_row
                FROM book_import_lines li
                WHERE li.import_id = v_imp.id
            ) z
        ) y
        WHERE y.amount <> 0
    ) x;

    -- 4. The round-off on D: each target that differs brought to the old figure, the rest to Round Off
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'code', CASE WHEN x.key LIKE 'F:%' THEN '1200' WHEN x.key LIKE 'V:%' THEN '2000' ELSE substr(x.key, 3) END,
               'party', CASE WHEN x.key ~ '^[FV]:' THEN substr(x.key, 3) END,
               'amount', x.difference)), '[]'::jsonb)
    INTO v_lines
    FROM (SELECT r ->> 'key' AS key, (r ->> 'difference')::numeric AS difference FROM jsonb_array_elements(v_match -> 'rows') r) x
    WHERE x.difference <> 0 AND x.key NOT LIKE 'X:%';
    IF (v_totals ->> 'round_off')::numeric <> 0 THEN
        -- an active income or expense ledger named Round Off, else a new one (the match made sure it can be made)
        v_code := NULL;
        SELECT a.code INTO v_code FROM accounts a
        WHERE a.society_id = p_society_id AND a.is_active AND a.type IN ('income', 'expense')
          AND import_norm(a.name) = 'roundoff'
        ORDER BY a.type = 'expense' DESC, a.code
        LIMIT 1;
        IF v_code IS NULL THEN
            v_code := import_add_ledger(p_society_id, 'expenses', 'Round Off');
        END IF;
        v_lines := v_lines || jsonb_build_object('code', v_code, 'amount', (v_totals ->> 'round_off')::numeric);
    END IF;
    PERFORM post_journal(p_society_id, v_imp.as_of, 'import.round_off', v_imp.id,
        'Imported round-off to the old trial balance as on ' || to_char(v_imp.as_of, 'DD-Mon-YYYY'), v_lines);

    -- 5. Go-live (Ruling R14). The opening assets come into the register's model: an asset type ledger holds an opening
    -- asset at its written-down value and 1590 only the depreciation Sahvaas posts (dispose_asset, 028, relies on it).
    -- So on D + 1 (the first open day, as the advance moves) 1590 is debited and each asset type credited by its
    -- opening assets' accumulated depreciation; on D both still match the old books. Nothing when none have any.
    SELECT jsonb_build_array(jsonb_build_object('code', '1590', 'amount', coalesce(sum(f.dep), 0)))
           || coalesce(jsonb_agg(jsonb_build_object('code', f.account_code, 'amount', -f.dep) ORDER BY f.account_code), '[]'::jsonb)
    INTO v_lines
    FROM (SELECT a.account_code::text AS account_code, sum(a.cost - a.opening_wdv) AS dep
          FROM fixed_assets a WHERE a.book_import_id = v_imp.id AND a.opening_as_of IS NOT NULL
          GROUP BY a.account_code HAVING sum(a.cost - a.opening_wdv) <> 0) f;
    PERFORM post_journal(p_society_id, greatest(v_imp.as_of + 1, books_locked_until(p_society_id) + 1), 'import.asset_netting', v_imp.id,
        'Imported opening assets at their written-down value: accumulated depreciation as on '
            || to_char(v_imp.fy_start - 1, 'DD-Mon-YYYY') || ' set off against cost', v_lines);

    -- Each flat's and vendor's balance on D (each target ends on the old figure) becomes the app's own items: the
    -- opening dues cycle and the first OB- number worked out once, at the first flat that owes
    FOR v_row IN
        SELECT u.id, x.ends
        FROM (SELECT substr(r ->> 'key', 3)::uuid AS unit_id, (r ->> 'ours')::numeric + (r ->> 'difference')::numeric AS ends
              FROM jsonb_array_elements(v_match -> 'rows') r WHERE r ->> 'key' LIKE 'F:%') x
        JOIN units u ON u.id = x.unit_id
        JOIN wings w ON w.id = u.wing_id
        WHERE x.ends <> 0
        ORDER BY w.name, u.unit_number
    LOOP
        IF v_row.ends > 0 AND v_cycle IS NULL THEN
            v_cycle := import_dues_cycle(v_imp.id);
            v_bill_no := next_society_number(p_society_id, 'bills', 'bill_number', 'OB-');
        END IF;
        v_bill_no := import_sync_flat(v_imp.id, v_row.id, v_row.ends, v_cycle, v_bill_no);
    END LOOP;
    FOR v_row IN
        SELECT v.id, x.ends
        FROM (SELECT substr(r ->> 'key', 3)::uuid AS vendor_id, (r ->> 'ours')::numeric + (r ->> 'difference')::numeric AS ends
              FROM jsonb_array_elements(v_match -> 'rows') r WHERE r ->> 'key' LIKE 'V:%') x
        JOIN vendors v ON v.id = x.vendor_id
        ORDER BY v.name
    LOOP
        PERFORM import_set_vendor_payable(v_imp.id, v_row.id, v_row.ends);
    END LOOP;

    -- 6. Last year's balance sheet column from the openings, unless one is saved: ledgers at their openings, asset
    -- types at their written-down value and no 1590 line (as go-live holds them, R14), flats' debits to 1200 and
    -- credits to 2300, vendors net to 2000. It balances: the accumulated depreciation column equals the 1590 openings.
    IF NOT EXISTS (SELECT 1 FROM prior_year_balances WHERE society_id = p_society_id AND fy_end = v_imp.fy_start - 1) THEN
        INSERT INTO prior_year_balances (society_id, fy_end, account_code, amount, entered_by)
        SELECT p_society_id, v_imp.fy_start - 1, x.code, sum(x.amount), auth.uid()
        FROM (
            SELECT CASE WHEN o.code = '1200' AND o.amount < 0 THEN '2300' ELSE o.code END AS code, o.amount
            FROM (SELECT v_named -> l.norm ->> 'code' AS code, v_named -> l.norm ->> 'party' AS party,
                         sum(l.opening - CASE WHEN l.head = 'fixed_asset' THEN l.acc_dep ELSE 0 END) AS amount
                  FROM book_import_ledgers l WHERE l.import_id = v_imp.id AND l.head <> 'acc_dep' GROUP BY 1, 2) o
        ) x
        GROUP BY x.code
        HAVING sum(x.amount) <> 0;
        v_prior_filled := true;  -- so an undo removes it (R15)
    END IF;

    -- 7. Approved; the preparer hears of it (no resident does)
    UPDATE book_imports
    SET status = 'approved', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()), decision_note = v_note,
        prior_year_filled = v_prior_filled, updated_at = timezone('utc'::text, now())
    WHERE id = v_imp.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'books_import.approved', 'books_import', v_imp.id::text,
            jsonb_build_object('as_of', v_imp.as_of, 'vouchers', (SELECT count(*) FROM book_import_vouchers WHERE import_id = v_imp.id),
                               'totals', v_totals));
    PERFORM notify_users(NULL, ARRAY[v_imp.prepared_by, v_imp.submitted_by], 'books_import',
        'Books import approved for ' || v_society, NULL, 'opening', v_imp.id);
    RETURN books_import(p_society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.decide_import_correction(p_correction_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_c book_import_corrections%ROWTYPE;
    v_imp book_imports%ROWTYPE;
    v_v book_import_vouchers%ROWTYPE;
    v_note TEXT := nullif(btrim(coalesce(p_note, '')), '');
    v_society TEXT;
    v_label TEXT;
    v_date DATE;
    v_for TEXT := '';
    v_old JSONB;
    v_reversal UUID;
    v_journal UUID;
    v_row RECORD;
    v_balance NUMERIC;
    v_cycle UUID;
    v_bill_no INT;
BEGIN
    -- the import first, locked: an undo locks it too, so a correction is never posted while the import is
    -- reversed (Ruling R12)
    SELECT b.* INTO v_imp FROM book_imports b
    WHERE b.id = (SELECT c.import_id FROM book_import_corrections c WHERE c.id = p_correction_id)
    FOR UPDATE;
    SELECT * INTO v_c FROM book_import_corrections WHERE id = p_correction_id FOR UPDATE;
    IF v_c.id IS NULL OR NOT (is_platform_admin() OR is_society_approver(v_imp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve a correction';
    END IF;
    IF v_imp.status <> 'approved' THEN
        RAISE EXCEPTION 'This import is no longer approved';
    END IF;
    IF v_c.status <> 'submitted' THEN
        RAISE EXCEPTION 'This correction is not waiting for approval';
    END IF;
    IF v_c.prepared_by = auth.uid() THEN
        RAISE EXCEPTION 'You submitted this; another committee member must approve it';
    END IF;
    SELECT * INTO v_v FROM book_import_vouchers WHERE id = v_c.voucher_id FOR UPDATE;
    v_label := import_voucher_label(v_v.voucher_key, v_v.voucher_type, v_v.voucher_no);
    v_society := (SELECT name FROM societies WHERE id = v_imp.society_id);

    IF NOT coalesce(p_approve, false) THEN
        IF v_note IS NULL THEN
            RAISE EXCEPTION 'Give a reason for rejecting';
        END IF;
        UPDATE book_import_corrections
        SET status = 'rejected', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()), decision_note = v_note
        WHERE id = v_c.id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
        VALUES (v_imp.society_id, auth.uid(), 'books_import.correction_rejected', 'books_import', v_imp.id::text,
                jsonb_build_object('correction', v_c.id, 'voucher', v_v.id, 'label', v_label), v_note);
        -- no society on it: the preparer is often the society's CA, who is not a member (as decide_books_import)
        PERFORM notify_users(NULL, ARRAY[v_c.prepared_by], 'books_import',
            'Correction to ' || v_label || ' sent back: ' || v_note, v_society, 'opening', v_imp.id);
        RETURN books_import(v_imp.society_id);
    END IF;

    -- The society before the flats' bills, in the order verify_payment and undo take them
    PERFORM 1 FROM societies WHERE id = v_imp.society_id FOR UPDATE;

    -- On the voucher's date, or the first open day when its year is locked (with its own date in the narrations)
    v_date := greatest(v_v.entry_date, books_locked_until(v_imp.society_id) + 1);
    IF v_date <> v_v.entry_date THEN
        v_for := ' [for ' || to_char(v_v.entry_date, 'DD-Mon-YYYY') || ']';
    END IF;
    v_old := import_journal_lines(v_v.journal_entry_id);
    v_reversal := import_reverse_journal(v_v.journal_entry_id, 'import.voucher_reversed', v_c.id, v_date,
        'Reversal of imported ' || v_label || ': ' || v_c.reason || v_for);
    IF jsonb_array_length(v_c.lines) > 0 THEN
        v_journal := post_journal(v_imp.society_id, v_date, 'import.voucher_corrected', v_c.id,
            'Correction of imported ' || v_label || ': ' || v_c.reason || v_for, v_c.lines);
    END IF;
    UPDATE book_import_vouchers
    SET journal_entry_id = v_journal, status = CASE WHEN jsonb_array_length(v_c.lines) = 0 THEN 'removed' ELSE 'corrected' END
    WHERE id = v_v.id;

    -- Dues in step: each flat's change (new party lines less old) becomes payable items, as at go-live; each vendor
    -- whose balance moves gets its opening payable for its new balance on D (the import's current journals)
    FOR v_row IN
        SELECT x.kind, x.party, sum(x.amount) AS delta
        FROM (
            SELECT CASE WHEN o ->> 'code' = '2000' THEN 'vendor' ELSE 'flat' END AS kind, o ->> 'party' AS party,
                   -(o ->> 'amount')::numeric AS amount
            FROM jsonb_array_elements(v_old) o WHERE o ? 'party'
            UNION ALL
            SELECT CASE WHEN n ->> 'code' = '2000' THEN 'vendor' ELSE 'flat' END, n ->> 'party', (n ->> 'amount')::numeric
            FROM jsonb_array_elements(v_c.lines) n WHERE n ? 'party'
        ) x
        LEFT JOIN units u ON x.kind = 'flat' AND u.id::text = x.party
        LEFT JOIN wings w ON w.id = u.wing_id
        GROUP BY x.kind, x.party, w.name, u.unit_number
        HAVING sum(x.amount) <> 0
        ORDER BY x.kind, w.name, u.unit_number, x.party
    LOOP
        IF v_row.kind = 'flat' THEN
            IF v_row.delta > 0 AND v_cycle IS NULL THEN
                v_cycle := import_dues_cycle(v_imp.id);
                v_bill_no := next_society_number(v_imp.society_id, 'bills', 'bill_number', 'OB-');
            END IF;
            v_bill_no := import_sync_flat(v_imp.id, v_row.party::uuid, v_row.delta, v_cycle, v_bill_no);
        ELSE
            SELECT coalesce(sum(l.amount), 0) INTO v_balance
            FROM ledger_entries l
            JOIN accounts a ON a.id = l.account_id
            WHERE l.society_id = v_imp.society_id AND a.code = '2000' AND l.party_key = v_row.party
              AND l.journal_entry_id IN (
                  SELECT bv.journal_entry_id FROM book_import_vouchers bv WHERE bv.import_id = v_imp.id
                  UNION ALL
                  SELECT j.id FROM journal_entries j
                  WHERE j.society_id = v_imp.society_id AND j.reference_event_type = 'import.round_off' AND j.reference_event_id = v_imp.id);
            PERFORM import_set_vendor_payable(v_imp.id, v_row.party::uuid, v_balance);
        END IF;
    END LOOP;

    UPDATE book_import_corrections
    SET status = 'approved', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()), decision_note = v_note
    WHERE id = v_c.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_imp.society_id, auth.uid(), 'books_import.correction_approved', 'books_import', v_imp.id::text,
            jsonb_build_object('correction', v_c.id, 'voucher', v_v.id, 'label', v_label, 'date', v_date,
                               'reversal', v_reversal, 'journal', v_journal));
    PERFORM notify_users(NULL, ARRAY[v_c.prepared_by], 'books_import', 'Correction approved: ' || v_label, v_society,
        'opening', v_imp.id);
    RETURN books_import(v_imp.society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.undo_books_import(p_society_id UUID, p_reason TEXT)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_reason TEXT := nullif(btrim(coalesce(p_reason, '')), '');
    v_narration TEXT;
    v_blocker TEXT;
    v_code TEXT;
    v_next INT;
    v_rev JSONB;
    v_prior JSONB;
    v_bills INT;
    v_advances INT;
    v_payables INT;
    v_assets INT;
    v_prior_rows INT := 0;
    v_cycle UUID;
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can undo the import';
    END IF;
    -- locked, as a correction's proposal and decision lock it: neither runs while the import is reversed (Ruling R12)
    SELECT * INTO v_imp FROM book_imports WHERE society_id = p_society_id AND status <> 'undone' FOR UPDATE;
    IF v_imp.status IS DISTINCT FROM 'approved' THEN
        RAISE EXCEPTION 'There is no approved import to undo';
    END IF;
    IF v_reason IS NULL THEN
        RAISE EXCEPTION 'Give a reason for undoing the import';
    END IF;
    -- The society, then what the import made, before the checks: verify_payment locks the society and then the bills
    -- it pays, and the late-fee run, a vendor payment or a new bill taking an advance lock the rows themselves. Held
    -- here, none of them can change an opening dues bill, advance or payable between the checks and the undo; one
    -- that came first is seen by the checks. (The society's lock also numbers the journals, as post_journal.)
    PERFORM 1 FROM societies WHERE id = p_society_id FOR UPDATE;
    -- the opening dues bills as import_opening_bills finds them, by the society's index (a join to that function's
    -- rows could read every society's bills)
    SELECT c.id INTO v_cycle FROM billing_cycles c
    WHERE c.society_id = p_society_id AND c.period_start = v_imp.as_of + 1 AND c.period_end = v_imp.as_of + 1 AND c.book_import_id = v_imp.id;
    PERFORM 1 FROM bills WHERE society_id = p_society_id AND cycle_id = v_cycle AND is_opening_balance FOR UPDATE;
    PERFORM 1 FROM opening_advances WHERE society_id = p_society_id AND book_import_id = v_imp.id FOR UPDATE;
    PERFORM 1 FROM expenses WHERE society_id = p_society_id AND book_import_id = v_imp.id AND status <> 'voided' FOR UPDATE;
    PERFORM 1 FROM fixed_assets WHERE society_id = p_society_id AND book_import_id = v_imp.id AND status <> 'voided' FOR UPDATE;
    v_blocker := book_import_undo_blocker(v_imp.id);
    IF v_blocker IS NOT NULL THEN
        RAISE EXCEPTION '%', v_blocker;
    END IF;
    v_narration := 'Import undone: ' || v_reason;

    -- 1. The journals to reverse, each with its reversal's id, date and number: a JSONB value worked out once (as
    --    approval's lookups are). They are numbered after the society's journals in the originals' order, as one
    --    post_journal call each would number them.
    SELECT count(*) INTO v_next FROM journal_entries WHERE society_id = p_society_id;
    --    An opening dues bill a correction made took from the flat's held advance (ledger_apply_advance's
    --    advance.applied, keyed by the bill; the checks made sure nothing else paid it): that is the import's too. Its
    --    lines carry no party (025's party_entries finds the flat from the bill), so its reversal names the flat.
    SELECT coalesce(jsonb_object_agg(j.id, jsonb_build_object(
               'id', gen_random_uuid(), 'date', j.entry_date, 'number', 'JV-' || lpad((v_next + j.seq)::text, 6, '0'),
               'party', j.party)),
           '{}'::jsonb)
    INTO v_rev
    FROM (
        SELECT j.id, j.entry_date, row_number() OVER (ORDER BY j.entry_number) AS seq, ob.unit_id::text AS party
        FROM journal_entries j
        LEFT JOIN import_opening_bills(v_imp.id) ob ON j.reference_event_type = 'advance.applied' AND ob.id = j.reference_event_id
                                                   AND ob.status <> 'cancelled'
        WHERE j.society_id = p_society_id
          AND (   (j.reference_event_type IN ('import.opening', 'import.voucher')
                   AND j.reference_event_id IN (SELECT v.id FROM book_import_vouchers v WHERE v.import_id = v_imp.id))
               OR (j.reference_event_type IN ('import.round_off', 'import.asset_netting') AND j.reference_event_id = v_imp.id)
               OR (j.reference_event_type IN ('import.advance_moved', 'opening_advance.applied')
                   AND j.reference_event_id IN (SELECT a.id FROM opening_advances a
                                                WHERE a.society_id = p_society_id AND a.book_import_id = v_imp.id))
               OR (j.reference_event_type IN ('import.voucher_reversed', 'import.voucher_corrected')
                   AND j.reference_event_id IN (SELECT c.id FROM book_import_corrections c WHERE c.import_id = v_imp.id))
               OR ob.id IS NOT NULL)
    ) j;

    -- 2. import_reverse_journal(j, 'import.undone', j's id, j's date, 'Import undone: <reason>') for every one, written
    --    together rather than one post_journal call each (it re-sums a ledger per line: far too slow for 50,000
    --    lines), by post_journal's rules: no inactive ledger, each line negated with its party, in
    --    import_reverse_journal's line order, and each line's balance_after its ledger's running total.
    IF EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND NOT is_active) THEN
        SELECT a.code INTO v_code
        FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
        WHERE l.society_id = p_society_id AND v_rev ? l.journal_entry_id::text AND NOT a.is_active
        LIMIT 1;
        IF v_code IS NOT NULL THEN
            RAISE EXCEPTION 'Ledger % is inactive', v_code;
        END IF;
    END IF;
    SELECT coalesce(jsonb_object_agg(l.account_id, l.amount), '{}'::jsonb) INTO v_prior
    FROM (SELECT account_id, sum(amount) AS amount FROM ledger_entries WHERE society_id = p_society_id GROUP BY account_id) l;

    INSERT INTO journal_entries (id, society_id, entry_number, entry_date, reference_event_type, reference_event_id, narration, is_posted)
    SELECT (e.value ->> 'id')::uuid, p_society_id, e.value ->> 'number', (e.value ->> 'date')::date, 'import.undone', e.key::uuid,
           v_narration, true
    FROM jsonb_each(v_rev) e;
    INSERT INTO ledger_entries (society_id, account_id, journal_entry_id, date, amount, balance_after, narration, party_key)
    SELECT p_society_id, x.account_id, x.journal_id, x.entry_date, x.amount,
           coalesce((v_prior ->> x.account_id::text)::numeric, 0)
               + sum(x.amount) OVER (PARTITION BY x.account_id ORDER BY x.number, x.seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW),
           v_narration, x.party_key
    FROM (
        SELECT l.account_id, (r.rev ->> 'id')::uuid AS journal_id, (r.rev ->> 'date')::date AS entry_date, r.rev ->> 'number' AS number,
               -l.amount AS amount, coalesce(l.party_key, r.rev ->> 'party') AS party_key,
               row_number() OVER (PARTITION BY l.journal_entry_id ORDER BY l.amount > 0, a.code, l.party_key, l.id) AS seq
        FROM ledger_entries l
        JOIN accounts a ON a.id = l.account_id
        CROSS JOIN LATERAL (SELECT v_rev -> l.journal_entry_id::text AS rev) r
        WHERE l.society_id = p_society_id AND r.rev IS NOT NULL
    ) x;

    -- 3. The app's own items: the opening dues bills cancelled (they posted nothing; what the import's own advances paid
    --    on them goes with the advances, as 043's cancel_flat_charge clears it), the held advances removed (used only
    --    by the import), the opening payables and register assets voided
    UPDATE bills SET status = 'cancelled', amount_paid = 0, balance_due = 0, updated_at = timezone('utc'::text, now())
    WHERE society_id = p_society_id AND cycle_id = v_cycle AND is_opening_balance AND status <> 'cancelled';
    GET DIAGNOSTICS v_bills = ROW_COUNT;
    DELETE FROM opening_advances WHERE society_id = p_society_id AND book_import_id = v_imp.id;
    GET DIAGNOSTICS v_advances = ROW_COUNT;
    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses SET status = 'voided', updated_at = timezone('utc'::text, now())
    WHERE society_id = p_society_id AND book_import_id = v_imp.id AND status <> 'voided';
    GET DIAGNOSTICS v_payables = ROW_COUNT;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);
    UPDATE fixed_assets SET status = 'voided', updated_at = timezone('utc'::text, now())
    WHERE society_id = p_society_id AND book_import_id = v_imp.id AND status <> 'voided';
    GET DIAGNOSTICS v_assets = ROW_COUNT;
    -- last year's balance sheet column, when the approval filled it (R15): the next import fills it again
    IF v_imp.prior_year_filled THEN
        DELETE FROM prior_year_balances WHERE society_id = p_society_id AND fy_end = v_imp.fy_start - 1;
        GET DIAGNOSTICS v_prior_rows = ROW_COUNT;
    END IF;

    -- 4. Undone; the preparer hears of it (no resident does)
    UPDATE book_imports
    SET status = 'undone', undone_by = auth.uid(), undone_at = timezone('utc'::text, now()), undo_reason = v_reason,
        updated_at = timezone('utc'::text, now())
    WHERE id = v_imp.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
    VALUES (p_society_id, auth.uid(), 'books_import.undone', 'books_import', v_imp.id::text,
            jsonb_build_object('journals', (SELECT count(*) FROM jsonb_object_keys(v_rev)), 'bills', v_bills,
                               'advances', v_advances, 'payables', v_payables, 'assets', v_assets, 'prior_year', v_prior_rows),
            v_reason);
    -- no society on it: the preparer is often the society's CA, who is not a member (as decide_books_import)
    PERFORM notify_users(NULL, ARRAY[v_imp.prepared_by, v_imp.submitted_by], 'books_import', 'Books import undone: ' || v_reason,
        (SELECT name FROM societies WHERE id = p_society_id), 'opening', v_imp.id);
    RETURN books_import(p_society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 049_audit_fixes.sql; + the committee roles only (is_society_approver)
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
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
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

-- from 051_tds_and_audit_trail.sql; + the committee roles only (is_society_approver)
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
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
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

-- from 013_accounting.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.mark_expense_paid(p_expense_id UUID, p_paid_date DATE DEFAULT current_date, p_reference TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_tds_left NUMERIC;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can record expense payments';
    END IF;
    v_tds_left := v_exp.tds_amount - v_exp.tds_deducted;
    PERFORM record_vendor_payment(p_expense_id,
                                  v_exp.subtotal + v_exp.gst_amount - v_exp.amount_settled - v_tds_left,
                                  v_tds_left, 'neft', p_reference, coalesce(p_paid_date, current_date));
    RETURN jsonb_build_object('status', 'paid', 'net_payable', v_exp.net_payable);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 022_bank_ledgers.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.record_tds_challan(
    p_society_id UUID,
    p_challan_number TEXT,
    p_amount NUMERIC,
    p_paid_on DATE,
    p_period_month DATE,
    p_section TEXT DEFAULT NULL,
    p_reference TEXT DEFAULT NULL,
    p_bank_ledger_id UUID DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_payable NUMERIC;
    v_amount NUMERIC := round(coalesce(p_amount, 0), 2);
    v_id UUID;
    v_bank UUID;
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can record TDS deposits';
    END IF;
    IF length(trim(coalesce(p_challan_number, ''))) = 0 THEN
        RAISE EXCEPTION 'Challan number is required';
    END IF;
    IF v_amount <= 0 THEN
        RAISE EXCEPTION 'Enter the amount deposited';
    END IF;
    IF p_paid_on IS NULL OR p_paid_on > current_date THEN
        RAISE EXCEPTION 'Deposit date must be today or earlier';
    END IF;

    SELECT -coalesce(sum(l.amount), 0) INTO v_payable
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.society_id = p_society_id AND a.code = '2200';
    IF v_amount > v_payable + 0.005 THEN
        RAISE EXCEPTION 'Only ₹% of TDS is waiting to be deposited', v_payable;
    END IF;
    -- 022: the bank the deposit left from
    IF p_bank_ledger_id IS NOT NULL THEN
        IF NOT is_bank_ledger(p_society_id, p_bank_ledger_id) THEN
            RAISE EXCEPTION 'Choose a bank ledger of this society';
        END IF;
        v_bank := p_bank_ledger_id;
    ELSE
        v_bank := default_bank_ledger(p_society_id, 'payment');
    END IF;

    INSERT INTO tds_challans (society_id, challan_number, paid_on, period_month, section_label, amount, reference, created_by, bank_ledger_id)
    VALUES (p_society_id, trim(p_challan_number), p_paid_on, date_trunc('month', coalesce(p_period_month, p_paid_on))::date,
            nullif(trim(coalesce(p_section, '')), ''), v_amount, nullif(trim(coalesce(p_reference, '')), ''), auth.uid(), v_bank)
    RETURNING id INTO v_id;

    PERFORM post_journal(p_society_id, p_paid_on, 'tds.deposited', v_id,
                         'TDS deposited, challan ' || trim(p_challan_number),
                         jsonb_build_array(
                             jsonb_build_object('code', '2200', 'amount', v_amount),
                             jsonb_build_object('code', (SELECT code FROM accounts WHERE id = v_bank), 'amount', -v_amount)
                         ));

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'tds.deposited', 'tds_challan', v_id::text,
            jsonb_build_object('challan', trim(p_challan_number), 'amount', v_amount));

    RETURN jsonb_build_object('id', v_id, 'remaining', round(v_payable - v_amount, 2));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 027_ca_workspace.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.set_accountant(p_society_id UUID, p_user_id UUID, p_on BOOLEAN)
RETURNS JSONB AS $$
DECLARE
    v_id UUID;
    v_on BOOLEAN := coalesce(p_on, false);
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can choose the accountant';
    END IF;
    SELECT id INTO v_id FROM society_memberships
    WHERE society_id = p_society_id AND user_id = p_user_id AND is_active = true
      AND role IN ('society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE;
    IF v_id IS NULL THEN
        RAISE EXCEPTION 'Only an active committee member can be the society''s accountant';
    END IF;

    IF v_on THEN
        UPDATE society_memberships SET is_accountant = true, updated_at = timezone('utc'::text, now()) WHERE id = v_id;
    ELSE
        UPDATE society_memberships SET is_accountant = false, updated_at = timezone('utc'::text, now())
        WHERE society_id = p_society_id AND user_id = p_user_id AND is_accountant;
    END IF;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), CASE WHEN v_on THEN 'member.accountant_on' ELSE 'member.accountant_off' END,
            'society_membership', v_id::text, jsonb_build_object('user_id', p_user_id));
    RETURN jsonb_build_object('user_id', p_user_id, 'is_accountant', v_on);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 015_saas_billing.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.choose_plan(p_society_id UUID, p_plan_code TEXT, p_term TEXT DEFAULT 'annual')
RETURNS JSONB AS $$
DECLARE
    v_sub subscriptions%ROWTYPE;
    v_cur subscription_plans%ROWTYPE;
    v_new subscription_plans%ROWTYPE;
    v_quote JSONB;
    v_cur_quote JSONB;
    v_in_trial BOOLEAN;
    v_paid_period BOOLEAN;
    v_start DATE;
    v_end DATE;
    v_months NUMERIC;
    v_invoice UUID;
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can change the Sahvaas plan';
    END IF;
    SELECT * INTO v_new FROM subscription_plans WHERE tier_code = p_plan_code AND is_active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unknown plan %', p_plan_code;
    END IF;
    PERFORM start_trial(p_society_id);
    SELECT * INTO v_sub FROM subscriptions WHERE society_id = p_society_id FOR UPDATE;
    SELECT * INTO v_cur FROM subscription_plans WHERE id = v_sub.plan_id;

    v_in_trial := v_sub.trial_ends_on >= current_date AND (v_sub.status = 'trial' OR v_sub.current_period_start > current_date);
    v_paid_period := NOT v_in_trial AND v_sub.status IN ('active', 'past_due') AND v_cur.monthly_rate_per_unit_inr > 0
                     AND v_sub.current_period_end >= current_date;

    -- A new choice replaces any unpaid new / upgrade invoice
    UPDATE platform_invoices SET status = 'void'
    WHERE society_id = p_society_id AND status = 'issued' AND kind IN ('new', 'upgrade');

    IF v_new.monthly_rate_per_unit_inr = 0 THEN
        IF v_paid_period THEN
            UPDATE subscriptions SET next_plan_id = v_new.id, updated_at = timezone('utc'::text, now()) WHERE society_id = p_society_id;
            RETURN jsonb_build_object('scheduled', true, 'plan_code', v_new.tier_code, 'effective_on', v_sub.current_period_end + 1);
        END IF;
        UPDATE subscriptions
        SET plan_id = v_new.id, status = 'active', current_period_start = greatest(current_date, coalesce(v_sub.trial_ends_on + 1, current_date)),
            current_period_end = NULL, next_plan_id = NULL, updated_at = timezone('utc'::text, now())
        WHERE society_id = p_society_id;
        -- Trial features still run until the trial date; the society is now on a chosen plan
        UPDATE societies SET subscription_status = 'active' WHERE id = p_society_id AND subscription_status = 'trial';
        RETURN jsonb_build_object('scheduled', false, 'plan_code', 'free');
    END IF;

    IF v_paid_period AND v_cur.id = v_new.id THEN
        RAISE EXCEPTION 'You are already on %; the renewal invoice comes before % ends', v_cur.name, v_sub.current_period_end;
    END IF;

    IF v_paid_period AND v_new.monthly_rate_per_unit_inr < v_cur.monthly_rate_per_unit_inr THEN
        UPDATE subscriptions SET next_plan_id = v_new.id, updated_at = timezone('utc'::text, now()) WHERE society_id = p_society_id;
        RETURN jsonb_build_object('scheduled', true, 'plan_code', v_new.tier_code, 'effective_on', v_sub.current_period_end + 1);
    END IF;

    IF v_paid_period THEN
        -- Upgrade now: pay only the difference for the whole months left in the period
        v_months := least(ceil((v_sub.current_period_end - current_date + 1) / 30.0),
                          CASE WHEN v_sub.billing_term = 'annual' THEN 12 ELSE 1 END);
        v_quote := subscription_quote(p_society_id, v_new.tier_code, v_sub.billing_term, v_months);
        v_cur_quote := subscription_quote(p_society_id, v_cur.tier_code, v_sub.billing_term, v_months);
        v_quote := v_quote || jsonb_build_object(
            'rate', (v_quote ->> 'rate')::numeric - (v_cur_quote ->> 'rate')::numeric,
            'gross', (v_quote ->> 'gross')::numeric - (v_cur_quote ->> 'gross')::numeric,
            'discount', (v_quote ->> 'discount')::numeric - (v_cur_quote ->> 'discount')::numeric,
            'taxable', (v_quote ->> 'taxable')::numeric - (v_cur_quote ->> 'taxable')::numeric,
            'gst', (v_quote ->> 'gst')::numeric - (v_cur_quote ->> 'gst')::numeric,
            'total', (v_quote ->> 'total')::numeric - (v_cur_quote ->> 'total')::numeric
        );
        v_invoice := create_platform_invoice(p_society_id, v_quote, 'upgrade', current_date, v_sub.current_period_end);
    ELSE
        v_quote := subscription_quote(p_society_id, v_new.tier_code, p_term);
        v_start := CASE WHEN v_in_trial THEN v_sub.trial_ends_on + 1 ELSE current_date END;
        v_end := (v_start + make_interval(months => CASE WHEN p_term = 'annual' THEN 12 ELSE 1 END
                                                   + coalesce((v_quote ->> 'free_months')::int, 0)) - interval '1 day')::date;
        v_invoice := create_platform_invoice(p_society_id, v_quote, 'new', v_start, v_end);
    END IF;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'billing.plan_chosen', 'platform_invoice', v_invoice::text,
            jsonb_build_object('plan', v_new.tier_code, 'term', p_term));
    RETURN (SELECT jsonb_build_object('scheduled', false, 'invoice_id', i.id, 'invoice_number', i.invoice_number, 'total', i.total,
                                      'kind', i.kind, 'period_start', i.period_start, 'period_end', i.period_end, 'due_on', i.due_on)
            FROM platform_invoices i WHERE i.id = v_invoice);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 032_mobile_login.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.transfer_flat_owner(
    p_unit_id UUID, p_new_owner_name TEXT, p_new_owner_email TEXT, p_new_owner_mobile TEXT, p_transfer_date DATE
)
RETURNS JSONB AS $$
DECLARE
    v_unit units%ROWTYPE;
    v_open unit_ownerships%ROWTYPE;
    v_name TEXT := trim(coalesce(p_new_owner_name, ''));
    v_email TEXT := nullif(lower(trim(coalesce(p_new_owner_email, ''))), '');
    v_invite UUID;
    v_period UUID;
    v_balance JSONB;
    v_waiting BOOLEAN := false;
    v_prev unit_ownerships%ROWTYPE;
    v_has_prev BOOLEAN := false;
BEGIN
    SELECT * INTO v_unit FROM units WHERE id = p_unit_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Flat not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_unit.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can record an owner change';
    END IF;
    IF length(v_name) < 2 THEN
        RAISE EXCEPTION 'Enter the new owner''s name';
    END IF;
    IF v_email IS NULL AND length(trim(coalesce(p_new_owner_mobile, ''))) = 0 THEN
        RAISE EXCEPTION 'Enter the new owner''s mobile or email — they join with it';
    END IF;
    IF v_email IS NOT NULL AND position('@' IN v_email) < 2 THEN
        RAISE EXCEPTION 'Enter a valid email for the new owner';
    END IF;
    IF length(trim(coalesce(p_new_owner_mobile, ''))) > 0 AND normalize_mobile(p_new_owner_mobile) IS NULL THEN
        RAISE EXCEPTION 'Mobile % is not a valid number', p_new_owner_mobile;
    END IF;
    IF p_transfer_date IS NULL OR p_transfer_date > current_date THEN
        RAISE EXCEPTION 'The transfer date cannot be in the future';
    END IF;
    SELECT * INTO v_open FROM unit_ownerships WHERE unit_id = p_unit_id AND to_date IS NULL FOR UPDATE;
    IF FOUND AND v_open.owner_user_id IS NULL THEN
        -- A change already waits: this one corrects it, checked against the previous owner's start
        v_waiting := true;
        SELECT * INTO v_prev FROM unit_ownerships
        WHERE unit_id = p_unit_id AND to_date IS NOT NULL ORDER BY from_date DESC LIMIT 1 FOR UPDATE;
        v_has_prev := FOUND;
        IF v_has_prev AND p_transfer_date <= v_prev.from_date THEN
            RAISE EXCEPTION 'The transfer date must be after % (when the current owner''s period began)', to_char(v_prev.from_date, 'DD Mon YYYY');
        END IF;
    ELSIF FOUND AND p_transfer_date <= v_open.from_date THEN
        RAISE EXCEPTION 'The transfer date must be after % (when the current owner''s period began)', to_char(v_open.from_date, 'DD Mon YYYY');
    END IF;

    v_balance := flat_balance(p_unit_id);
    -- The joining link now matches the new owner's mobile, not the seller's (031)
    PERFORM put_owner_contact(v_unit.society_id, p_unit_id, true, v_name, true, normalize_mobile(p_new_owner_mobile));

    IF v_waiting THEN
        IF v_has_prev THEN
            UPDATE unit_ownerships SET to_date = p_transfer_date - 1 WHERE id = v_prev.id;
        END IF;
        UPDATE member_invites SET status = 'revoked'
        WHERE society_id = v_unit.society_id AND unit_id = p_unit_id AND role = 'resident_owner' AND status = 'pending';
        INSERT INTO member_invites (society_id, email, mobile, full_name, role, unit_id, invited_by)
        VALUES (v_unit.society_id, v_email, normalize_mobile(p_new_owner_mobile), v_name, 'resident_owner', p_unit_id, auth.uid())
        RETURNING id INTO v_invite;
        UPDATE unit_ownerships
        SET owner_name = v_name, owner_email = v_email, owner_mobile = nullif(trim(coalesce(p_new_owner_mobile, '')), ''),
            from_date = p_transfer_date, invite_id = v_invite
        WHERE id = v_open.id
        RETURNING id INTO v_period;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (v_unit.society_id, auth.uid(), 'unit.owner_change_corrected', 'unit', p_unit_id::text,
                jsonb_build_object('new_owner', v_name, 'email', v_email, 'transfer_date', p_transfer_date));
        RETURN jsonb_build_object('ownership_id', v_period, 'invite_id', v_invite,
                                  'dues', v_balance -> 'dues', 'advance', v_balance -> 'advance');
    END IF;

    -- The current owner's period ends the day before; they lose the flat
    UPDATE unit_ownerships SET to_date = p_transfer_date - 1 WHERE unit_id = p_unit_id AND to_date IS NULL;
    UPDATE society_memberships SET is_active = false, updated_at = timezone('utc'::text, now())
    WHERE society_id = v_unit.society_id AND unit_id = p_unit_id AND role = 'resident_owner' AND is_active;

    -- The new owner is invited; their period waits for them to join
    UPDATE member_invites SET status = 'revoked'
    WHERE society_id = v_unit.society_id AND unit_id = p_unit_id AND role = 'resident_owner' AND status = 'pending';
    INSERT INTO member_invites (society_id, email, mobile, full_name, role, unit_id, invited_by)
    VALUES (v_unit.society_id, v_email, normalize_mobile(p_new_owner_mobile), v_name, 'resident_owner', p_unit_id, auth.uid())
    RETURNING id INTO v_invite;
    INSERT INTO unit_ownerships (society_id, unit_id, owner_name, owner_email, owner_mobile, from_date, invite_id, created_by)
    VALUES (v_unit.society_id, p_unit_id, v_name, v_email, nullif(trim(coalesce(p_new_owner_mobile, '')), ''), p_transfer_date,
            v_invite, auth.uid())
    RETURNING id INTO v_period;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_unit.society_id, auth.uid(), 'unit.owner_changed', 'unit', p_unit_id::text,
            jsonb_build_object('new_owner', v_name, 'email', v_email, 'transfer_date', p_transfer_date,
                               'dues', v_balance -> 'dues', 'advance', v_balance -> 'advance'));
    RETURN jsonb_build_object('ownership_id', v_period, 'invite_id', v_invite,
                              'dues', v_balance -> 'dues', 'advance', v_balance -> 'advance');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 043_transfer.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.set_transfer_settings(p_society_id UUID, p_settings JSONB)
RETURNS VOID AS $$
DECLARE
    v_cur society_settings%ROWTYPE;
    v_fee NUMERIC;
    v_premium NUMERIC;
    v_required BOOLEAN;
BEGIN
    IF NOT is_society_approver(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee can change this';
    END IF;
    INSERT INTO society_settings (society_id) VALUES (p_society_id) ON CONFLICT (society_id) DO NOTHING;
    SELECT * INTO v_cur FROM society_settings WHERE society_id = p_society_id;
    BEGIN
        v_fee := coalesce((p_settings ->> 'transfer_fee')::numeric, v_cur.transfer_fee);
        v_premium := coalesce((p_settings ->> 'transfer_premium')::numeric, v_cur.transfer_premium);
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'Amounts must be between ₹0 and ₹1,00,000';
    END;
    IF v_fee < 0 OR v_fee > 100000 OR v_premium < 0 THEN
        RAISE EXCEPTION 'Amounts must be between ₹0 and ₹1,00,000';
    END IF;
    IF v_premium > 25000 THEN
        RAISE EXCEPTION 'The transfer premium can be at most ₹25,000';
    END IF;
    v_required := coalesce((p_settings ->> 'shifting_required')::boolean, v_cur.shifting_required);
    UPDATE society_settings SET transfer_fee = round(v_fee, 2), transfer_premium = round(v_premium, 2),
        shifting_required = v_required
    WHERE society_id = p_society_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 042_shifting.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.set_shifting_settings(p_society_id UUID, p_settings JSONB)
RETURNS VOID AS $$
DECLARE
    v_cur society_settings%ROWTYPE;
    v_in_c NUMERIC; v_in_d NUMERIC; v_out_c NUMERIC; v_out_d NUMERIC;
    v_from TIME; v_to TIME;
BEGIN
    IF NOT is_society_approver(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee can change this';
    END IF;
    INSERT INTO society_settings (society_id) VALUES (p_society_id) ON CONFLICT (society_id) DO NOTHING;
    SELECT * INTO v_cur FROM society_settings WHERE society_id = p_society_id;
    BEGIN
        v_in_c := coalesce((p_settings ->> 'move_in_charge')::numeric, v_cur.move_in_charge);
        v_in_d := coalesce((p_settings ->> 'move_in_deposit')::numeric, v_cur.move_in_deposit);
        v_out_c := coalesce((p_settings ->> 'move_out_charge')::numeric, v_cur.move_out_charge);
        v_out_d := coalesce((p_settings ->> 'move_out_deposit')::numeric, v_cur.move_out_deposit);
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'Amounts must be between ₹0 and ₹1,00,000';
    END;
    IF least(v_in_c, v_in_d, v_out_c, v_out_d) < 0 OR greatest(v_in_c, v_in_d, v_out_c, v_out_d) > 100000 THEN
        RAISE EXCEPTION 'Amounts must be between ₹0 and ₹1,00,000';
    END IF;
    BEGIN
        v_from := coalesce((p_settings ->> 'shifting_from')::time, v_cur.shifting_from);
        v_to := coalesce((p_settings ->> 'shifting_to')::time, v_cur.shifting_to);
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'Choose the shifting hours';
    END;
    IF v_to <= v_from THEN
        RAISE EXCEPTION 'Choose the shifting hours';
    END IF;
    UPDATE society_settings SET move_in_charge = round(v_in_c, 2), move_in_deposit = round(v_in_d, 2),
        move_out_charge = round(v_out_c, 2), move_out_deposit = round(v_out_d, 2), shifting_from = v_from, shifting_to = v_to
    WHERE society_id = p_society_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 042_shifting.sql; + paying a deposit back is for the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.refund_shifting_deposit(
    p_shifting_id UUID, p_kept NUMERIC, p_reason TEXT,
    p_paid_on DATE DEFAULT NULL, p_ledger_id UUID DEFAULT NULL, p_reference TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
    v_s shiftings%ROWTYPE;
    v_b bills%ROWTYPE;
    v_kept NUMERIC := round(coalesce(p_kept, 0), 2);
    v_reason TEXT := nullif(trim(regexp_replace(coalesce(p_reason, ''), '\s+', ' ', 'g')), '');
    v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
    v_on DATE := coalesce(p_paid_on, (now() AT TIME ZONE 'Asia/Kolkata')::date);
    v_ref TEXT := nullif(trim(regexp_replace(coalesce(p_reference, ''), '\s+', ' ', 'g')), '');
    v_bank TEXT;
    v_party TEXT;
    v_journal UUID;
    v_req flat_requests%ROWTYPE;
BEGIN
    SELECT * INTO v_s FROM shiftings WHERE id = p_shifting_id FOR UPDATE;
    IF NOT FOUND OR NOT is_society_approver(v_s.society_id) THEN
        RAISE EXCEPTION 'Only the committee can refund deposits';
    END IF;
    IF v_s.deposit_status IN ('none', 'cancelled') THEN
        RAISE EXCEPTION 'There is no deposit to refund';
    END IF;
    IF v_s.deposit_status = 'refunded' THEN
        RAISE EXCEPTION 'This deposit has already been refunded';
    END IF;
    SELECT * INTO v_b FROM bills WHERE id = v_s.bill_id;
    IF v_b.id IS NULL OR v_b.status <> 'paid' OR v_b.balance_due > 0 THEN
        RAISE EXCEPTION 'The deposit has not been paid yet';
    END IF;
    IF v_kept < 0 OR v_kept > v_s.deposit_amount THEN
        RAISE EXCEPTION 'The amount kept can be at most the deposit';
    END IF;
    IF v_kept > 0 AND length(coalesce(v_reason, '')) NOT BETWEEN 3 AND 200 THEN
        RAISE EXCEPTION 'Write why part of the deposit is kept';
    END IF;

    IF v_on > v_today THEN
        RAISE EXCEPTION 'The refund date cannot be in the future';
    END IF;
    IF length(coalesce(v_ref, '')) > 60 THEN
        RAISE EXCEPTION 'The reference can be up to 60 characters';
    END IF;
    -- paid from the bank account or cash the committee chose (the default payment bank otherwise)
    IF p_ledger_id IS NULL THEN
        SELECT code INTO v_bank FROM accounts WHERE id = default_bank_ledger(v_s.society_id, 'payment');
    ELSIF is_bank_ledger(v_s.society_id, p_ledger_id)
          OR EXISTS (SELECT 1 FROM accounts WHERE id = p_ledger_id AND society_id = v_s.society_id AND code = '1100' AND is_active) THEN
        SELECT code INTO v_bank FROM accounts WHERE id = p_ledger_id;
    ELSE
        RAISE EXCEPTION 'Choose a bank account or cash';
    END IF;

    PERFORM ensure_flat_change_ledgers(v_s.society_id);
    -- through the flat's account, so My account and the CA's party ledger show the deposit going back
    -- and the refund paid (and anything kept, with its reason); the flat's balance is unchanged
    v_party := v_s.unit_id::text;
    v_journal := post_journal(v_s.society_id, v_on, 'deposit.refunded', v_s.id,
        'Shifting deposit of flat ' || flat_label(v_s.unit_id) || CASE WHEN v_kept > 0 THEN ' refunded, ' || inr_text(v_kept) || ' kept: ' || v_reason ELSE ' refunded' END
            || CASE WHEN v_ref IS NOT NULL THEN ' (' || v_ref || ')' ELSE '' END,
        jsonb_build_array(
            jsonb_build_object('code', '2400', 'amount', v_s.deposit_amount),
            jsonb_build_object('code', '1200', 'amount', -v_s.deposit_amount, 'party', v_party, 'narration', 'Shifting deposit returned'),
            jsonb_build_object('code', '1200', 'amount', v_s.deposit_amount - v_kept, 'party', v_party,
                               'narration', 'Deposit refund paid' || CASE WHEN v_ref IS NOT NULL THEN ' (' || v_ref || ')' ELSE '' END),
            jsonb_build_object('code', v_bank, 'amount', -(v_s.deposit_amount - v_kept)),
            jsonb_build_object('code', '1200', 'amount', v_kept, 'party', v_party, 'narration', 'Deposit kept: ' || coalesce(v_reason, '')),
            jsonb_build_object('code', '4500', 'amount', -v_kept)));
    UPDATE shiftings SET deposit_status = 'refunded', kept_amount = v_kept, kept_reason = v_reason,
        refunded_on = v_on, refund_journal_id = v_journal
    WHERE id = p_shifting_id;

    SELECT * INTO v_req FROM flat_requests WHERE id = v_s.request_id;
    IF v_req.id IS NOT NULL THEN
        INSERT INTO request_events (request_id, actor, action, note)
        VALUES (v_req.id, auth.uid(), 'deposit_refunded', inr_text(v_s.deposit_amount - v_kept) || CASE WHEN v_kept > 0 THEN ' (' || inr_text(v_kept) || ' kept: ' || v_reason || ')' ELSE '' END);
        PERFORM notify_users(v_s.society_id, (
            SELECT array_agg(DISTINCT x) FROM (
                SELECT v_req.applicant_id AS x
                UNION SELECT m.user_id FROM society_memberships m
                WHERE m.unit_id = v_s.unit_id AND m.is_active
                  AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            ) y WHERE x IS NOT NULL AND x <> auth.uid()
        ), 'request', 'Shifting deposit refunded: ' || inr_text(v_s.deposit_amount - v_kept), v_reason, 'requests', v_req.id);
    END IF;
    RETURN v_journal;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 030_notifications.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.set_reminder_schedule(p_society_id UUID, p_first INT, p_every INT)
RETURNS JSONB AS $$
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can set reminders';
    END IF;
    IF p_first IS NULL OR p_every IS NULL OR p_first NOT BETWEEN 1 AND 60 OR p_every NOT BETWEEN 1 AND 60 THEN
        RAISE EXCEPTION 'Reminders run between 1 and 60 days';
    END IF;
    UPDATE society_settings SET reminder_first_days = p_first, reminder_every_days = p_every WHERE society_id = p_society_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'settings.reminders', 'society', p_society_id::text,
            jsonb_build_object('first', p_first, 'every', p_every));
    RETURN jsonb_build_object('first', p_first, 'every', p_every);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 031_joining_link.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.new_join_code(p_society_id UUID)
RETURNS TEXT AS $$
DECLARE
    v_code TEXT := left(replace(gen_random_uuid()::text, '-', ''), 12);
BEGIN
    IF NOT (is_platform_admin() OR is_society_approver(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can change the joining link';
    END IF;
    UPDATE societies SET join_code = v_code WHERE id = p_society_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'society.join_link_changed', 'society', p_society_id::text, '{}'::jsonb);
    RETURN v_code;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 015_saas_billing.sql; + the committee roles only (is_society_approver)
CREATE OR REPLACE FUNCTION public.attach_gateway_order(p_invoice_id UUID, p_order_id TEXT)
RETURNS VOID AS $$
DECLARE
    v_inv platform_invoices%ROWTYPE;
BEGIN
    SELECT * INTO v_inv FROM platform_invoices WHERE id = p_invoice_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_inv.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can pay the Sahvaas invoice';
    END IF;
    IF v_inv.status <> 'issued' THEN
        RAISE EXCEPTION 'This invoice is %', v_inv.status;
    END IF;
    UPDATE platform_invoices SET gateway_order_id = p_order_id WHERE id = p_invoice_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 049_audit_fixes.sql; + the Manager or a member with the tick removes residents; removing a Manager is for the
-- committee roles (is_society_approver), and committee members still leave through change_committee_role
CREATE OR REPLACE FUNCTION public.remove_member(p_membership_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_m society_memberships%ROWTYPE;
BEGIN
    SELECT * INTO v_m FROM society_memberships WHERE id = p_membership_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_admin(v_m.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can remove members';
    END IF;
    IF v_m.role NOT IN ('resident_owner', 'resident_tenant') AND NOT (is_platform_admin() OR is_society_approver(v_m.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can remove a committee member or the Manager';
    END IF;
    IF v_m.role NOT IN ('resident_owner', 'resident_tenant', 'manager') THEN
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

-- from 015_saas_billing.sql; + the trial includes the Manager
CREATE OR REPLACE FUNCTION public.society_plan(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_sub subscriptions%ROWTYPE;
    v_plan subscription_plans%ROWTYPE;
    v_next TEXT;
    v_trial BOOLEAN;
    v_inv platform_invoices%ROWTYPE;
    v_all TEXT[] := ARRAY['ca_portal', 'asset_register', 'gst_recon', 'tds_register', 'bank_match', 'tally_export', 'manager'];
BEGIN
    IF NOT (is_platform_admin() OR is_committee_viewer(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can see the Sahvaas plan';
    END IF;
    SELECT * INTO v_sub FROM subscriptions WHERE society_id = p_society_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT * INTO v_plan FROM subscription_plans WHERE id = v_sub.plan_id;
    SELECT tier_code INTO v_next FROM subscription_plans WHERE id = v_sub.next_plan_id;
    v_trial := society_in_trial(p_society_id);
    SELECT * INTO v_inv FROM platform_invoices WHERE society_id = p_society_id AND status = 'issued' ORDER BY issued_on DESC LIMIT 1;

    RETURN jsonb_build_object(
        'plan_code', CASE WHEN v_trial AND v_sub.status = 'trial' THEN 'trial' ELSE v_plan.tier_code END,
        'paid_plan_code', v_plan.tier_code,
        'plan_name', CASE WHEN v_trial AND v_sub.status = 'trial' THEN 'Free trial' ELSE v_plan.name END,
        'status', v_sub.status, 'in_trial', v_trial, 'trial_ends_on', v_sub.trial_ends_on,
        'term', v_sub.billing_term, 'period_start', v_sub.current_period_start, 'period_end', v_sub.current_period_end,
        'next_plan_code', v_next,
        'features', CASE WHEN v_trial THEN v_all ELSE v_plan.feature_keys END,
        'show_ads', NOT v_trial AND v_plan.show_ads,
        'open_invoice', CASE WHEN v_inv.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', v_inv.id, 'invoice_number', v_inv.invoice_number, 'total', v_inv.total, 'kind', v_inv.kind,
            'issued_on', v_inv.issued_on, 'due_on', v_inv.due_on, 'period_start', v_inv.period_start, 'period_end', v_inv.period_end,
            'overdue', v_inv.due_on < current_date,
            'moves_to_free_on', CASE WHEN v_inv.kind = 'renewal' THEN v_inv.issued_on + coalesce(billing_setting('downgrade_days')::int, 30) + 1 END
        ) END
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
-- A missing UTR / reference on a vendor payment is filled in by whoever does the work (e.g. from the bank statement);
-- one already given is never changed here
CREATE OR REPLACE FUNCTION public.set_vendor_payment_reference(p_payment_id UUID, p_reference TEXT)
RETURNS VOID AS $$
DECLARE
    v_vp vendor_payments%ROWTYPE;
    v_ref TEXT := nullif(trim(coalesce(p_reference, '')), '');
BEGIN
    SELECT * INTO v_vp FROM vendor_payments WHERE id = p_payment_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_admin(v_vp.society_id)) THEN
        RAISE EXCEPTION 'Payment not found';
    END IF;
    IF v_ref IS NULL THEN
        RAISE EXCEPTION 'Enter the UTR or reference';
    END IF;
    IF length(v_ref) > 128 THEN
        RAISE EXCEPTION 'The reference can be at most 128 characters';
    END IF;
    IF v_vp.status <> 'recorded' THEN
        RAISE EXCEPTION 'This payment was voided';
    END IF;
    IF nullif(trim(coalesce(v_vp.reference, '')), '') IS NOT NULL THEN
        RAISE EXCEPTION 'This payment already has a reference';
    END IF;

    UPDATE vendor_payments SET reference = v_ref WHERE id = p_payment_id;
    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses SET payment_reference = v_ref, updated_at = timezone('utc'::text, now())
    WHERE id = v_vp.expense_id AND nullif(trim(coalesce(payment_reference, '')), '') IS NULL;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_vp.society_id, auth.uid(), 'vendor_payment.reference_added', 'vendor_payment', p_payment_id::text,
            jsonb_build_object('payment_number', v_vp.payment_number, 'reference', v_ref));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.set_vendor_payment_reference(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_vendor_payment_reference(UUID, TEXT) TO authenticated;

-- from 002_rls_policies.sql; + the society's name, address and details are the committee roles'
DROP POLICY IF EXISTS societies_admin_modify ON societies;
CREATE POLICY societies_admin_modify ON societies
    FOR UPDATE USING (is_platform_admin() OR is_society_approver(id));

-- from 004_rls_hardening.sql; + UPI details, approvals and the other settings are the committee roles'
DROP POLICY IF EXISTS society_settings_admin_write ON society_settings;
CREATE POLICY society_settings_admin_write ON society_settings
    FOR ALL USING (is_platform_admin() OR is_society_approver(society_id))
    WITH CHECK (is_platform_admin() OR is_society_approver(society_id));

-- from 027_ca_workspace.sql; + the society's own bank accounts are the committee roles' (and the CA's, as
-- before); a Manager or a member with the tick still reads them (bank_accounts_select)
DROP POLICY IF EXISTS bank_accounts_admin_write ON bank_accounts;
CREATE POLICY bank_accounts_admin_write ON bank_accounts
    FOR ALL USING (is_platform_admin() OR is_society_approver(society_id) OR has_professional_permission(society_id, 'manage_accounts'))
    WITH CHECK (is_platform_admin() OR is_society_approver(society_id) OR has_professional_permission(society_id, 'manage_accounts'));
-- 002's bank_accounts_policy (dropped in 004) and memberships_admin_write (dropped in 049: memberships change only
-- through functions) stay gone
DROP POLICY IF EXISTS bank_accounts_policy ON bank_accounts;
DROP POLICY IF EXISTS memberships_admin_write ON society_memberships;

-- from 002_rls_policies.sql; + CA and auditor access is granted by the committee roles
DROP POLICY IF EXISTS society_pro_access_write ON society_professional_access;
CREATE POLICY society_pro_access_write ON society_professional_access
    FOR ALL USING (is_platform_admin() OR is_society_approver(society_id));

-- from 004_rls_hardening.sql; + CA and auditor invites are the committee roles'
DROP POLICY IF EXISTS professional_invites_admin_write ON professional_invites;
CREATE POLICY professional_invites_admin_write ON professional_invites
    FOR ALL USING (is_platform_admin() OR is_society_approver(society_id))
    WITH CHECK (is_platform_admin() OR is_society_approver(society_id));

-- from 049_audit_fixes.sql / 005_onboarding.sql; + an invite into a committee role or as Manager is the committee
-- roles' to change, revoke or delete; a Manager or a member with the tick keeps the resident invites
DROP POLICY IF EXISTS member_invites_admin_update ON member_invites;
CREATE POLICY member_invites_admin_update ON member_invites
    FOR UPDATE USING (
        is_platform_admin() OR is_society_approver(society_id)
        OR (is_society_admin(society_id) AND role IN ('resident_owner', 'resident_tenant'))
    )
    WITH CHECK (
        (is_platform_admin() OR is_society_approver(society_id)
         OR (is_society_admin(society_id) AND role IN ('resident_owner', 'resident_tenant')))
        AND (status = 'revoked' OR can_invite_role(society_id, role))
    );
DROP POLICY IF EXISTS member_invites_admin_delete ON member_invites;
CREATE POLICY member_invites_admin_delete ON member_invites
    FOR DELETE USING (
        is_platform_admin() OR is_society_approver(society_id)
        OR (is_society_admin(society_id) AND role IN ('resident_owner', 'resident_tenant'))
    );

-- ============================================================================
-- 3. VENDOR BANK DETAILS WAIT FOR COMMITTEE APPROVAL
-- ============================================================================
-- A vendor's bank name, account number and IFSC are where the society's money goes. Whoever adds or changes them
-- (a Manager, a committee member, the platform) leaves a pending change; the vendor keeps its old details (none, for
-- a new vendor) until a committee member other than the one who asked approves it. Removing the details waits too.
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_changed_at TIMESTAMPTZ;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS bank_changed_by UUID REFERENCES profiles(id);
-- a bank change names its vendor and the vendor's society together (fk_vendor_bank_changes_vendor)
CREATE UNIQUE INDEX IF NOT EXISTS uq_vendors_id_society ON vendors (id, society_id);

CREATE TABLE IF NOT EXISTS vendor_bank_changes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL,
    bank_name VARCHAR(128),
    account_number VARCHAR(64),
    ifsc VARCHAR(16),
    requested_by UUID REFERENCES profiles(id),  -- NULL when the platform wrote it (no signed-in user)
    requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_by UUID REFERENCES profiles(id),     -- NULL when a newer change replaced it
    decided_at TIMESTAMPTZ,
    reason TEXT
);
-- The change belongs to the vendor's own society: a change filed under one society can never point at another
-- society's vendor. Deferred, so a vendor's society can be corrected in the same transaction as its changes.
ALTER TABLE vendor_bank_changes DROP CONSTRAINT IF EXISTS vendor_bank_changes_vendor_id_fkey;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vendor_bank_changes_vendor') THEN
        ALTER TABLE vendor_bank_changes ADD CONSTRAINT fk_vendor_bank_changes_vendor
            FOREIGN KEY (vendor_id, society_id) REFERENCES vendors (id, society_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
    END IF;
END;
$$;
-- One waiting change per vendor
CREATE UNIQUE INDEX IF NOT EXISTS uq_vendor_bank_change_pending ON vendor_bank_changes (vendor_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_vendor_bank_changes_society ON vendor_bank_changes (society_id, status);
ALTER TABLE vendor_bank_changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS vendor_bank_changes_select ON vendor_bank_changes;
CREATE POLICY vendor_bank_changes_select ON vendor_bank_changes
    FOR SELECT USING (is_platform_admin() OR is_committee_viewer(society_id));
-- written only by the vendor bank triggers and decide_vendor_bank_change
REVOKE INSERT, UPDATE, DELETE ON vendor_bank_changes FROM PUBLIC, anon, authenticated;

-- Bank details as compared and stored: blanks, spaces and the IFSC's case are not a change
CREATE OR REPLACE FUNCTION public.vendor_bank_values(p_bank_name TEXT, p_account_number TEXT, p_ifsc TEXT)
RETURNS TEXT[] AS $$
    SELECT ARRAY[
        nullif(trim(regexp_replace(coalesce(p_bank_name, ''), '\s+', ' ', 'g')), ''),
        nullif(regexp_replace(coalesce(p_account_number, ''), '\s+', '', 'g'), ''),
        nullif(upper(regexp_replace(coalesce(p_ifsc, ''), '\s+', '', 'g')), '')]
$$ LANGUAGE sql IMMUTABLE SET search_path = public;

-- Files a pending change (replacing the one waiting, unless it asks the same) and tells the committee
CREATE OR REPLACE FUNCTION public.file_vendor_bank_change(p_society_id UUID, p_vendor_id UUID, p_vendor_name TEXT, p_values TEXT[])
RETURNS VOID AS $$
DECLARE
    v_pending vendor_bank_changes%ROWTYPE;
    v_id UUID;
BEGIN
    SELECT * INTO v_pending FROM vendor_bank_changes
    WHERE vendor_id = p_vendor_id AND status = 'pending' FOR UPDATE;
    IF FOUND THEN
        IF ARRAY[v_pending.bank_name, v_pending.account_number, v_pending.ifsc]::text[] IS NOT DISTINCT FROM p_values THEN
            RETURN; -- the same change already waits
        END IF;
        -- a newer request replaces the waiting one
        UPDATE vendor_bank_changes SET status = 'rejected', decided_at = now(), reason = 'Replaced by a newer change'
        WHERE id = v_pending.id;
    END IF;

    INSERT INTO vendor_bank_changes (society_id, vendor_id, bank_name, account_number, ifsc, requested_by)
    VALUES (p_society_id, p_vendor_id, p_values[1], p_values[2], p_values[3], auth.uid())
    RETURNING id INTO v_id;

    IF auth.uid() IS NOT NULL THEN
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (p_society_id, auth.uid(), 'vendor.bank_change_requested', 'vendor', p_vendor_id::text,
                jsonb_build_object('change_id', v_id, 'bank_name', p_values[1], 'account_number', p_values[2], 'ifsc', p_values[3]));
    END IF;
    PERFORM notify_users(p_society_id, array_remove(committee_admin_ids(p_society_id), auth.uid()), 'vendor_bank',
        'Bank details to approve: ' || p_vendor_name,
        coalesce(nullif(concat_ws(', ', p_values[1], 'A/c ending ' || right(p_values[2], 4), 'IFSC ' || p_values[3]), ''),
                 'Remove the bank details'),
        'expenses', v_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.file_vendor_bank_change(UUID, UUID, TEXT, TEXT[]) FROM PUBLIC, anon, authenticated;

-- Holds new or changed bank details back. Only decide_vendor_bank_change (with sahvaas.vendor_bank_apply on) writes
-- the bank fields and bank_changed_at / bank_changed_by; a form that saves the bank fields as they are asks for nothing.
-- On INSERT this only takes the details off the row and keeps them for trg_vendor_bank_request, which files the change
-- once the row is really inserted (an INSERT ... ON CONFLICT DO NOTHING that names another society's vendor files nothing).
-- Fires before or after trg_vendors_normalise in any order: that one touches only the GSTIN and PAN.
CREATE OR REPLACE FUNCTION public.vendor_bank_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_new TEXT[] := vendor_bank_values(NEW.bank_name, NEW.account_number, NEW.ifsc);
BEGIN
    IF coalesce(current_setting('sahvaas.vendor_bank_apply', true), '') = 'on' THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        NEW.bank_name := NULL;
        NEW.account_number := NULL;
        NEW.ifsc := NULL;
        NEW.bank_changed_at := NULL;
        NEW.bank_changed_by := NULL;
        -- for this row only, read (and cleared) by vendor_bank_request
        PERFORM set_config('sahvaas.vendor_bank_' || replace(NEW.id::text, '-', ''),
                           CASE WHEN array_remove(v_new, NULL) = '{}' THEN '' ELSE to_jsonb(v_new)::text END, true);
        RETURN NEW;
    END IF;

    NEW.bank_changed_at := OLD.bank_changed_at;
    NEW.bank_changed_by := OLD.bank_changed_by;
    NEW.bank_name := OLD.bank_name;
    NEW.account_number := OLD.account_number;
    NEW.ifsc := OLD.ifsc;
    IF v_new IS DISTINCT FROM vendor_bank_values(OLD.bank_name, OLD.account_number, OLD.ifsc) THEN
        PERFORM file_vendor_bank_change(NEW.society_id, NEW.id, NEW.name, v_new);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.vendor_bank_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_vendor_bank_guard ON vendors;
CREATE TRIGGER trg_vendor_bank_guard BEFORE INSERT OR UPDATE ON vendors
    FOR EACH ROW EXECUTE FUNCTION public.vendor_bank_guard();

-- A new vendor's bank details, kept by vendor_bank_guard, become its first pending change
CREATE OR REPLACE FUNCTION public.vendor_bank_request()
RETURNS TRIGGER AS $$
DECLARE
    v_key TEXT := 'sahvaas.vendor_bank_' || replace(NEW.id::text, '-', '');
    v_kept TEXT := coalesce(current_setting(v_key, true), '');
BEGIN
    IF v_kept = '' THEN
        RETURN NULL;
    END IF;
    PERFORM set_config(v_key, '', true);
    PERFORM file_vendor_bank_change(NEW.society_id, NEW.id, NEW.name,
        ARRAY(SELECT x #>> '{}' FROM jsonb_array_elements(v_kept::jsonb) WITH ORDINALITY AS t(x, n) ORDER BY n));
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.vendor_bank_request() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_vendor_bank_request ON vendors;
CREATE TRIGGER trg_vendor_bank_request AFTER INSERT ON vendors
    FOR EACH ROW EXECUTE FUNCTION public.vendor_bank_request();

-- The committee approves or rejects a pending change; whoever asked for it cannot decide it (unless they are the
-- society's only committee member, as with bills: an approval cannot get stuck). Approving writes the details and
-- records who asked for them and when (the To-pay warning reads bank_changed_at / bank_changed_by).
CREATE OR REPLACE FUNCTION public.decide_vendor_bank_change(p_change_id UUID, p_approve BOOLEAN, p_reason TEXT DEFAULT NULL)
RETURNS TEXT AS $$
DECLARE
    v_c vendor_bank_changes%ROWTYPE;
    v_vendor vendors%ROWTYPE;
    v_reason TEXT := nullif(trim(regexp_replace(coalesce(p_reason, ''), '\s+', ' ', 'g')), '');
    v_status TEXT := CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END;
BEGIN
    SELECT * INTO v_c FROM vendor_bank_changes WHERE id = p_change_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Bank detail change not found';
    END IF;
    IF NOT is_society_approver(v_c.society_id) THEN
        RAISE EXCEPTION 'Only the society committee can approve bank details';
    END IF;
    -- the vendor (of the change's own society) is locked before the change, as an edit (trg_vendor_bank_guard) does
    SELECT * INTO v_vendor FROM vendors WHERE id = v_c.vendor_id AND society_id = v_c.society_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Vendor not found';
    END IF;
    SELECT * INTO v_c FROM vendor_bank_changes WHERE id = p_change_id FOR UPDATE;
    IF p_approve IS NULL THEN
        RAISE EXCEPTION 'Choose approve or reject';
    END IF;
    IF v_c.status <> 'pending' THEN
        RAISE EXCEPTION 'This change is already %', v_c.status;
    END IF;
    IF v_c.requested_by = auth.uid() AND NOT sole_committee_admin(v_c.society_id) THEN
        RAISE EXCEPTION 'You asked for this change; another committee member must approve it';
    END IF;
    IF NOT p_approve AND v_reason IS NULL THEN
        RAISE EXCEPTION 'A reason is required to reject a bank detail change';
    END IF;

    IF p_approve THEN
        PERFORM set_config('sahvaas.vendor_bank_apply', 'on', true);
        UPDATE vendors SET bank_name = v_c.bank_name, account_number = v_c.account_number, ifsc = v_c.ifsc,
            bank_changed_at = now(), bank_changed_by = v_c.requested_by
        WHERE id = v_c.vendor_id AND society_id = v_c.society_id;
        PERFORM set_config('sahvaas.vendor_bank_apply', 'off', true);
    END IF;
    UPDATE vendor_bank_changes SET status = v_status, decided_by = auth.uid(), decided_at = now(), reason = v_reason
    WHERE id = p_change_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value, reason)
    VALUES (v_c.society_id, auth.uid(), 'vendor.bank_change_' || v_status, 'vendor', v_c.vendor_id::text,
            CASE WHEN p_approve THEN jsonb_build_object('bank_name', v_vendor.bank_name, 'account_number', v_vendor.account_number,
                                                        'ifsc', v_vendor.ifsc) END,
            jsonb_build_object('change_id', v_c.id, 'requested_by', v_c.requested_by, 'bank_name', v_c.bank_name,
                               'account_number', v_c.account_number, 'ifsc', v_c.ifsc),
            v_reason);
    PERFORM notify_users(v_c.society_id, array_remove(ARRAY[v_c.requested_by], auth.uid()), 'vendor_bank',
        'Bank details ' || v_status || ': ' || v_vendor.name, v_reason, 'expenses', v_c.id);
    RETURN v_status;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.decide_vendor_bank_change(UUID, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_vendor_bank_change(UUID, BOOLEAN, TEXT) TO authenticated;

-- ============================================================================
-- 4. SEND A REJECTED BILL AGAIN, TELL THE MAKER, THE COMMITTEE INBOX
-- ============================================================================
-- A rejected vendor bill is edited and sent again (resubmit_expense), not entered twice: its earlier decisions stay on
-- the bill as history (superseded_at) and only the current round counts. The maker hears the outcome. The committee's
-- simple Home reads one list of what waits on them: committee_inbox().
ALTER TABLE expense_approvals ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;
-- one decision per approver per round
ALTER TABLE expense_approvals DROP CONSTRAINT IF EXISTS uq_expense_approver;
CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_approver_current ON expense_approvals (expense_id, approver_id)
    WHERE superseded_at IS NULL;

-- The approvals a bill needs: the society's setting (1 or 2), never more than the committee members other than its
-- maker (minimum 1), and one in a society with a single committee member (decide_expense's rule, read by the inbox too)
CREATE OR REPLACE FUNCTION public.expense_approvals_required(p_society_id UUID, p_created_by UUID)
RETURNS INT AS $$
DECLARE
    v_required INT;
    v_approvers INT;
BEGIN
    SELECT CASE WHEN require_two_step_expense_approval THEN 2 ELSE 1 END INTO v_required
    FROM society_settings WHERE society_id = p_society_id;
    SELECT count(DISTINCT m.user_id) INTO v_approvers FROM society_memberships m
    WHERE m.society_id = p_society_id AND m.is_active
      AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
      AND m.user_id IS DISTINCT FROM p_created_by;
    v_required := greatest(1, least(coalesce(v_required, 1), v_approvers));
    IF sole_committee_admin(p_society_id) THEN
        v_required := 1; -- a single member cannot be two approvers, whoever made the bill
    END IF;
    RETURN v_required;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expense_approvals_required(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- from section 2 above; + only the current round counts (superseded decisions are history); + the maker hears the
-- final approval and a rejection (with the reason)
CREATE OR REPLACE FUNCTION public.decide_expense(p_expense_id UUID, p_approve BOOLEAN, p_notes TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_required INT;
    v_approvals INT;
    v_self BOOLEAN;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve expenses';
    END IF;
    IF v_exp.status <> 'pending_approval' THEN
        RAISE EXCEPTION 'Expense is %, not pending approval', v_exp.status;
    END IF;
    -- The maker cannot approve, unless they are the society's only committee member (033, spec 9.3)
    v_self := v_exp.created_by = auth.uid();
    IF v_self AND NOT sole_committee_admin(v_exp.society_id) THEN
        RAISE EXCEPTION 'You created this expense; another committee member must approve it';
    END IF;
    IF EXISTS (SELECT 1 FROM expense_approvals WHERE expense_id = p_expense_id AND approver_id = auth.uid()
               AND superseded_at IS NULL) THEN
        RAISE EXCEPTION 'You have already recorded your decision on this expense';
    END IF;
    IF NOT p_approve AND length(trim(coalesce(p_notes, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required to reject an expense';
    END IF;

    INSERT INTO expense_approvals (society_id, expense_id, approver_id, decision, notes)
    VALUES (v_exp.society_id, p_expense_id, auth.uid(), CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, nullif(trim(coalesce(p_notes, '')), ''));

    v_required := expense_approvals_required(v_exp.society_id, v_exp.created_by);
    SELECT count(*) INTO v_approvals FROM expense_approvals
    WHERE expense_id = p_expense_id AND decision = 'approved' AND superseded_at IS NULL;

    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    IF NOT p_approve THEN
        UPDATE expenses SET status = 'rejected', updated_at = timezone('utc'::text, now()) WHERE id = p_expense_id;
    ELSIF v_approvals >= v_required THEN
        UPDATE expenses SET status = 'approved', approved_by = auth.uid(), approved_at = timezone('utc'::text, now()),
                            updated_at = timezone('utc'::text, now())
        WHERE id = p_expense_id;
    END IF;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), CASE WHEN p_approve AND v_self THEN 'expense.self_approved' WHEN p_approve THEN 'expense.approved' ELSE 'expense.rejected' END,
            'expense', p_expense_id::text, jsonb_build_object('approvals', v_approvals, 'required', v_required, 'notes', p_notes));

    -- 052: the maker hears the outcome (not a self-approval)
    IF NOT p_approve THEN
        PERFORM notify_users(v_exp.society_id, array_remove(ARRAY[v_exp.created_by], auth.uid()), 'bill_result',
            'Rejected: ' || v_exp.title, trim(p_notes), 'expenses', p_expense_id);
    ELSIF v_approvals >= v_required THEN
        PERFORM notify_users(v_exp.society_id, array_remove(ARRAY[v_exp.created_by], auth.uid()), 'bill_result',
            'Approved: ' || v_exp.title, money_text(v_exp.subtotal + coalesce(v_exp.gst_amount, 0)), 'expenses', p_expense_id);
    END IF;

    RETURN jsonb_build_object(
        'status', CASE WHEN NOT p_approve THEN 'rejected' WHEN v_approvals >= v_required THEN 'approved' ELSE 'pending_approval' END,
        'approvals', v_approvals,
        'required', v_required
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Send a rejected bill again (after editing it): the decisions of the last round are kept as history, the bill waits
-- for a fresh round, and the committee is told again (trg_notify_expense, on the status change)
CREATE OR REPLACE FUNCTION public.resubmit_expense(p_expense_id UUID)
RETURNS VOID AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_dup TEXT;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_admin(v_exp.society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    IF v_exp.status <> 'rejected' THEN
        RAISE EXCEPTION 'Only a rejected bill can be sent again (this one is %)', replace(v_exp.status, '_', ' ');
    END IF;
    -- a rejected bill is left out of the duplicate-invoice check (expenses_accounting_checks); back in the queue it is not
    IF v_exp.vendor_id IS NOT NULL AND length(trim(coalesce(v_exp.invoice_number, ''))) > 0 THEN
        SELECT expense_number INTO v_dup FROM expenses
        WHERE society_id = v_exp.society_id AND vendor_id = v_exp.vendor_id
          AND lower(trim(invoice_number)) = lower(trim(v_exp.invoice_number))
          AND status NOT IN ('voided', 'rejected') AND id <> v_exp.id
        LIMIT 1;
        IF v_dup IS NOT NULL THEN
            RAISE EXCEPTION 'Invoice % from this vendor is already recorded as %', trim(v_exp.invoice_number), v_dup;
        END IF;
    END IF;

    UPDATE expense_approvals SET superseded_at = timezone('utc'::text, now())
    WHERE expense_id = p_expense_id AND superseded_at IS NULL;
    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses SET status = 'pending_approval', updated_at = timezone('utc'::text, now()) WHERE id = p_expense_id;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), 'expense.resubmitted', 'expense', p_expense_id::text,
            jsonb_build_object('subtotal', v_exp.subtotal, 'gst_amount', v_exp.gst_amount, 'tds_amount', v_exp.tds_amount));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.resubmit_expense(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resubmit_expense(UUID) TO authenticated;

-- from 008_operations.sql; + a rejected bill goes back for approval only through resubmit_expense; + a bill sent for
-- approval again keeps its earlier decisions as history (superseded) instead of deleting them
CREATE OR REPLACE FUNCTION public.expenses_guard_and_compute()
RETURNS TRIGGER AS $$
DECLARE
    v_workflow BOOLEAN := coalesce(current_setting('sahvaas.expense_workflow', true), '') = 'on';
BEGIN
    NEW.net_payable := round(NEW.subtotal + NEW.gst_amount - NEW.tds_amount, 2);
    IF NEW.subtotal < 0 OR NEW.gst_amount < 0 OR NEW.tds_amount < 0 OR NEW.net_payable < 0 THEN
        RAISE EXCEPTION 'Expense amounts cannot be negative';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF coalesce(NEW.expense_number, '') = '' THEN
            NEW.expense_number := 'EXP-' || lpad(next_society_number(NEW.society_id, 'expenses', 'expense_number', 'EXP-')::text, 4, '0');
        END IF;
        IF auth.uid() IS NOT NULL THEN
            NEW.created_by := auth.uid();
            IF NOT v_workflow THEN
                IF NEW.status NOT IN ('draft', 'pending_approval') THEN
                    NEW.status := 'pending_approval';
                END IF;
                NEW.payment_status := 'unpaid';
                NEW.approved_by := NULL;
                NEW.approved_at := NULL;
                NEW.paid_date := NULL;
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF v_workflow OR auth.uid() IS NULL THEN
        RETURN NEW;
    END IF;
    IF OLD.status = 'paid' THEN
        RAISE EXCEPTION 'Paid expenses are locked';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status NOT IN ('draft', 'pending_approval', 'voided') THEN
        RAISE EXCEPTION 'Use the approval workflow to approve, reject or pay an expense';
    END IF;
    -- (straight back, or by way of draft): a rejected bill can only be voided here
    IF OLD.status = 'rejected' AND NEW.status IN ('draft', 'pending_approval') THEN
        RAISE EXCEPTION 'Use Send again to send a rejected bill for approval';
    END IF;
    IF NEW.payment_status IS DISTINCT FROM OLD.payment_status
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.paid_date IS DISTINCT FROM OLD.paid_date
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.expense_number IS DISTINCT FROM OLD.expense_number THEN
        RAISE EXCEPTION 'Use the approval workflow to approve, reject or pay an expense';
    END IF;
    IF OLD.status = 'approved' AND (
        NEW.subtotal <> OLD.subtotal OR NEW.gst_amount <> OLD.gst_amount OR NEW.tds_amount <> OLD.tds_amount
        OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id
    ) THEN
        RAISE EXCEPTION 'Approved expenses cannot be edited; void it and create a new one';
    END IF;
    -- Sending a changed expense back for approval starts a new round; the earlier decisions stay as history
    IF NEW.status = 'pending_approval' AND OLD.status <> 'pending_approval' THEN
        UPDATE expense_approvals SET superseded_at = timezone('utc'::text, now())
        WHERE expense_id = OLD.id AND superseded_at IS NULL;
    END IF;
    NEW.updated_at := timezone('utc'::text, now());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 050_audit_fixes_2.sql; + a changed pending bill loses only the current round's approvals, not the history of
-- earlier rounds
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
        DELETE FROM expense_approvals WHERE expense_id = OLD.id AND superseded_at IS NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_expense_status_rules() FROM PUBLIC, anon, authenticated;

-- Today in India (the societies' calendar; the database runs in UTC), as 040-047 work it out inline
CREATE OR REPLACE FUNCTION public.ist_today(p_at TIMESTAMPTZ DEFAULT now())
RETURNS DATE AS $$
    SELECT (coalesce(p_at, now()) AT TIME ZONE 'Asia/Kolkata')::date
$$ LANGUAGE sql STABLE SET search_path = public;
REVOKE ALL ON FUNCTION public.ist_today(TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;

-- The committee's simple Home: this month's two numbers and one list of what waits on the signed-in committee member
-- (what they can decide now: not what they made, not what they already decided this round), then the approved bills
-- with money still owed (To pay, with the vendor's approved bank details). Oldest first within each kind.
CREATE OR REPLACE FUNCTION public.committee_inbox(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_me UUID := auth.uid();
    v_sole BOOLEAN;
    v_today DATE := ist_today();
    v_month DATE := date_trunc('month', v_today)::date;
BEGIN
    IF NOT is_society_approver(p_society_id) THEN
        RAISE EXCEPTION 'Only the society committee can see this';
    END IF;
    -- a society's only committee member decides their own bills, bank changes and requests (as the decide functions allow)
    v_sole := sole_committee_admin(p_society_id);

    RETURN jsonb_build_object(
        'summary', jsonb_build_object(
            'collected_month', (SELECT coalesce(sum(p.amount), 0) FROM payments p
                                WHERE p.society_id = p_society_id AND p.status = 'verified'
                                  AND p.payment_date >= v_month AND p.payment_date < (v_month + interval '1 month')::date),
            'billed_month', (SELECT coalesce(sum(b.total_amount), 0) FROM bills b
                             WHERE b.society_id = p_society_id AND b.status NOT IN ('draft', 'cancelled')
                               AND b.bill_date >= v_month AND b.bill_date < (v_month + interval '1 month')::date),
            'bank_balance', (SELECT coalesce(sum(l.amount), 0) FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
                             WHERE a.society_id = p_society_id AND account_group_key(a.group_id) = 'bank_accounts'
                               AND l.date <= v_today)),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'kind', i.kind, 'id', i.id, 'title', i.title, 'subtitle', i.subtitle, 'amount', i.amount,
                       'made_by', i.made_by, 'made_at', i.made_at, 'attachment', i.attachment,
                       'approvals', i.approvals, 'required', i.required, 'pay', i.pay)
                   ORDER BY i.k, i.made_at, i.id)
            FROM (
                -- vendor bills waiting for this member's decision
                SELECT 1 AS k, 'expense' AS kind, e.id, e.title::text AS title,
                       concat_ws(' · ', e.expense_number, coalesce(v.name, e.payee_name)) AS subtitle,
                       (e.subtotal + e.gst_amount)::numeric AS amount, mk.full_name::text AS made_by, e.created_at AS made_at,
                       e.document_url::text AS attachment,
                       (SELECT count(*) FROM expense_approvals a
                        WHERE a.expense_id = e.id AND a.decision = 'approved' AND a.superseded_at IS NULL)::int AS approvals,
                       expense_approvals_required(e.society_id, e.created_by) AS required, NULL::jsonb AS pay
                FROM expenses e
                LEFT JOIN vendors v ON v.id = e.vendor_id AND v.society_id = e.society_id  -- only this society's vendor
                LEFT JOIN profiles mk ON mk.id = e.created_by
                WHERE e.society_id = p_society_id AND e.status = 'pending_approval'
                  AND (e.created_by IS DISTINCT FROM v_me OR v_sole)
                  AND NOT EXISTS (SELECT 1 FROM expense_approvals a
                                  WHERE a.expense_id = e.id AND a.approver_id = v_me AND a.superseded_at IS NULL)
                UNION ALL
                -- residents asking to join (the requester is the maker)
                SELECT 2, 'join_request', j.id, j.full_name,
                       concat_ws(' · ', 'Flat ' || nullif(trim(j.flat_hint), ''), nullif(trim(j.mobile), '')),
                       NULL, j.full_name, j.created_at, NULL, 0, 1, NULL
                FROM join_requests j
                WHERE j.society_id = p_society_id AND j.status = 'pending' AND (j.user_id <> v_me OR v_sole)
                UNION ALL
                -- flat requests (NOC, tenant registration, shifting, transfer) sent for a decision (decide_request)
                SELECT 3, 'flat_request', r.id,
                       coalesce(t.name, CASE r.kind WHEN 'tenancy' THEN 'Tenant registration' WHEN 'shifting' THEN 'Shifting'
                                                    ELSE initcap(r.kind) END)::text,
                       'Flat ' || flat_label(r.unit_id), NULL, ap.full_name, r.submitted_at,
                       (SELECT d.path FROM request_documents d WHERE d.request_id = r.id ORDER BY d.uploaded_at, d.id LIMIT 1),
                       0, 1, NULL
                FROM flat_requests r
                LEFT JOIN noc_types t ON t.id = r.noc_type_id
                LEFT JOIN profiles ap ON ap.id = r.applicant_id
                WHERE r.society_id = p_society_id AND r.status = 'submitted'
                  AND (r.applicant_id IS DISTINCT FROM v_me OR v_sole)
                UNION ALL
                -- adjustments, capitalisations, bank moves and year locks proposed (decide_adjustment: never the proposer)
                SELECT 4, 'adjustment', a.id,
                       CASE a.kind WHEN 'year_lock' THEN 'Lock the books up to ' || to_char(a.entry_date, 'DD Mon YYYY')
                                   WHEN 'capitalise' THEN a.proposal_number || ' · Book as an asset'
                                   WHEN 'bank_move' THEN a.proposal_number || ' · Move to another bank'
                                   ELSE a.proposal_number || ' · Adjustment' END,
                       a.reason,
                       nullif((SELECT sum(greatest((x ->> 'amount')::numeric, 0)) FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(a.lines) = 'array' THEN a.lines ELSE '[]'::jsonb END) x), 0),
                       pp.full_name, a.proposed_at, NULL, 0, 1, NULL
                FROM adjustment_proposals a
                LEFT JOIN profiles pp ON pp.id = a.proposed_by
                WHERE a.society_id = p_society_id AND a.status = 'pending' AND a.proposed_by IS DISTINCT FROM v_me
                UNION ALL
                -- the opening balance submitted (decide_opening_balance: never the submitter)
                SELECT 5, 'opening_balance', o.society_id,
                       'Opening balance as on ' || to_char(o.audited_as_of, 'DD Mon YYYY'),
                       'Live from ' || to_char(o.live_on, 'DD Mon YYYY'),
                       NULL, sb.full_name, o.submitted_at, NULL, 0, 1, NULL
                FROM opening_balances o
                LEFT JOIN profiles sb ON sb.id = o.submitted_by
                WHERE o.society_id = p_society_id AND o.status = 'submitted' AND o.submitted_by IS DISTINCT FROM v_me
                UNION ALL
                -- the books import submitted (decide_books_import: never whoever prepared or submitted it)
                SELECT 6, 'books_import', b.id,
                       'Books import up to ' || to_char(b.as_of, 'DD Mon YYYY'), b.file_name,
                       NULL, sb.full_name, b.submitted_at, NULL, 0, 1, NULL
                FROM book_imports b
                LEFT JOIN profiles sb ON sb.id = b.submitted_by
                WHERE b.society_id = p_society_id AND b.status = 'submitted'
                  AND b.submitted_by IS DISTINCT FROM v_me AND b.prepared_by IS DISTINCT FROM v_me
                UNION ALL
                -- vendor bank details waiting (decide_vendor_bank_change: not whoever asked)
                SELECT 7, 'vendor_bank', c.id, v.name::text,
                       coalesce(nullif(concat_ws(', ', c.bank_name, 'A/c ' || c.account_number, 'IFSC ' || c.ifsc), ''),
                                'Remove the bank details'),
                       NULL, rq.full_name, c.requested_at, NULL, 0, 1, NULL
                FROM vendor_bank_changes c
                JOIN vendors v ON v.id = c.vendor_id AND v.society_id = c.society_id
                LEFT JOIN profiles rq ON rq.id = c.requested_by
                WHERE c.society_id = p_society_id AND c.status = 'pending'
                  AND (c.requested_by IS DISTINCT FROM v_me OR v_sole)
                UNION ALL
                -- approved bills with money still owed: the bill less what is settled and the TDS still to deduct
                SELECT 8, 'to_pay', e.id, e.title::text,
                       concat_ws(' · ', e.expense_number, coalesce(v.name, e.payee_name)),
                       (e.subtotal + e.gst_amount)::numeric, mk.full_name, e.created_at, e.document_url::text,
                       (SELECT count(*) FROM expense_approvals a
                        WHERE a.expense_id = e.id AND a.decision = 'approved' AND a.superseded_at IS NULL)::int,
                       expense_approvals_required(e.society_id, e.created_by),
                       jsonb_build_object(
                           'net', x.cash, 'vendor', coalesce(v.name, e.payee_name),
                           'bank_name', v.bank_name, 'account_number', v.account_number, 'ifsc', v.ifsc,
                           'bank_pending', v.id IS NOT NULL AND EXISTS (
                               SELECT 1 FROM vendor_bank_changes c
                               WHERE c.vendor_id = v.id AND c.society_id = e.society_id AND c.status = 'pending'),
                           'bank_changed_at', v.bank_changed_at, 'bank_changed_by', cb.full_name)
                FROM expenses e
                CROSS JOIN LATERAL (SELECT e.subtotal + e.gst_amount - e.amount_settled
                                           - greatest(e.tds_amount - e.tds_deducted, 0) AS cash) x
                LEFT JOIN vendors v ON v.id = e.vendor_id AND v.society_id = e.society_id  -- only this society's vendor
                LEFT JOIN profiles mk ON mk.id = e.created_by
                LEFT JOIN profiles cb ON cb.id = v.bank_changed_by
                WHERE e.society_id = p_society_id AND e.status = 'approved' AND x.cash > 0.005
            ) i
        ), '[]'::jsonb)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.committee_inbox(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.committee_inbox(UUID) TO authenticated;

-- ============================================================================
-- 5. A BILL'S VENDOR BELONGS TO THE SAME SOCIETY
-- ============================================================================
-- expenses.vendor_id had only a plain foreign key, so a bill could name another society's vendor (and show or pay
-- that vendor's bank details). A small trigger of its own, so the accounting-checks function is left alone.
CREATE OR REPLACE FUNCTION public.expenses_vendor_same_society()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.vendor_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM vendors v WHERE v.id = NEW.vendor_id AND v.society_id = NEW.society_id
    ) THEN
        RAISE EXCEPTION 'Vendor not found';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expenses_vendor_same_society() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_expenses_vendor_same_society ON expenses;
CREATE TRIGGER trg_expenses_vendor_same_society
    BEFORE INSERT OR UPDATE OF vendor_id, society_id ON expenses
    FOR EACH ROW EXECUTE FUNCTION public.expenses_vendor_same_society();

-- ============================================================================
-- 6. FINAL REVIEW FIXES
-- ============================================================================
-- a) Whoever changes a bill's money is a maker too. A committee member could edit a bill someone else made (a new
--    amount, another vendor), send it again and approve it alone. expenses.last_edited_by keeps the last person other
--    than the bill's maker who changed what it pays, or who sent it again; decide_expense, the approvals a bill needs,
--    the committee's notification and the inbox treat them like the maker.
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS last_edited_by UUID REFERENCES profiles(id) ON DELETE SET NULL;

-- A committee member other than the bill's maker who changes it (or sends it again) becomes a maker too. With two
-- committee members that would leave nobody to approve it (the count floors at 1, but both are refused), so the change
-- is refused up front. A Manager or a ticked plain member is not an approver, so they never use up the committee.
CREATE OR REPLACE FUNCTION public.expense_editor_check(p_society_id UUID, p_created_by UUID)
RETURNS VOID AS $$
BEGIN
    IF auth.uid() IS NULL OR auth.uid() IS NOT DISTINCT FROM p_created_by OR sole_committee_admin(p_society_id) THEN
        RETURN;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM society_memberships m
        WHERE m.society_id = p_society_id AND m.is_active
          AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
          AND m.user_id IS DISTINCT FROM p_created_by
          AND m.user_id IS DISTINCT FROM auth.uid()
    ) THEN
        RAISE EXCEPTION 'Only the person who made this bill can change it — no other committee member would be left to approve it.';
    END IF;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expense_editor_check(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- Set by the database only: an app user cannot write it, and a change to what the bill pays records who made it.
-- The maker editing their own bill leaves it as it is (they are a maker already, and must not free an earlier editor).
CREATE OR REPLACE FUNCTION public.expenses_track_editor()
RETURNS TRIGGER AS $$
BEGIN
    IF auth.uid() IS NULL OR coalesce(current_setting('sahvaas.expense_workflow', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.last_edited_by := NULL;
        RETURN NEW;
    END IF;
    NEW.last_edited_by := OLD.last_edited_by;
    IF OLD.status IN ('draft', 'pending_approval', 'rejected')
       AND (NEW.subtotal, NEW.gst_amount, NEW.tds_amount, NEW.vendor_id, NEW.payee_name, NEW.invoice_number, NEW.invoice_date)
           IS DISTINCT FROM
           (OLD.subtotal, OLD.gst_amount, OLD.tds_amount, OLD.vendor_id, OLD.payee_name, OLD.invoice_number, OLD.invoice_date)
       AND auth.uid() IS DISTINCT FROM OLD.created_by THEN
        PERFORM expense_editor_check(OLD.society_id, OLD.created_by);
        NEW.last_edited_by := auth.uid();
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expenses_track_editor() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_expenses_track_editor ON expenses;
CREATE TRIGGER trg_expenses_track_editor
    BEFORE INSERT OR UPDATE ON expenses
    FOR EACH ROW EXECUTE FUNCTION public.expenses_track_editor();

-- from section 4; + the bill's last editor is left out of the people who can approve it, as its maker is.
-- (The two-argument version goes: a call with two makers must not reach a rule that knows only one.)
DROP FUNCTION IF EXISTS public.expense_approvals_required(UUID, UUID);
CREATE OR REPLACE FUNCTION public.expense_approvals_required(p_society_id UUID, p_created_by UUID, p_edited_by UUID)
RETURNS INT AS $$
DECLARE
    v_required INT;
    v_approvers INT;
BEGIN
    SELECT CASE WHEN require_two_step_expense_approval THEN 2 ELSE 1 END INTO v_required
    FROM society_settings WHERE society_id = p_society_id;
    SELECT count(DISTINCT m.user_id) INTO v_approvers FROM society_memberships m
    WHERE m.society_id = p_society_id AND m.is_active
      AND m.role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
      AND m.user_id IS DISTINCT FROM p_created_by
      AND m.user_id IS DISTINCT FROM p_edited_by;
    v_required := greatest(1, least(coalesce(v_required, 1), v_approvers));
    IF sole_committee_admin(p_society_id) THEN
        v_required := 1; -- a single member cannot be two approvers, whoever made the bill
    END IF;
    RETURN v_required;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.expense_approvals_required(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- from section 4; + whoever last changed the bill's money (or sent it again) cannot decide it either
CREATE OR REPLACE FUNCTION public.decide_expense(p_expense_id UUID, p_approve BOOLEAN, p_notes TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_required INT;
    v_approvals INT;
    v_self BOOLEAN;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense not found';
    END IF;
    IF NOT (is_platform_admin() OR is_society_approver(v_exp.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can approve expenses';
    END IF;
    IF v_exp.status <> 'pending_approval' THEN
        RAISE EXCEPTION 'Expense is %, not pending approval', v_exp.status;
    END IF;
    -- The maker, or whoever changed the bill since, cannot approve, unless they are the society's only committee
    -- member (033, spec 9.3)
    v_self := v_exp.created_by = auth.uid() OR v_exp.last_edited_by = auth.uid();
    IF v_self AND NOT sole_committee_admin(v_exp.society_id) THEN
        IF v_exp.created_by = auth.uid() THEN
            RAISE EXCEPTION 'You created this expense; another committee member must approve it';
        END IF;
        RAISE EXCEPTION 'You changed this bill; another committee member must approve it';
    END IF;
    IF EXISTS (SELECT 1 FROM expense_approvals WHERE expense_id = p_expense_id AND approver_id = auth.uid()
               AND superseded_at IS NULL) THEN
        RAISE EXCEPTION 'You have already recorded your decision on this expense';
    END IF;
    IF NOT p_approve AND length(trim(coalesce(p_notes, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required to reject an expense';
    END IF;

    INSERT INTO expense_approvals (society_id, expense_id, approver_id, decision, notes)
    VALUES (v_exp.society_id, p_expense_id, auth.uid(), CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, nullif(trim(coalesce(p_notes, '')), ''));

    v_required := expense_approvals_required(v_exp.society_id, v_exp.created_by, v_exp.last_edited_by);
    SELECT count(*) INTO v_approvals FROM expense_approvals
    WHERE expense_id = p_expense_id AND decision = 'approved' AND superseded_at IS NULL;

    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    IF NOT p_approve THEN
        UPDATE expenses SET status = 'rejected', updated_at = timezone('utc'::text, now()) WHERE id = p_expense_id;
    ELSIF v_approvals >= v_required THEN
        UPDATE expenses SET status = 'approved', approved_by = auth.uid(), approved_at = timezone('utc'::text, now()),
                            updated_at = timezone('utc'::text, now())
        WHERE id = p_expense_id;
    END IF;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), CASE WHEN p_approve AND v_self THEN 'expense.self_approved' WHEN p_approve THEN 'expense.approved' ELSE 'expense.rejected' END,
            'expense', p_expense_id::text, jsonb_build_object('approvals', v_approvals, 'required', v_required, 'notes', p_notes,
                                                              'edited_by', v_exp.last_edited_by));

    -- the maker (and whoever changed the bill since) hears the outcome (not a self-approval)
    IF NOT p_approve THEN
        PERFORM notify_users(v_exp.society_id, array_remove(ARRAY[v_exp.created_by, v_exp.last_edited_by], auth.uid()), 'bill_result',
            'Rejected: ' || v_exp.title, trim(p_notes), 'expenses', p_expense_id);
    ELSIF v_approvals >= v_required THEN
        PERFORM notify_users(v_exp.society_id, array_remove(ARRAY[v_exp.created_by, v_exp.last_edited_by], auth.uid()), 'bill_result',
            'Approved: ' || v_exp.title, money_text(v_exp.subtotal + coalesce(v_exp.gst_amount, 0)), 'expenses', p_expense_id);
    END IF;

    RETURN jsonb_build_object(
        'status', CASE WHEN NOT p_approve THEN 'rejected' WHEN v_approvals >= v_required THEN 'approved' ELSE 'pending_approval' END,
        'approvals', v_approvals,
        'required', v_required
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from section 4; + whoever sends the bill again (other than its maker) is its last editor
CREATE OR REPLACE FUNCTION public.resubmit_expense(p_expense_id UUID)
RETURNS VOID AS $$
DECLARE
    v_exp expenses%ROWTYPE;
    v_dup TEXT;
BEGIN
    SELECT * INTO v_exp FROM expenses WHERE id = p_expense_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_admin(v_exp.society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    IF v_exp.status <> 'rejected' THEN
        RAISE EXCEPTION 'Only a rejected bill can be sent again (this one is %)', replace(v_exp.status, '_', ' ');
    END IF;
    -- a rejected bill is left out of the duplicate-invoice check (expenses_accounting_checks); back in the queue it is not
    IF v_exp.vendor_id IS NOT NULL AND length(trim(coalesce(v_exp.invoice_number, ''))) > 0 THEN
        SELECT expense_number INTO v_dup FROM expenses
        WHERE society_id = v_exp.society_id AND vendor_id = v_exp.vendor_id
          AND lower(trim(invoice_number)) = lower(trim(v_exp.invoice_number))
          AND status NOT IN ('voided', 'rejected') AND id <> v_exp.id
        LIMIT 1;
        IF v_dup IS NOT NULL THEN
            RAISE EXCEPTION 'Invoice % from this vendor is already recorded as %', trim(v_exp.invoice_number), v_dup;
        END IF;
    END IF;

    -- sending it again makes the sender a maker: never when that leaves nobody to approve it
    PERFORM expense_editor_check(v_exp.society_id, v_exp.created_by);

    UPDATE expense_approvals SET superseded_at = timezone('utc'::text, now())
    WHERE expense_id = p_expense_id AND superseded_at IS NULL;
    PERFORM set_config('sahvaas.expense_workflow', 'on', true);
    UPDATE expenses
    SET status = 'pending_approval', updated_at = timezone('utc'::text, now()),
        last_edited_by = CASE WHEN auth.uid() IS NOT NULL AND auth.uid() IS DISTINCT FROM created_by
                              THEN auth.uid() ELSE last_edited_by END
    WHERE id = p_expense_id;
    PERFORM set_config('sahvaas.expense_workflow', 'off', true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_exp.society_id, auth.uid(), 'expense.resubmitted', 'expense', p_expense_id::text,
            jsonb_build_object('subtotal', v_exp.subtotal, 'gst_amount', v_exp.gst_amount, 'tds_amount', v_exp.tds_amount));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.resubmit_expense(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resubmit_expense(UUID) TO authenticated;

-- from 030_notifications.sql; + whoever last changed the bill is not asked to approve it either
CREATE OR REPLACE FUNCTION public.trg_notify_expense()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status = 'pending_approval' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
        PERFORM notify_users(NEW.society_id,
            array_remove(array_remove(committee_admin_ids(NEW.society_id), NEW.created_by), NEW.last_edited_by), 'bill_to_approve',
            'Vendor bill to approve: ' || NEW.title, money_text(NEW.subtotal + coalesce(NEW.gst_amount, 0)), 'expenses', NEW.id);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_notify_expense() FROM PUBLIC, anon, authenticated;

-- from section 4; + a bill waits on neither its maker nor whoever last changed it, and says who changed it
CREATE OR REPLACE FUNCTION public.committee_inbox(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_me UUID := auth.uid();
    v_sole BOOLEAN;
    v_today DATE := ist_today();
    v_month DATE := date_trunc('month', v_today)::date;
BEGIN
    IF NOT is_society_approver(p_society_id) THEN
        RAISE EXCEPTION 'Only the society committee can see this';
    END IF;
    -- a society's only committee member decides their own bills, bank changes and requests (as the decide functions allow)
    v_sole := sole_committee_admin(p_society_id);

    RETURN jsonb_build_object(
        'summary', jsonb_build_object(
            'collected_month', (SELECT coalesce(sum(p.amount), 0) FROM payments p
                                WHERE p.society_id = p_society_id AND p.status = 'verified'
                                  AND p.payment_date >= v_month AND p.payment_date < (v_month + interval '1 month')::date),
            'billed_month', (SELECT coalesce(sum(b.total_amount), 0) FROM bills b
                             WHERE b.society_id = p_society_id AND b.status NOT IN ('draft', 'cancelled')
                               AND b.bill_date >= v_month AND b.bill_date < (v_month + interval '1 month')::date),
            'bank_balance', (SELECT coalesce(sum(l.amount), 0) FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
                             WHERE a.society_id = p_society_id AND account_group_key(a.group_id) = 'bank_accounts'
                               AND l.date <= v_today)),
        'items', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'kind', i.kind, 'id', i.id, 'title', i.title, 'subtitle', i.subtitle, 'amount', i.amount,
                       'made_by', i.made_by, 'made_at', i.made_at, 'attachment', i.attachment,
                       'approvals', i.approvals, 'required', i.required, 'pay', i.pay)
                   ORDER BY i.k, i.made_at, i.id)
            FROM (
                -- vendor bills waiting for this member's decision
                SELECT 1 AS k, 'expense' AS kind, e.id, e.title::text AS title,
                       concat_ws(' · ', e.expense_number, coalesce(v.name, e.payee_name),
                                 CASE WHEN e.last_edited_by IS DISTINCT FROM e.created_by AND e.last_edited_by IS NOT NULL
                                      THEN 'edited by ' || coalesce(ed.full_name, 'a committee member') END) AS subtitle,
                       (e.subtotal + e.gst_amount)::numeric AS amount, mk.full_name::text AS made_by, e.created_at AS made_at,
                       e.document_url::text AS attachment,
                       (SELECT count(*) FROM expense_approvals a
                        WHERE a.expense_id = e.id AND a.decision = 'approved' AND a.superseded_at IS NULL)::int AS approvals,
                       expense_approvals_required(e.society_id, e.created_by, e.last_edited_by) AS required, NULL::jsonb AS pay
                FROM expenses e
                LEFT JOIN vendors v ON v.id = e.vendor_id AND v.society_id = e.society_id  -- only this society's vendor
                LEFT JOIN profiles mk ON mk.id = e.created_by
                LEFT JOIN profiles ed ON ed.id = e.last_edited_by
                WHERE e.society_id = p_society_id AND e.status = 'pending_approval'
                  AND ((e.created_by IS DISTINCT FROM v_me AND e.last_edited_by IS DISTINCT FROM v_me) OR v_sole)
                  AND NOT EXISTS (SELECT 1 FROM expense_approvals a
                                  WHERE a.expense_id = e.id AND a.approver_id = v_me AND a.superseded_at IS NULL)
                UNION ALL
                -- residents asking to join (the requester is the maker)
                SELECT 2, 'join_request', j.id, j.full_name,
                       concat_ws(' · ', 'Flat ' || nullif(trim(j.flat_hint), ''), nullif(trim(j.mobile), '')),
                       NULL, j.full_name, j.created_at, NULL, 0, 1, NULL
                FROM join_requests j
                WHERE j.society_id = p_society_id AND j.status = 'pending' AND (j.user_id <> v_me OR v_sole)
                UNION ALL
                -- flat requests (NOC, tenant registration, shifting, transfer) sent for a decision (decide_request)
                SELECT 3, 'flat_request', r.id,
                       coalesce(t.name, CASE r.kind WHEN 'tenancy' THEN 'Tenant registration' WHEN 'shifting' THEN 'Shifting'
                                                    ELSE initcap(r.kind) END)::text,
                       'Flat ' || flat_label(r.unit_id), NULL, ap.full_name, r.submitted_at,
                       (SELECT d.path FROM request_documents d WHERE d.request_id = r.id ORDER BY d.uploaded_at, d.id LIMIT 1),
                       0, 1, NULL
                FROM flat_requests r
                LEFT JOIN noc_types t ON t.id = r.noc_type_id
                LEFT JOIN profiles ap ON ap.id = r.applicant_id
                WHERE r.society_id = p_society_id AND r.status = 'submitted'
                  AND (r.applicant_id IS DISTINCT FROM v_me OR v_sole)
                UNION ALL
                -- adjustments, capitalisations, bank moves and year locks proposed (decide_adjustment: never the proposer)
                SELECT 4, 'adjustment', a.id,
                       CASE a.kind WHEN 'year_lock' THEN 'Lock the books up to ' || to_char(a.entry_date, 'DD Mon YYYY')
                                   WHEN 'capitalise' THEN a.proposal_number || ' · Book as an asset'
                                   WHEN 'bank_move' THEN a.proposal_number || ' · Move to another bank'
                                   ELSE a.proposal_number || ' · Adjustment' END,
                       a.reason,
                       nullif((SELECT sum(greatest((x ->> 'amount')::numeric, 0)) FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(a.lines) = 'array' THEN a.lines ELSE '[]'::jsonb END) x), 0),
                       pp.full_name, a.proposed_at, NULL, 0, 1, NULL
                FROM adjustment_proposals a
                LEFT JOIN profiles pp ON pp.id = a.proposed_by
                WHERE a.society_id = p_society_id AND a.status = 'pending' AND a.proposed_by IS DISTINCT FROM v_me
                UNION ALL
                -- the opening balance submitted (decide_opening_balance: never the submitter)
                SELECT 5, 'opening_balance', o.society_id,
                       'Opening balance as on ' || to_char(o.audited_as_of, 'DD Mon YYYY'),
                       'Live from ' || to_char(o.live_on, 'DD Mon YYYY'),
                       NULL, sb.full_name, o.submitted_at, NULL, 0, 1, NULL
                FROM opening_balances o
                LEFT JOIN profiles sb ON sb.id = o.submitted_by
                WHERE o.society_id = p_society_id AND o.status = 'submitted' AND o.submitted_by IS DISTINCT FROM v_me
                UNION ALL
                -- the books import submitted (decide_books_import: never whoever prepared or submitted it)
                SELECT 6, 'books_import', b.id,
                       'Books import up to ' || to_char(b.as_of, 'DD Mon YYYY'), b.file_name,
                       NULL, sb.full_name, b.submitted_at, NULL, 0, 1, NULL
                FROM book_imports b
                LEFT JOIN profiles sb ON sb.id = b.submitted_by
                WHERE b.society_id = p_society_id AND b.status = 'submitted'
                  AND b.submitted_by IS DISTINCT FROM v_me AND b.prepared_by IS DISTINCT FROM v_me
                UNION ALL
                -- vendor bank details waiting (decide_vendor_bank_change: not whoever asked)
                SELECT 7, 'vendor_bank', c.id, v.name::text,
                       coalesce(nullif(concat_ws(', ', c.bank_name, 'A/c ' || c.account_number, 'IFSC ' || c.ifsc), ''),
                                'Remove the bank details'),
                       NULL, rq.full_name, c.requested_at, NULL, 0, 1, NULL
                FROM vendor_bank_changes c
                JOIN vendors v ON v.id = c.vendor_id AND v.society_id = c.society_id
                LEFT JOIN profiles rq ON rq.id = c.requested_by
                WHERE c.society_id = p_society_id AND c.status = 'pending'
                  AND (c.requested_by IS DISTINCT FROM v_me OR v_sole)
                UNION ALL
                -- approved bills with money still owed: the bill less what is settled and the TDS still to deduct
                SELECT 8, 'to_pay', e.id, e.title::text,
                       concat_ws(' · ', e.expense_number, coalesce(v.name, e.payee_name)),
                       (e.subtotal + e.gst_amount)::numeric, mk.full_name, e.created_at, e.document_url::text,
                       (SELECT count(*) FROM expense_approvals a
                        WHERE a.expense_id = e.id AND a.decision = 'approved' AND a.superseded_at IS NULL)::int,
                       expense_approvals_required(e.society_id, e.created_by, e.last_edited_by),
                       jsonb_build_object(
                           'net', x.cash, 'vendor', coalesce(v.name, e.payee_name),
                           'bank_name', v.bank_name, 'account_number', v.account_number, 'ifsc', v.ifsc,
                           'bank_pending', v.id IS NOT NULL AND EXISTS (
                               SELECT 1 FROM vendor_bank_changes c
                               WHERE c.vendor_id = v.id AND c.society_id = e.society_id AND c.status = 'pending'),
                           'bank_changed_at', v.bank_changed_at, 'bank_changed_by', cb.full_name)
                FROM expenses e
                CROSS JOIN LATERAL (SELECT e.subtotal + e.gst_amount - e.amount_settled
                                           - greatest(e.tds_amount - e.tds_deducted, 0) AS cash) x
                LEFT JOIN vendors v ON v.id = e.vendor_id AND v.society_id = e.society_id  -- only this society's vendor
                LEFT JOIN profiles mk ON mk.id = e.created_by
                LEFT JOIN profiles cb ON cb.id = v.bank_changed_by
                WHERE e.society_id = p_society_id AND e.status = 'approved' AND x.cash > 0.005
            ) i
        ), '[]'::jsonb)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.committee_inbox(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.committee_inbox(UUID) TO authenticated;

-- b) The Manager verifies member payments (section 1), so a payment waiting is their notification too.
-- from 047_payment_details.sql; + a valid Manager (access date not passed, plan includes a Manager)
CREATE OR REPLACE FUNCTION public.payment_verifier_ids(p_society_id UUID)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(DISTINCT u), '{}'::uuid[]) FROM (
        SELECT unnest(committee_admin_ids(p_society_id)) AS u
        UNION
        SELECT m.user_id FROM society_memberships m
        WHERE m.society_id = p_society_id AND m.is_active AND m.is_accountant
        UNION
        SELECT m.user_id FROM society_memberships m
        WHERE m.society_id = p_society_id AND m.is_active AND m.role = 'manager'
          AND (m.access_until IS NULL OR m.access_until >= current_date)
          AND society_has_feature(p_society_id, 'manager')
        UNION
        SELECT a.professional_user_id FROM society_professional_access a
        WHERE a.society_id = p_society_id AND a.status = 'active'
          AND (a.expires_at IS NULL OR a.expires_at > now()) AND a.permissions ? 'manage_accounts'
    ) x
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.payment_verifier_ids(UUID) FROM PUBLIC, anon, authenticated;

-- c) Whoever proposed an adjustment or submitted the opening balance hears the committee's decision (with the reason
--    on a rejection). A member hears it in that society; a CA, who is not a member, without one (as the books import).
CREATE OR REPLACE FUNCTION public.notify_maker(
    p_society_id UUID, p_user_id UUID, p_kind TEXT, p_title TEXT, p_body TEXT, p_link TEXT, p_ref_id UUID
)
RETURNS VOID AS $$
BEGIN
    IF p_user_id IS NULL OR p_user_id IS NOT DISTINCT FROM auth.uid() THEN
        RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM society_memberships m WHERE m.society_id = p_society_id AND m.user_id = p_user_id AND m.is_active) THEN
        PERFORM notify_users(p_society_id, ARRAY[p_user_id], p_kind, p_title, p_body, p_link, p_ref_id);
    ELSE
        PERFORM notify_users(NULL, ARRAY[p_user_id], p_kind, p_title,
            concat_ws(' · ', (SELECT name FROM societies WHERE id = p_society_id), p_body), p_link, p_ref_id);
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.notify_maker(UUID, UUID, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;

-- decide_adjustment (section 1) moves a pending proposal to approved or rejected; a withdrawal tells nobody
CREATE OR REPLACE FUNCTION public.trg_notify_adjustment_decided()
RETURNS TRIGGER AS $$
DECLARE
    v_label TEXT;
BEGIN
    IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
        v_label := CASE NEW.kind WHEN 'year_lock' THEN 'Lock the books up to ' || to_char(NEW.entry_date, 'DD Mon YYYY')
                                 WHEN 'capitalise' THEN NEW.proposal_number || ' · Book as an asset'
                                 WHEN 'bank_move' THEN NEW.proposal_number || ' · Move to another bank'
                                 ELSE NEW.proposal_number || ' · Adjustment' END;
        PERFORM notify_maker(NEW.society_id, NEW.proposed_by, 'adjustment_result',
            CASE WHEN NEW.status = 'approved' THEN 'Approved: ' ELSE 'Rejected: ' END || v_label,
            CASE WHEN NEW.status = 'approved' THEN NEW.reason ELSE NEW.decision_note END, 'audit', NEW.id);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_notify_adjustment_decided() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_notify_adjustment_decided ON adjustment_proposals;
CREATE TRIGGER trg_notify_adjustment_decided
    AFTER UPDATE OF status ON adjustment_proposals
    FOR EACH ROW EXECUTE FUNCTION public.trg_notify_adjustment_decided();

-- decide_opening_balance (section 1) approves it, or sends it back to draft with a reason (a decision: decided_at
-- changes); the submitter withdrawing it tells nobody
CREATE OR REPLACE FUNCTION public.trg_notify_opening_decided()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'submitted' AND NEW.status IN ('approved', 'draft') AND NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
        PERFORM notify_maker(NEW.society_id, OLD.submitted_by, 'opening_result',
            CASE WHEN NEW.status = 'approved' THEN 'Opening balance approved' ELSE 'Opening balance sent back' END,
            CASE WHEN NEW.status = 'approved' THEN 'As on ' || to_char(NEW.audited_as_of, 'DD Mon YYYY')
                 ELSE NEW.decision_note END, 'opening', NULL);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_notify_opening_decided() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_notify_opening_decided ON opening_balances;
CREATE TRIGGER trg_notify_opening_decided
    AFTER UPDATE OF status ON opening_balances
    FOR EACH ROW EXECUTE FUNCTION public.trg_notify_opening_decided();

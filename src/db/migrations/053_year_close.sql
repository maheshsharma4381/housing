-- ============================================================================
-- 053 CLOSING A YEAR
--   A. The year-end checklist, computed by the database for a chosen FY
--      (year_end_checklist): Payments verified, Bank reconciled, Depreciation
--      posted, TDS deposited, TDS returns filed, No vendor bill stuck, No
--      decision pending. Each is Done, Open (with a count), Not needed or Let go.
--      The quarterly 26Q return records (save_tds_return), the manual "Bank
--      reconciled outside Sahvaas" confirmation (set_bank_reconciled) and the
--      Secretary letting an Open item go with a written reason
--      (let_go_year_end_item / withdraw_let_go). Nothing changes once the
--      year is locked. With no active Secretary, the Chairman (else the
--      Treasurer) takes the Secretary's part (year_close_secretary_ids).
--   B. Audit complete (mark_audit_complete): the society's auditor (a CA-portal
--      grant) or, without one, the Secretary marks the audit of an ended year
--      complete with the report, the auditor's name and the audit date, once
--      the checklist is clear. That creates the year_lock proposal; another
--      committee member approves it (decide_adjustment checks the checklist
--      again) and the lock carries the audit and the let-gos. A society with
--      one committee member and no auditor: the Secretary approves their own
--      mark (recorded as self-approved). lock_financial_year no longer
--      proposes. Whoever marked may withdraw it while it waits
--      (withdraw_audit_complete). Storage for <society>/audit/ and
--      <society>/tds-returns/; a report on record is never deleted or replaced.
--   C. A prior period item (propose_prior_period): a mistake found after a
--      year is locked is corrected in the first open year through the ledger
--      Prior Period Items (5950) and balance-sheet ledgers, naming the locked
--      year it corrects. The committee decides it like a journal; it posts as
--      adjustment.prior_period, which a locked year refuses. A plain journal
--      cannot use Prior Period Items.
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- A1. FY LABEL, SECRETARY AND AUDITOR
-- ============================================================================
-- 'FY 2025-26' for 31 Mar 2026
CREATE OR REPLACE FUNCTION public.fy_label_of(p_fy_end DATE)
RETURNS TEXT AS $$
    SELECT 'FY ' || (extract(year FROM p_fy_end)::int - 1)::text || '-'
        || lpad((extract(year FROM p_fy_end)::int % 100)::text, 2, '0')
$$ LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.fy_label_of(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fy_label_of(DATE) TO authenticated;

-- Who takes the Secretary's part in closing a year (let go, Audit complete): the active Secretaries (role secretary
-- or society_admin); with none, the Chairman; with none, the Treasurer (ruling Y9: otherwise such a society could
-- never close a year). Empty when the society has no committee.
CREATE OR REPLACE FUNCTION public.year_close_secretary_ids(p_society_id UUID)
RETURNS UUID[] AS $$
    WITH c AS (
        SELECT m.user_id,
               CASE WHEN m.role IN ('secretary', 'society_admin') THEN 1 WHEN m.role = 'chairman' THEN 2 ELSE 3 END AS rank
        FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_society_id
          AND m.is_active = true
          AND m.role IN ('secretary', 'society_admin', 'chairman', 'treasurer')
    )
    SELECT coalesce(array_agg(DISTINCT c.user_id) FILTER (WHERE c.rank = (SELECT min(rank) FROM c)), '{}'::uuid[]) FROM c
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_close_secretary_ids(UUID) FROM PUBLIC, anon, authenticated;

-- The signed-in user is the society's Secretary (role secretary or society_admin; not Chairman / Treasurer) — or,
-- with no active Secretary, the Chairman, else the Treasurer (year_close_secretary_ids, ruling Y9)
CREATE OR REPLACE FUNCTION public.is_society_secretary(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT coalesce(auth.uid() = ANY (year_close_secretary_ids(p_society_id)), false)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.is_society_secretary(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_society_secretary(UUID) TO authenticated;

-- The society's active auditor grants (role auditor, active, not revoked, not expired, on a plan with the CA portal),
-- oldest grant first; empty when none
CREATE OR REPLACE FUNCTION public.society_auditor_ids(p_society_id UUID)
RETURNS UUID[] AS $$
    SELECT coalesce(array_agg(spa.professional_user_id ORDER BY spa.granted_at, spa.id), '{}'::uuid[])
    FROM society_professional_access spa
    JOIN societies s ON s.id = spa.society_id AND s.is_active = true
    WHERE spa.society_id = p_society_id
      AND spa.role = 'auditor'
      AND spa.status = 'active'
      AND spa.revoked_at IS NULL
      AND (spa.expires_at IS NULL OR spa.expires_at > now())
      AND society_has_feature(p_society_id, 'ca_portal')
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_auditor_ids(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.is_society_auditor(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT coalesce(auth.uid() = ANY(society_auditor_ids(p_society_id)), false)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.is_society_auditor(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_society_auditor(UUID) TO authenticated;

-- ============================================================================
-- A2. TDS RETURNS, BANK CONFIRMATION, LET-GOS
-- ============================================================================
CREATE TABLE IF NOT EXISTS tds_returns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    fy_end DATE NOT NULL CHECK (extract(month FROM fy_end) = 3 AND extract(day FROM fy_end) = 31),
    quarter SMALLINT NOT NULL CHECK (quarter BETWEEN 1 AND 4),
    form VARCHAR(4) NOT NULL DEFAULT '26Q' CHECK (form = '26Q'),
    filed_on DATE NOT NULL,
    ack_number VARCHAR(20) NOT NULL,
    file_path TEXT,
    recorded_by UUID REFERENCES profiles(id),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_tds_return_quarter UNIQUE (society_id, fy_end, quarter)
);
ALTER TABLE tds_returns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tds_returns_select ON tds_returns;
CREATE POLICY tds_returns_select ON tds_returns
    FOR SELECT USING (can_view_financials(society_id) OR is_society_auditor(society_id));

-- "Bank reconciled outside Sahvaas" (a plan without bank statement match, or a year with no statement lines)
CREATE TABLE IF NOT EXISTS year_end_bank_confirmations (
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    fy_end DATE NOT NULL CHECK (extract(month FROM fy_end) = 3 AND extract(day FROM fy_end) = 31),
    confirmed_by UUID REFERENCES profiles(id),
    confirmed_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (society_id, fy_end)
);
ALTER TABLE year_end_bank_confirmations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS year_end_bank_confirmations_select ON year_end_bank_confirmations;
CREATE POLICY year_end_bank_confirmations_select ON year_end_bank_confirmations
    FOR SELECT USING (can_view_financials(society_id) OR is_society_auditor(society_id));

-- The Secretary lets an Open item go with a reason; withdrawn rows stay for the record. open_count / amount are the
-- item's figures when let go: it stays Let go only while the item has not grown beyond them.
CREATE TABLE IF NOT EXISTS year_end_let_goes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    fy_end DATE NOT NULL CHECK (extract(month FROM fy_end) = 3 AND extract(day FROM fy_end) = 31),
    item_key VARCHAR(16) NOT NULL CHECK (item_key IN
        ('payments', 'bank', 'depreciation', 'tds_deposit', 'tds_returns', 'vendor_bills', 'decisions')),
    reason TEXT NOT NULL CHECK (length(trim(reason)) >= 10),
    open_count INT NOT NULL DEFAULT 0,
    amount NUMERIC(14,2),
    let_go_by UUID REFERENCES profiles(id),
    let_go_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    withdrawn_by UUID REFERENCES profiles(id),
    withdrawn_at TIMESTAMPTZ
);
-- (a database that ran the first draft of this file)
ALTER TABLE year_end_let_goes ADD COLUMN IF NOT EXISTS open_count INT NOT NULL DEFAULT 0;
ALTER TABLE year_end_let_goes ADD COLUMN IF NOT EXISTS amount NUMERIC(14,2);
CREATE UNIQUE INDEX IF NOT EXISTS uq_year_end_let_go_active
    ON year_end_let_goes (society_id, fy_end, item_key) WHERE withdrawn_at IS NULL;
ALTER TABLE year_end_let_goes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS year_end_let_goes_select ON year_end_let_goes;
CREATE POLICY year_end_let_goes_select ON year_end_let_goes
    FOR SELECT USING (can_view_financials(society_id) OR is_society_auditor(society_id));

-- ============================================================================
-- A3. THE CHECKLIST
-- ============================================================================
-- An active let-go (its stored {count, amount}) still covers an Open item with these figures
CREATE OR REPLACE FUNCTION public.year_end_let_go_holds(p_let JSONB, p_count INT, p_amount NUMERIC)
RETURNS BOOLEAN AS $$
    SELECT p_let IS NOT NULL
       AND p_count <= (p_let ->> 'count')::int
       AND (p_amount IS NULL OR p_let ->> 'amount' IS NULL OR p_amount <= (p_let ->> 'amount')::numeric + 0.005)
$$ LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_let_go_holds(JSONB, INT, NUMERIC) FROM PUBLIC, anon, authenticated;

-- One row per item, in the order shown. state: done | open | not_needed | let_go (an Open item with an active let-go
-- that it has not outgrown)
CREATE OR REPLACE FUNCTION public.year_end_items(p_society_id UUID, p_fy_end DATE)
RETURNS TABLE (item_key TEXT, state TEXT, open_count INT, amount NUMERIC) AS $$
DECLARE
    v_start DATE := fy_start_of(p_fy_end);
    v_n INT;
    v_lines INT;
    v_deducted BOOLEAN;
    v_payable NUMERIC;
    v_april NUMERIC;
    v_due NUMERIC;
    v_let JSONB;
BEGIN
    SELECT coalesce(jsonb_object_agg(l.item_key, jsonb_build_object('count', l.open_count, 'amount', l.amount)), '{}'::jsonb)
    INTO v_let FROM year_end_let_goes l
    WHERE l.society_id = p_society_id AND l.fy_end = p_fy_end AND l.withdrawn_at IS NULL;

    -- 1. Payments verified (a cheque waiting to clear is pending_verification too)
    SELECT count(*) INTO v_n FROM payments p
    WHERE p.society_id = p_society_id AND p.payment_date BETWEEN v_start AND p_fy_end AND p.status = 'pending_verification';
    item_key := 'payments'; open_count := v_n; amount := NULL;
    state := CASE WHEN v_n > 0 THEN 'open' ELSE 'done' END;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 2. Bank reconciled: statement lines on a plan with bank match, else the manual confirmation
    SELECT count(*), count(*) FILTER (WHERE b.match_kind IS NULL) INTO v_lines, v_n FROM bank_transactions b
    WHERE b.society_id = p_society_id AND b.transaction_date BETWEEN v_start AND p_fy_end;
    item_key := 'bank'; amount := NULL;
    IF society_has_feature(p_society_id, 'bank_match') AND v_lines > 0 THEN
        open_count := v_n;
        state := CASE WHEN v_n > 0 THEN 'open' ELSE 'done' END;
    ELSE
        open_count := 0;
        state := CASE WHEN EXISTS (SELECT 1 FROM year_end_bank_confirmations c
                                   WHERE c.society_id = p_society_id AND c.fy_end = p_fy_end) THEN 'done' ELSE 'open' END;
    END IF;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 3. Depreciation posted
    item_key := 'depreciation'; amount := NULL;
    IF NOT EXISTS (SELECT 1 FROM fixed_assets f
                   WHERE f.society_id = p_society_id AND f.status <> 'voided' AND f.put_to_use_date <= p_fy_end
                     AND (f.disposed_on IS NULL OR f.disposed_on >= v_start)) THEN
        open_count := 0; state := 'not_needed';
    ELSIF EXISTS (SELECT 1 FROM depreciation_runs r WHERE r.society_id = p_society_id AND r.fy_end = p_fy_end) THEN
        open_count := 0; state := 'done';
    ELSE
        open_count := 1; state := 'open';
    END IF;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 4. TDS deposited: TDS Payable (2200) at 31 March, less what was deposited by 30 April (March TDS is due then), is
    --    nil. Open whenever it is not, even with no deduction this year; Not needed when nil and nothing was deducted.
    v_deducted := EXISTS (SELECT 1 FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
                          WHERE l.society_id = p_society_id AND a.code = '2200' AND l.amount < 0
                            AND l.date BETWEEN v_start AND p_fy_end);
    SELECT -coalesce(sum(l.amount), 0) INTO v_payable
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.society_id = p_society_id AND a.code = '2200' AND l.date <= p_fy_end;
    SELECT coalesce(sum(l.amount), 0) INTO v_april
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.society_id = p_society_id AND a.code = '2200' AND l.amount > 0 AND l.date BETWEEN p_fy_end + 1 AND p_fy_end + 30;
    -- April deposits count only up to what was payable at 31 March (the rest pays April's own TDS)
    v_due := v_payable - least(v_april, greatest(v_payable, 0));
    item_key := 'tds_deposit';
    IF abs(v_due) >= 0.005 THEN
        open_count := 1; amount := v_due; state := 'open';
    ELSE
        open_count := 0; amount := NULL; state := CASE WHEN v_deducted THEN 'done' ELSE 'not_needed' END;
    END IF;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 5. TDS returns filed: a 26Q for each quarter of the year in which TDS was deducted (a nil return is optional)
    item_key := 'tds_returns'; amount := NULL;
    IF NOT v_deducted THEN
        open_count := 0; state := 'not_needed';
    ELSE
        SELECT count(*) INTO v_n FROM (
            SELECT DISTINCT ((extract(month FROM l.date)::int + 8) % 12) / 3 + 1 AS quarter
            FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
            WHERE l.society_id = p_society_id AND a.code = '2200' AND l.amount < 0 AND l.date BETWEEN v_start AND p_fy_end
        ) d
        WHERE NOT EXISTS (SELECT 1 FROM tds_returns t
                          WHERE t.society_id = p_society_id AND t.fy_end = p_fy_end AND t.quarter = d.quarter);
        open_count := v_n;
        state := CASE WHEN v_n > 0 THEN 'open' ELSE 'done' END;
    END IF;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 6. No vendor bill stuck in approval: waiting or rejected (approved and unpaid are the year's creditors, fine)
    SELECT count(*) INTO v_n FROM expenses e
    WHERE e.society_id = p_society_id
      AND coalesce(e.invoice_date, e.approved_at::date, e.created_at::date) BETWEEN v_start AND p_fy_end
      AND e.status IN ('pending_approval', 'rejected');
    item_key := 'vendor_bills'; open_count := v_n; amount := NULL;
    state := CASE WHEN v_n > 0 THEN 'open' ELSE 'done' END;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;

    -- 7. No decision pending: adjustments dated in or before the year, and a submitted opening balance
    SELECT count(*) INTO v_n FROM adjustment_proposals a
    WHERE a.society_id = p_society_id AND a.status = 'pending' AND a.kind <> 'year_lock' AND a.entry_date <= p_fy_end;
    IF EXISTS (SELECT 1 FROM opening_balances o
               WHERE o.society_id = p_society_id AND o.status = 'submitted' AND o.audited_as_of <= p_fy_end) THEN
        v_n := v_n + 1;
    END IF;
    item_key := 'decisions'; open_count := v_n; amount := NULL;
    state := CASE WHEN v_n > 0 THEN 'open' ELSE 'done' END;
    IF state = 'open' AND year_end_let_go_holds(v_let -> item_key, open_count, amount) THEN state := 'let_go'; END IF;
    RETURN NEXT;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_items(UUID, DATE) FROM PUBLIC, anon, authenticated;

-- The names of the Open items ('Payments verified, Bank reconciled'), NULL when none
CREATE OR REPLACE FUNCTION public.year_end_open_labels(p_society_id UUID, p_fy_end DATE)
RETURNS TEXT AS $$
    SELECT string_agg(CASE s.item_key
               WHEN 'payments' THEN 'Payments verified'
               WHEN 'bank' THEN 'Bank reconciled'
               WHEN 'depreciation' THEN 'Depreciation posted'
               WHEN 'tds_deposit' THEN 'TDS deposited'
               WHEN 'tds_returns' THEN 'TDS returns filed'
               WHEN 'vendor_bills' THEN 'No vendor bill stuck'
               WHEN 'decisions' THEN 'No decision pending'
           END, ', ' ORDER BY s.n)
    FROM year_end_items(p_society_id, p_fy_end) WITH ORDINALITY AS s(item_key, state, open_count, amount, n)
    WHERE s.state = 'open'
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_open_labels(UUID, DATE) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.year_end_checklist(p_society_id UUID, p_fy_end DATE)
RETURNS JSONB AS $$
DECLARE
    v_start DATE;
    v_items JSONB;
    v_auditors UUID[];
    v_lines INT;
    v_conf year_end_bank_confirmations%ROWTYPE;
    v_quarters INT[];
BEGIN
    IF NOT (can_view_financials(p_society_id) OR is_society_auditor(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s financial reports';
    END IF;
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 THEN
        RAISE EXCEPTION 'Choose a financial year (it ends on 31 March)';
    END IF;
    v_start := fy_start_of(p_fy_end);
    v_auditors := society_auditor_ids(p_society_id);

    SELECT jsonb_agg(jsonb_build_object(
               'key', s.item_key, 'state', s.state, 'count', s.open_count, 'amount', s.amount,
               'let_go', CASE WHEN l.id IS NULL THEN NULL ELSE
                   jsonb_build_object('id', l.id, 'reason', l.reason, 'by', p.full_name, 'at', l.let_go_at,
                                      'count', l.open_count, 'amount', l.amount) END
           ) ORDER BY s.n)
    INTO v_items
    FROM year_end_items(p_society_id, p_fy_end) WITH ORDINALITY AS s(item_key, state, open_count, amount, n)
    LEFT JOIN year_end_let_goes l
        ON l.society_id = p_society_id AND l.fy_end = p_fy_end AND l.item_key = s.item_key AND l.withdrawn_at IS NULL
    LEFT JOIN profiles p ON p.id = l.let_go_by;

    SELECT count(*) INTO v_lines FROM bank_transactions b
    WHERE b.society_id = p_society_id AND b.transaction_date BETWEEN v_start AND p_fy_end;
    SELECT * INTO v_conf FROM year_end_bank_confirmations c WHERE c.society_id = p_society_id AND c.fy_end = p_fy_end;
    -- the quarters that need a 26Q: those in which TDS was deducted (as year_end_items)
    SELECT coalesce(array_agg(d.quarter ORDER BY d.quarter), '{}'::int[]) INTO v_quarters FROM (
        SELECT DISTINCT ((extract(month FROM l.date)::int + 8) % 12) / 3 + 1 AS quarter
        FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
        WHERE l.society_id = p_society_id AND a.code = '2200' AND l.amount < 0 AND l.date BETWEEN v_start AND p_fy_end
    ) d;

    RETURN jsonb_build_object(
        'fy_end', p_fy_end,
        'ended', p_fy_end < ist_today(),
        'locked', p_fy_end <= coalesce(books_locked_until(p_society_id), '-infinity'::date),
        'clear', NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) e WHERE e ->> 'state' = 'open'),
        'items', v_items,
        'bank', jsonb_build_object(
            'statement_match', society_has_feature(p_society_id, 'bank_match') AND v_lines > 0,
            'lines', v_lines,
            'confirmed_by', (SELECT full_name FROM profiles WHERE id = v_conf.confirmed_by),
            'confirmed_at', v_conf.confirmed_at),
        'tds_returns', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', t.id, 'quarter', t.quarter, 'filed_on', t.filed_on, 'ack_number', t.ack_number,
                       'file_path', t.file_path, 'recorded_by', p.full_name) ORDER BY t.quarter)
            FROM tds_returns t LEFT JOIN profiles p ON p.id = t.recorded_by
            WHERE t.society_id = p_society_id AND t.fy_end = p_fy_end), '[]'::jsonb),
        'required_quarters', to_jsonb(v_quarters),
        'auditor', CASE WHEN cardinality(v_auditors) = 0 THEN NULL
                        ELSE jsonb_build_object('name', (SELECT full_name FROM profiles WHERE id = v_auditors[1])) END,
        -- the latest Audit complete for the year (B1), and the lock with what it carries
        'audit', (SELECT jsonb_build_object(
                         'id', y.id, 'status', y.status, 'auditor_name', y.auditor_name, 'audit_date', y.audit_date,
                         'report_path', y.report_path, 'marked_by', mp.full_name, 'marked_as', y.marked_as,
                         'marked_at', y.marked_at, 'proposal_id', y.proposal_id, 'proposal_number', ap.proposal_number,
                         'mine', y.marked_by = auth.uid())  -- whoever marked may withdraw it while it waits
                  FROM year_audits y
                  LEFT JOIN profiles mp ON mp.id = y.marked_by
                  LEFT JOIN adjustment_proposals ap ON ap.id = y.proposal_id
                  WHERE y.society_id = p_society_id AND y.fy_end = p_fy_end
                  ORDER BY y.marked_at DESC, y.id DESC LIMIT 1),
        'lock', (SELECT jsonb_build_object(
                        'locked_at', k.locked_at, 'auditor_name', k.auditor_name, 'audit_date', k.audit_date,
                        'report_path', k.report_path, 'let_goes', k.let_goes, 'self_approved', k.self_approved)
                 FROM financial_year_locks k WHERE k.society_id = p_society_id AND k.fy_end = p_fy_end),
        -- a lock proposed the old way (before 053, no Audit complete) still waiting: the committee rejects it first
        'legacy_lock', (SELECT jsonb_build_object('id', ap.id, 'proposal_number', ap.proposal_number)
                        FROM adjustment_proposals ap
                        WHERE ap.society_id = p_society_id AND ap.kind = 'year_lock' AND ap.status = 'pending'
                          AND ap.entry_date = p_fy_end
                          AND NOT EXISTS (SELECT 1 FROM year_audits y WHERE y.proposal_id = ap.id)
                        ORDER BY ap.proposed_at LIMIT 1),
        'can', jsonb_build_object(
            'keep_books', can_keep_books(p_society_id),
            'let_go', is_society_secretary(p_society_id),
            'mark', CASE WHEN cardinality(v_auditors) > 0 THEN is_society_auditor(p_society_id)
                         ELSE is_society_secretary(p_society_id) END,
            -- the society's only committee member, no auditor: approves their own lock (decide_adjustment, ruling Y1)
            'self_approve_lock', is_society_approver(p_society_id) AND sole_committee_admin(p_society_id)
                                 AND cardinality(v_auditors) = 0)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_checklist(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.year_end_checklist(UUID, DATE) TO authenticated;

-- ============================================================================
-- A4. WRITES: TDS RETURNS, BANK CONFIRMATION, LET GO
-- ============================================================================
-- A 31 March that is not locked yet
CREATE OR REPLACE FUNCTION public.year_end_require_open_fy(p_society_id UUID, p_fy_end DATE)
RETURNS VOID AS $$
BEGIN
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 THEN
        RAISE EXCEPTION 'Choose a financial year (it ends on 31 March)';
    END IF;
    IF p_fy_end <= coalesce(books_locked_until(p_society_id), '-infinity'::date) THEN
        RAISE EXCEPTION '% is locked', fy_label_of(p_fy_end);
    END IF;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_require_open_fy(UUID, DATE) FROM PUBLIC, anon, authenticated;

-- Records a quarter's 26Q return; saving the same quarter again edits it
CREATE OR REPLACE FUNCTION public.save_tds_return(
    p_society_id UUID,
    p_fy_end DATE,
    p_quarter INT,
    p_filed_on DATE,
    p_ack_number TEXT,
    p_file_path TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
    v_ack TEXT := trim(coalesce(p_ack_number, ''));
    v_path TEXT := nullif(trim(coalesce(p_file_path, '')), '');
    v_quarter_end DATE;
    v_old tds_returns%ROWTYPE;
    v_id UUID;
BEGIN
    IF NOT can_keep_books(p_society_id) THEN
        RAISE EXCEPTION 'Only whoever keeps the books can do this';
    END IF;
    PERFORM year_end_require_open_fy(p_society_id, p_fy_end);
    IF p_quarter IS NULL OR p_quarter NOT BETWEEN 1 AND 4 THEN
        RAISE EXCEPTION 'Choose a quarter (Q1 to Q4)';
    END IF;
    v_quarter_end := (fy_start_of(p_fy_end) + make_interval(months => p_quarter * 3) - interval '1 day')::date;
    IF p_filed_on IS NULL OR p_filed_on <= v_quarter_end OR p_filed_on > ist_today() THEN
        RAISE EXCEPTION 'The filing date must be after the quarter ends and not in the future';
    END IF;
    IF v_ack !~ '^[A-Za-z0-9]{6,20}$' THEN
        RAISE EXCEPTION 'Enter the acknowledgement number (6 to 20 letters or digits)';
    END IF;
    IF v_path IS NOT NULL AND (v_path NOT LIKE p_society_id::text || '/tds-returns/_%' OR v_path LIKE '%..%') THEN
        RAISE EXCEPTION 'Attach a file of this society';
    END IF;

    SELECT * INTO v_old FROM tds_returns WHERE society_id = p_society_id AND fy_end = p_fy_end AND quarter = p_quarter;
    INSERT INTO tds_returns (society_id, fy_end, quarter, filed_on, ack_number, file_path, recorded_by)
    VALUES (p_society_id, p_fy_end, p_quarter, p_filed_on, v_ack, v_path, auth.uid())
    ON CONFLICT (society_id, fy_end, quarter) DO UPDATE
        SET filed_on = EXCLUDED.filed_on, ack_number = EXCLUDED.ack_number, file_path = EXCLUDED.file_path,
            recorded_by = EXCLUDED.recorded_by, recorded_at = timezone('utc'::text, now())
    RETURNING id INTO v_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (p_society_id, auth.uid(), 'tds_return.saved', 'tds_return', v_id::text,
            CASE WHEN v_old.id IS NULL THEN NULL ELSE jsonb_build_object(
                'filed_on', v_old.filed_on, 'ack_number', v_old.ack_number, 'file_path', v_old.file_path,
                'recorded_by', v_old.recorded_by) END,
            jsonb_build_object('fy_end', p_fy_end, 'quarter', p_quarter, 'form', '26Q', 'filed_on', p_filed_on,
                               'ack_number', v_ack, 'file_path', v_path));
    RETURN v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.save_tds_return(UUID, DATE, INT, DATE, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_tds_return(UUID, DATE, INT, DATE, TEXT, TEXT) TO authenticated;

-- "Bank reconciled outside Sahvaas" on / off. A year with statement lines on a plan with bank match is matched
-- line by line in Bank Reconciliation instead.
CREATE OR REPLACE FUNCTION public.set_bank_reconciled(p_society_id UUID, p_fy_end DATE, p_on BOOLEAN)
RETURNS VOID AS $$
DECLARE
    v_changed INT;
BEGIN
    IF NOT can_keep_books(p_society_id) THEN
        RAISE EXCEPTION 'Only whoever keeps the books can do this';
    END IF;
    PERFORM year_end_require_open_fy(p_society_id, p_fy_end);

    IF coalesce(p_on, false) THEN
        IF society_has_feature(p_society_id, 'bank_match') AND EXISTS (
            SELECT 1 FROM bank_transactions b
            WHERE b.society_id = p_society_id AND b.transaction_date BETWEEN fy_start_of(p_fy_end) AND p_fy_end) THEN
            RAISE EXCEPTION 'Match the bank statement lines in Bank Reconciliation instead';
        END IF;
        INSERT INTO year_end_bank_confirmations (society_id, fy_end, confirmed_by)
        VALUES (p_society_id, p_fy_end, auth.uid())
        ON CONFLICT (society_id, fy_end) DO NOTHING;
    ELSE
        DELETE FROM year_end_bank_confirmations WHERE society_id = p_society_id AND fy_end = p_fy_end;
    END IF;
    GET DIAGNOSTICS v_changed = ROW_COUNT;

    IF v_changed > 0 THEN
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (p_society_id, auth.uid(),
                CASE WHEN coalesce(p_on, false) THEN 'year_end.bank_confirmed' ELSE 'year_end.bank_unconfirmed' END,
                'society', p_society_id::text, jsonb_build_object('fy_end', p_fy_end));
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.set_bank_reconciled(UUID, DATE, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_bank_reconciled(UUID, DATE, BOOLEAN) TO authenticated;

-- The Secretary lets an Open item of an ended year go with a written reason, at its current count / amount. An
-- active let-go the item has outgrown is replaced.
CREATE OR REPLACE FUNCTION public.let_go_year_end_item(p_society_id UUID, p_fy_end DATE, p_item TEXT, p_reason TEXT)
RETURNS UUID AS $$
DECLARE
    v_state TEXT;
    v_count INT;
    v_amount NUMERIC;
    v_reason TEXT := trim(coalesce(p_reason, ''));
    v_old UUID;
    v_id UUID;
BEGIN
    IF NOT is_society_secretary(p_society_id) THEN
        RAISE EXCEPTION 'Only the Secretary can let an item go';
    END IF;
    PERFORM year_end_require_open_fy(p_society_id, p_fy_end);
    IF p_fy_end >= ist_today() THEN
        RAISE EXCEPTION 'A year can only be let go after 31 March.';
    END IF;
    IF p_item IS NULL OR p_item NOT IN ('payments', 'bank', 'depreciation', 'tds_deposit', 'tds_returns', 'vendor_bills', 'decisions') THEN
        RAISE EXCEPTION 'Unknown checklist item';
    END IF;
    SELECT s.state, s.open_count, s.amount INTO v_state, v_count, v_amount
    FROM year_end_items(p_society_id, p_fy_end) s WHERE s.item_key = p_item;
    IF v_state IS DISTINCT FROM 'open' THEN
        RAISE EXCEPTION 'Only an open item can be let go';
    END IF;
    IF length(v_reason) < 10 THEN
        RAISE EXCEPTION 'Write why (at least 10 characters)';
    END IF;

    UPDATE year_end_let_goes SET withdrawn_by = auth.uid(), withdrawn_at = timezone('utc'::text, now())
    WHERE society_id = p_society_id AND fy_end = p_fy_end AND item_key = p_item AND withdrawn_at IS NULL
    RETURNING id INTO v_old;
    INSERT INTO year_end_let_goes (society_id, fy_end, item_key, reason, open_count, amount, let_go_by)
    VALUES (p_society_id, p_fy_end, p_item, v_reason, v_count, v_amount, auth.uid())
    RETURNING id INTO v_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
    VALUES (p_society_id, auth.uid(), 'year_end.let_go', 'year_end_let_go', v_id::text,
            jsonb_build_object('fy_end', p_fy_end, 'item', p_item, 'count', v_count, 'amount', v_amount, 'replaces', v_old),
            v_reason);
    RETURN v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.let_go_year_end_item(UUID, DATE, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.let_go_year_end_item(UUID, DATE, TEXT, TEXT) TO authenticated;

-- The Secretary takes a let-go back (until the year locks); the item is Open again
CREATE OR REPLACE FUNCTION public.withdraw_let_go(p_let_go_id UUID)
RETURNS VOID AS $$
DECLARE
    v_row year_end_let_goes%ROWTYPE;
BEGIN
    SELECT * INTO v_row FROM year_end_let_goes WHERE id = p_let_go_id FOR UPDATE;
    IF NOT FOUND OR NOT (can_view_financials(v_row.society_id) OR is_society_auditor(v_row.society_id)) THEN
        RAISE EXCEPTION 'Let-go not found';
    END IF;
    IF NOT is_society_secretary(v_row.society_id) THEN
        RAISE EXCEPTION 'Only the Secretary can withdraw a let-go';
    END IF;
    PERFORM year_end_require_open_fy(v_row.society_id, v_row.fy_end);
    IF v_row.withdrawn_at IS NOT NULL THEN
        RAISE EXCEPTION 'This let-go is already withdrawn';
    END IF;

    UPDATE year_end_let_goes SET withdrawn_by = auth.uid(), withdrawn_at = timezone('utc'::text, now()) WHERE id = v_row.id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (v_row.society_id, auth.uid(), 'year_end.let_go_withdrawn', 'year_end_let_go', v_row.id::text,
            jsonb_build_object('reason', v_row.reason), jsonb_build_object('fy_end', v_row.fy_end, 'item', v_row.item_key));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.withdraw_let_go(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_let_go(UUID) TO authenticated;

-- ============================================================================
-- B1. THE AUDIT RECORD, AND WHAT THE LOCK CARRIES
-- ============================================================================
-- One row per Audit complete. It follows its year_lock proposal: waiting → locked / rejected / withdrawn. Only one
-- waits at a time; a year Sahvaas support unlocked can be audited again.
CREATE TABLE IF NOT EXISTS year_audits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    fy_end DATE NOT NULL CHECK (extract(month FROM fy_end) = 3 AND extract(day FROM fy_end) = 31),
    auditor_name VARCHAR(120) NOT NULL,
    audit_date DATE NOT NULL,
    report_path TEXT NOT NULL,
    marked_by UUID NOT NULL REFERENCES profiles(id),
    marked_as VARCHAR(12) NOT NULL CHECK (marked_as IN ('auditor', 'secretary')),
    marked_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    proposal_id UUID REFERENCES adjustment_proposals(id),
    status VARCHAR(12) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'locked', 'rejected', 'withdrawn')),
    let_goes JSONB NOT NULL DEFAULT '[]'::jsonb          -- the active let-gos when marked
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_year_audit_waiting ON year_audits (society_id, fy_end) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS idx_year_audits_proposal ON year_audits (proposal_id);
ALTER TABLE year_audits ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS year_audits_select ON year_audits;
CREATE POLICY year_audits_select ON year_audits
    FOR SELECT USING (can_view_financials(society_id) OR is_society_auditor(society_id));

-- The lock keeps the audit it came from and the let-gos active when it was approved
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS audit_id UUID REFERENCES year_audits(id);
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS auditor_name TEXT;
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS audit_date DATE;
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS report_path TEXT;
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS let_goes JSONB NOT NULL DEFAULT '[]'::jsonb;
-- approved by the person who marked (a society's only committee member, ruling Y1)
ALTER TABLE financial_year_locks ADD COLUMN IF NOT EXISTS self_approved BOOLEAN NOT NULL DEFAULT false;
-- from 027_ca_workspace.sql; + the society's auditor sees the locked years (a grant without expense access too)
DROP POLICY IF EXISTS financial_year_locks_select ON financial_year_locks;
CREATE POLICY financial_year_locks_select ON financial_year_locks
    FOR SELECT USING (can_view_financials(society_id) OR has_professional_permission(society_id, 'view_expenses')
                      OR is_society_auditor(society_id));

-- The year's active let-gos: [{ item, reason, by (name), at }]
CREATE OR REPLACE FUNCTION public.year_end_let_go_list(p_society_id UUID, p_fy_end DATE)
RETURNS JSONB AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('item', l.item_key, 'reason', l.reason, 'by', p.full_name, 'at', l.let_go_at)
                              ORDER BY l.let_go_at, l.id), '[]'::jsonb)
    FROM year_end_let_goes l
    LEFT JOIN profiles p ON p.id = l.let_go_by
    WHERE l.society_id = p_society_id AND l.fy_end = p_fy_end AND l.withdrawn_at IS NULL
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_end_let_go_list(UUID, DATE) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- B2. AUDIT COMPLETE
-- ============================================================================
-- The auditor (or, with no active auditor grant, the Secretary) marks an ended year's audit complete. Creates the
-- year_lock proposal the committee approves (trg_notify_proposal tells them, not whoever marked).
CREATE OR REPLACE FUNCTION public.mark_audit_complete(
    p_society_id UUID,
    p_fy_end DATE,
    p_auditor_name TEXT,
    p_audit_date DATE,
    p_report_path TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_auditors UUID[] := society_auditor_ids(p_society_id);
    v_as TEXT;
    v_label TEXT;
    v_open TEXT;
    v_name TEXT := trim(coalesce(p_auditor_name, ''));
    v_path TEXT := trim(coalesce(p_report_path, ''));
    v_let_goes JSONB;
    v_number TEXT;
    v_proposal UUID;
    v_audit UUID;
    v_earlier DATE;
BEGIN
    -- 1. who marks: an active in-app auditor, else the Secretary
    IF cardinality(v_auditors) > 0 THEN
        IF NOT coalesce(auth.uid() = ANY (v_auditors), false) THEN
            RAISE EXCEPTION 'The society''s auditor marks the audit complete in the CA portal';
        END IF;
        v_as := 'auditor';
    ELSIF is_society_secretary(p_society_id) THEN
        v_as := 'secretary';
    ELSE
        RAISE EXCEPTION 'Only the Secretary can mark the audit complete';
    END IF;
    -- 2. an ended year
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 OR p_fy_end >= ist_today() THEN
        RAISE EXCEPTION 'Only a financial year that has ended (31 March) can be marked';
    END IF;
    v_label := fy_label_of(p_fy_end);
    -- 3. not locked, nothing waiting
    IF p_fy_end <= coalesce(books_locked_until(p_society_id), '-infinity'::date) THEN
        RAISE EXCEPTION '% is already locked', v_label;
    END IF;
    IF EXISTS (SELECT 1 FROM year_audits WHERE society_id = p_society_id AND fy_end = p_fy_end AND status = 'waiting') THEN
        RAISE EXCEPTION 'The audit for % is already waiting for the committee', v_label;
    END IF;
    -- a lock proposed the old way (lock_financial_year before 053) still waiting: the committee rejects it first
    IF EXISTS (SELECT 1 FROM adjustment_proposals
               WHERE society_id = p_society_id AND kind = 'year_lock' AND status = 'pending' AND entry_date = p_fy_end) THEN
        RAISE EXCEPTION 'A lock for this year is already waiting for the committee.';
    END IF;
    -- an earlier ended year with entries is closed first (the lock reaches back and would lock it unaudited); years
    -- up to the lock, an approved books import's cut-off or an approved opening balance are not this society's to close
    SELECT min(fy_end_of(j.entry_date)) INTO v_earlier
    FROM journal_entries j
    WHERE j.society_id = p_society_id
      AND j.entry_date < fy_start_of(p_fy_end)
      AND j.entry_date > greatest(
              coalesce(books_locked_until(p_society_id), '-infinity'::date),
              coalesce((SELECT max(b.as_of) FROM book_imports b WHERE b.society_id = p_society_id AND b.status = 'approved'),
                       '-infinity'::date),
              coalesce((SELECT o.audited_as_of FROM opening_balances o WHERE o.society_id = p_society_id AND o.status = 'approved'),
                       '-infinity'::date));
    IF v_earlier IS NOT NULL THEN
        RAISE EXCEPTION 'Close % first.', fy_label_of(v_earlier);
    END IF;
    -- 4. the checklist is clear
    v_open := year_end_open_labels(p_society_id, p_fy_end);
    IF v_open IS NOT NULL THEN
        RAISE EXCEPTION 'Finish the year-end checklist first: %', v_open;
    END IF;
    -- 5. the report (a file in this society's audit folder), the auditor's name, the audit date
    IF v_path NOT LIKE p_society_id::text || '/audit/_%' OR v_path LIKE '%..%' THEN
        RAISE EXCEPTION 'Attach the audit report';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'society-files' AND name = v_path) THEN
        RAISE EXCEPTION 'Upload the audit report first.';
    END IF;
    IF length(v_name) < 3 OR length(v_name) > 120 THEN
        RAISE EXCEPTION 'Enter the auditor''s name';
    END IF;
    IF p_audit_date IS NULL OR p_audit_date <= p_fy_end OR p_audit_date > ist_today() THEN
        RAISE EXCEPTION 'The audit date must be after % and not in the future', to_char(p_fy_end, 'DD Mon YYYY');
    END IF;
    -- (6. a Secretary with nobody else to approve: allowed. With one committee member and no auditor the Secretary
    --     approves their own mark in decide_adjustment, recorded as self-approved — ruling Y1, as decide_expense.)

    v_let_goes := year_end_let_go_list(p_society_id, p_fy_end);
    v_number := 'AP-' || lpad(next_society_number(p_society_id, 'adjustment_proposals', 'proposal_number', 'AP-')::text, 4, '0');
    INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES (p_society_id, v_number, 'year_lock', p_fy_end,
            'Audit complete for ' || v_label || ' — ' || v_name || ', audited on ' || to_char(p_audit_date, 'DD Mon YYYY'),
            '[]'::jsonb, auth.uid())
    RETURNING id INTO v_proposal;

    INSERT INTO year_audits (society_id, fy_end, auditor_name, audit_date, report_path, marked_by, marked_as, proposal_id, let_goes)
    VALUES (p_society_id, p_fy_end, v_name, p_audit_date, v_path, auth.uid(), v_as, v_proposal, v_let_goes)
    RETURNING id INTO v_audit;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'year_end.audit_complete', 'year_audit', v_audit::text,
            jsonb_build_object('fy_end', p_fy_end, 'auditor_name', v_name, 'audit_date', p_audit_date,
                               'report_path', v_path, 'marked_as', v_as, 'proposal', v_number, 'let_goes', v_let_goes));
    RETURN jsonb_build_object('audit_id', v_audit, 'proposal_id', v_proposal, 'proposal_number', v_number);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.mark_audit_complete(UUID, DATE, TEXT, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_audit_complete(UUID, DATE, TEXT, DATE, TEXT) TO authenticated;

-- from 027_ca_workspace.sql; + locking goes through Audit complete: this never proposes a lock any more, it says why
-- not (kept for compatibility; the app does not call it)
CREATE OR REPLACE FUNCTION public.lock_financial_year(p_society_id UUID, p_fy_end DATE, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_status TEXT;
BEGIN
    IF NOT can_keep_books(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee or the society''s CA can propose a year lock';
    END IF;
    IF p_fy_end IS NULL OR extract(month FROM p_fy_end) <> 3 OR extract(day FROM p_fy_end) <> 31 OR p_fy_end >= current_date THEN
        RAISE EXCEPTION 'Only a financial year that has ended (31 March) can be locked';
    END IF;
    -- a year locked (or locked through a later year) says so before anything about its audit
    IF EXISTS (SELECT 1 FROM financial_year_locks WHERE society_id = p_society_id AND fy_end >= p_fy_end) THEN
        RAISE EXCEPTION 'This year is already locked';
    END IF;
    SELECT status INTO v_status FROM year_audits
    WHERE society_id = p_society_id AND fy_end = p_fy_end AND status IN ('waiting', 'locked')
    ORDER BY status = 'waiting' DESC LIMIT 1;
    IF v_status IS NULL THEN
        RAISE EXCEPTION 'Mark the audit complete for % first', fy_label_of(p_fy_end);
    END IF;
    IF v_status = 'waiting' THEN
        RAISE EXCEPTION 'A lock for this year is already waiting for the committee';
    END IF;
    -- an audited year Sahvaas support unlocked: audited again
    RAISE EXCEPTION 'Mark the audit complete for % first', fy_label_of(p_fy_end);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- B3. THE COMMITTEE APPROVES THE LOCK
-- ============================================================================
-- from 052_manager_role.sql; + a year lock needs its waiting Audit complete and a clear checklist at approval (the
-- checklist's "No decision pending" replaces today's pending-adjustment / opening-balance checks, so a Secretary's
-- let-go of it holds); the lock row carries the audit and the let-gos active now; + a society with one committee
-- member and no auditor: the Secretary who marked approves the lock (ruling Y1, as decide_expense's one-member rule),
-- audit-logged as adjustment.self_approved; + (part C) a prior period item posts as adjustment.prior_period with
-- 'Prior period item for FY …' in the narration; + a lock proposed before 053 (no Audit complete) says to reject it;
-- + the lock records self_approved; + at the lock, proposals dated in the locked year and a submitted opening
-- balance for it are rejected 'The year was locked after audit.' (they could never be approved; ruling Y10)
CREATE OR REPLACE FUNCTION public.decide_adjustment(p_proposal_id UUID, p_approve BOOLEAN, p_note TEXT DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_p adjustment_proposals%ROWTYPE;
    v_exp expenses%ROWTYPE;
    v_journal UUID;
    v_who TEXT;
    v_move RECORD;
    v_self BOOLEAN;
    v_audit year_audits%ROWTYPE;
    v_open TEXT;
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
    v_self := coalesce(v_p.proposed_by = auth.uid(), false);
    IF v_self AND NOT (v_p.kind = 'year_lock' AND sole_committee_admin(v_p.society_id)
                       AND cardinality(society_auditor_ids(v_p.society_id)) = 0) THEN
        RAISE EXCEPTION 'You proposed this adjustment; another committee member must decide';
    END IF;
    IF NOT p_approve AND length(trim(coalesce(p_note, ''))) = 0 THEN
        RAISE EXCEPTION 'Give a reason for rejecting';
    END IF;

    IF p_approve AND v_p.kind = 'year_lock' THEN
        -- A year lock: its Audit complete, checked again now, then the books up to entry_date are locked; no journal
        IF EXISTS (SELECT 1 FROM financial_year_locks WHERE society_id = v_p.society_id AND fy_end >= v_p.entry_date) THEN
            RAISE EXCEPTION 'This year is already locked';
        END IF;
        SELECT * INTO v_audit FROM year_audits WHERE proposal_id = v_p.id AND status = 'waiting' FOR UPDATE;
        IF NOT FOUND THEN
            IF NOT EXISTS (SELECT 1 FROM year_audits WHERE proposal_id = v_p.id) THEN
                RAISE EXCEPTION 'This lock was proposed before Audit complete — reject it, then mark the audit complete.';
            END IF;
            RAISE EXCEPTION 'Mark the audit complete for % first', fy_label_of(v_p.entry_date);
        END IF;
        v_open := year_end_open_labels(v_p.society_id, v_p.entry_date);
        IF v_open IS NOT NULL THEN
            RAISE EXCEPTION 'The year-end checklist has open items again: %', v_open;
        END IF;
        INSERT INTO financial_year_locks (society_id, fy_end, locked_by, note, audit_id, auditor_name, audit_date, report_path, let_goes,
                                          self_approved)
        VALUES (v_p.society_id, v_p.entry_date, v_p.proposed_by, v_p.reason, v_audit.id, v_audit.auditor_name,
                v_audit.audit_date, v_audit.report_path, year_end_let_go_list(v_p.society_id, v_p.entry_date), v_self);
        -- what still waits for the locked year can never be approved now: rejected, the proposer told (trigger)
        WITH r AS (
            UPDATE adjustment_proposals
            SET status = 'rejected', decided_by = auth.uid(), decided_at = timezone('utc'::text, now()),
                decision_note = 'The year was locked after audit.'
            WHERE society_id = v_p.society_id AND status = 'pending' AND kind <> 'year_lock' AND entry_date <= v_p.entry_date
            RETURNING id, proposal_number
        )
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
        SELECT v_p.society_id, auth.uid(), 'adjustment.rejected', 'adjustment_proposal', r.id::text,
               jsonb_build_object('number', r.proposal_number, 'journal', NULL, 'year_locked', v_p.proposal_number),
               'The year was locked after audit.'
        FROM r;
        UPDATE opening_balances
        SET status = 'draft', decision_note = 'The year was locked after audit.', decided_by = auth.uid(),
            decided_at = timezone('utc'::text, now()), updated_at = timezone('utc'::text, now())
        WHERE society_id = v_p.society_id AND status = 'submitted' AND audited_as_of <= v_p.entry_date;
        IF FOUND THEN
            INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
            VALUES (v_p.society_id, auth.uid(), 'opening_balance.rejected', 'opening_balance', v_p.society_id::text,
                    jsonb_build_object('year_locked', v_p.proposal_number), 'The year was locked after audit.');
        END IF;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (v_p.society_id, auth.uid(), 'books.year_locked', 'society', v_p.society_id::text,
                jsonb_build_object('fy_end', v_p.entry_date, 'note', v_p.reason, 'proposal', v_p.proposal_number,
                                   'audit_id', v_audit.id, 'self_approved', v_self));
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
    ELSIF p_approve AND v_p.kind = 'prior_period' THEN
        -- A prior period item (part C): its own event type, so the lock trigger refuses it in a locked year
        SELECT full_name INTO v_who FROM profiles WHERE id = v_p.proposed_by;
        v_journal := post_journal(v_p.society_id, v_p.entry_date, 'adjustment.prior_period', v_p.id,
                                  v_p.proposal_number || ' (' || coalesce(v_who, 'CA') || '): Prior period item for '
                                  || fy_label_of(v_p.corrects_fy_end) || ': ' || v_p.reason, v_p.lines);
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
    VALUES (v_p.society_id, auth.uid(),
            CASE WHEN p_approve AND v_self THEN 'adjustment.self_approved'
                 WHEN p_approve THEN 'adjustment.approved' ELSE 'adjustment.rejected' END,
            'adjustment_proposal', p_proposal_id::text, jsonb_build_object('number', v_p.proposal_number, 'journal', v_journal),
            nullif(trim(coalesce(p_note, '')), ''));
    RETURN jsonb_build_object('status', CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, 'journal_id', v_journal);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The Audit complete follows its year_lock proposal: approved → locked, rejected, withdrawn (then it can be marked
-- again). Whoever marked hears approve / reject through trg_notify_adjustment_decided.
CREATE OR REPLACE FUNCTION public.trg_year_audit_follow()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('approved', 'rejected', 'withdrawn') THEN
        UPDATE year_audits SET status = CASE NEW.status WHEN 'approved' THEN 'locked' ELSE NEW.status END
        WHERE proposal_id = NEW.id AND status = 'waiting';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_year_audit_follow() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_year_audit_follow ON adjustment_proposals;
CREATE TRIGGER trg_year_audit_follow
    AFTER UPDATE OF status ON adjustment_proposals
    FOR EACH ROW WHEN (NEW.kind = 'year_lock') EXECUTE FUNCTION public.trg_year_audit_follow();

-- Whoever marked the audit complete (the auditor, or the Secretary) takes it back while it waits: the year_lock
-- proposal is withdrawn and the audit with it (trg_year_audit_follow). An auditor grant may lack the proposal rights
-- withdraw_adjustment asks for, so this needs only to be the marker and still the auditor or the Secretary.
CREATE OR REPLACE FUNCTION public.withdraw_audit_complete(p_audit_id UUID)
RETURNS VOID AS $$
DECLARE
    v_a year_audits%ROWTYPE;
    v_number TEXT;
BEGIN
    SELECT * INTO v_a FROM year_audits WHERE id = p_audit_id FOR UPDATE;
    IF NOT FOUND OR NOT (can_view_financials(v_a.society_id) OR is_society_auditor(v_a.society_id)) THEN
        RAISE EXCEPTION 'Audit not found';
    END IF;
    IF v_a.marked_by IS DISTINCT FROM auth.uid()
       OR NOT (is_society_auditor(v_a.society_id) OR is_society_secretary(v_a.society_id)) THEN
        RAISE EXCEPTION 'Only whoever marked the audit complete can withdraw it';
    END IF;
    IF v_a.status <> 'waiting' THEN
        RAISE EXCEPTION 'This audit is already %', v_a.status;
    END IF;

    UPDATE adjustment_proposals SET status = 'withdrawn', decided_at = timezone('utc'::text, now())
    WHERE id = v_a.proposal_id AND status = 'pending'
    RETURNING proposal_number INTO v_number;
    UPDATE year_audits SET status = 'withdrawn' WHERE id = v_a.id AND status = 'waiting';  -- (no proposal: none to follow)

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_a.society_id, auth.uid(), 'year_end.audit_withdrawn', 'year_audit', v_a.id::text,
            jsonb_build_object('fy_end', v_a.fy_end, 'proposal', v_number, 'marked_as', v_a.marked_as));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.withdraw_audit_complete(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_audit_complete(UUID) TO authenticated;

-- ============================================================================
-- B4. THE COMMITTEE INBOX: THE LOCK WITH ITS AUDIT REPORT
-- ============================================================================
-- from 052_manager_role.sql; + a year lock's attachment is its audit report; + a society's only committee member (no
-- auditor) sees their own year lock: they approve it (decide_adjustment, ruling Y1); + (part C) the label
-- '<AP-no> · Prior period item'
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
                -- adjustments, capitalisations, bank moves and year locks proposed (decide_adjustment: never the proposer,
                -- except a sole committee member's year lock); a year lock's attachment is its audit report
                SELECT 4, 'adjustment', a.id,
                       CASE a.kind WHEN 'year_lock' THEN 'Lock the books up to ' || to_char(a.entry_date, 'DD Mon YYYY')
                                   WHEN 'capitalise' THEN a.proposal_number || ' · Book as an asset'
                                   WHEN 'bank_move' THEN a.proposal_number || ' · Move to another bank'
                                   WHEN 'prior_period' THEN a.proposal_number || ' · Prior period item'
                                   ELSE a.proposal_number || ' · Adjustment' END,
                       a.reason,
                       nullif((SELECT sum(greatest((x ->> 'amount')::numeric, 0)) FROM jsonb_array_elements(
                                   CASE WHEN jsonb_typeof(a.lines) = 'array' THEN a.lines ELSE '[]'::jsonb END) x), 0),
                       pp.full_name, a.proposed_at,
                       (SELECT y.report_path FROM year_audits y WHERE y.proposal_id = a.id ORDER BY y.marked_at DESC LIMIT 1),
                       0, 1, NULL
                FROM adjustment_proposals a
                LEFT JOIN profiles pp ON pp.id = a.proposed_by
                WHERE a.society_id = p_society_id AND a.status = 'pending'
                  AND (a.proposed_by IS DISTINCT FROM v_me
                       OR (a.kind = 'year_lock' AND v_sole AND cardinality(society_auditor_ids(p_society_id)) = 0))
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

-- ============================================================================
-- B5. STORAGE: <society>/audit/ AND <society>/tds-returns/ (011's policies stay)
-- ============================================================================
-- Upload: the society's auditor, or whoever keeps the books (committee, Manager, Accountant, CA with books access)
CREATE OR REPLACE FUNCTION public.can_upload_year_close_file(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT p_society_id IS NOT NULL AND (is_society_auditor(p_society_id) OR can_keep_books(p_society_id))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.can_upload_year_close_file(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_upload_year_close_file(UUID) TO authenticated;

-- Read: the file is an audit report or a TDS return file on record for its own society, and the reader can see that
-- society's financials (or is its auditor)
CREATE OR REPLACE FUNCTION public.can_read_year_close_file(p_name TEXT)
RETURNS BOOLEAN AS $$
DECLARE
    v_society UUID := storage_society_id(p_name);
BEGIN
    IF v_society IS NULL OR NOT (can_view_financials(v_society) OR is_society_auditor(v_society)) THEN
        RETURN false;
    END IF;
    RETURN EXISTS (SELECT 1 FROM year_audits y WHERE y.society_id = v_society AND y.report_path = p_name)
        OR EXISTS (SELECT 1 FROM tds_returns t WHERE t.society_id = v_society AND t.file_path = p_name);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.can_read_year_close_file(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_year_close_file(TEXT) TO authenticated;

-- An audit report on record (any Audit complete, or a lock) stays as it was audited
CREATE OR REPLACE FUNCTION public.year_close_report_on_record(p_name TEXT)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (SELECT 1 FROM year_audits y WHERE y.report_path = p_name)
        OR EXISTS (SELECT 1 FROM financial_year_locks k WHERE k.report_path = p_name)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.year_close_report_on_record(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.year_close_report_on_record(TEXT) TO authenticated;

DROP POLICY IF EXISTS "society files: year close upload" ON storage.objects;
DROP POLICY IF EXISTS "society files: year close read" ON storage.objects;
DROP POLICY IF EXISTS "society files: audit report kept (delete)" ON storage.objects;
DROP POLICY IF EXISTS "society files: audit report kept (update)" ON storage.objects;

CREATE POLICY "society files: year close upload" ON storage.objects
    FOR INSERT TO authenticated WITH CHECK (
        bucket_id = 'society-files'
        AND (storage.foldername(name))[2] IN ('audit', 'tds-returns')
        AND public.can_upload_year_close_file(public.storage_society_id(name))
    );

CREATE POLICY "society files: year close read" ON storage.objects
    FOR SELECT TO authenticated USING (
        bucket_id = 'society-files'
        AND (storage.foldername(name))[2] IN ('audit', 'tds-returns')
        AND (
            public.can_read_year_close_file(name)
            -- whoever uploaded it reads it back before it is on record (a preview before marking / saving)
            OR ((owner = auth.uid() OR owner_id = auth.uid()::text)   -- live Supabase sets owner_id
                AND public.can_upload_year_close_file(public.storage_society_id(name)))
        )
    );

-- Restrictive: 011's committee delete (and any update) never removes or overwrites a report on record
CREATE POLICY "society files: audit report kept (delete)" ON storage.objects
    AS RESTRICTIVE FOR DELETE TO authenticated USING (
        bucket_id IS DISTINCT FROM 'society-files' OR NOT public.year_close_report_on_record(name)
    );
CREATE POLICY "society files: audit report kept (update)" ON storage.objects
    AS RESTRICTIVE FOR UPDATE TO authenticated USING (
        bucket_id IS DISTINCT FROM 'society-files' OR NOT public.year_close_report_on_record(name)
    );

-- ============================================================================
-- C1. PRIOR PERIOD: THE KIND, THE YEAR IT CORRECTS AND THE LEDGER
-- ============================================================================
ALTER TABLE adjustment_proposals DROP CONSTRAINT IF EXISTS adjustment_proposals_kind_check;
ALTER TABLE adjustment_proposals ADD CONSTRAINT adjustment_proposals_kind_check
    CHECK (kind IN ('journal', 'capitalise', 'year_lock', 'bank_move', 'prior_period'));
-- the locked year (its 31 March) a prior period item corrects
ALTER TABLE adjustment_proposals ADD COLUMN IF NOT EXISTS corrects_fy_end DATE;
ALTER TABLE adjustment_proposals DROP CONSTRAINT IF EXISTS adjustment_proposals_corrects_fy_end_check;
ALTER TABLE adjustment_proposals ADD CONSTRAINT adjustment_proposals_corrects_fy_end_check
    CHECK (kind <> 'prior_period' OR corrects_fy_end IS NOT NULL);

-- Prior Period Items (5950, under expenses), made on first use. A society that already has a ledger of that name
-- (made by hand or by a books import; names are unique per society) gets it as 'Prior Period Items (Sahvaas)'.
CREATE OR REPLACE FUNCTION public.ensure_prior_period_ledger(p_society_id UUID)
RETURNS VOID AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND code = '5950') THEN
        RETURN;
    END IF;
    INSERT INTO accounts (society_id, code, name, type, group_id, is_system)
    VALUES (p_society_id, '5950',
            CASE WHEN EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND lower(name) = 'prior period items')
                 THEN 'Prior Period Items (Sahvaas)' ELSE 'Prior Period Items' END,
            'expense', default_account_group(p_society_id, '5950', 'expense'), true)
    ON CONFLICT DO NOTHING;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.ensure_prior_period_ledger(UUID) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- C2. PROPOSING A PRIOR PERIOD ITEM
-- ============================================================================
-- Whoever may propose an adjustment (committee, CA, Accountant, Manager) proposes it: a locked year it corrects (a
-- 31 March on or before the lock), dated in the first open year (not after today; after an approved books import's
-- cut-off), with Prior Period Items and
-- balance-sheet ledgers only. The committee decides it in decide_adjustment, like a journal.
CREATE OR REPLACE FUNCTION public.propose_prior_period(p_society_id UUID, p_corrects_fy_end DATE, p_entry_date DATE,
                                                       p_reason TEXT, p_lines JSONB)
RETURNS JSONB AS $$
DECLARE
    v_lock DATE;
    v_open_end DATE;
    v_import_as_of DATE;
    v_lines JSONB;
    v_id UUID;
    v_number TEXT;
BEGIN
    IF NOT can_propose_adjustment(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee or the society''s CA can propose adjustments';
    END IF;
    v_lock := books_locked_until(p_society_id);
    IF v_lock IS NULL THEN
        RAISE EXCEPTION 'No year is locked yet — use a normal adjustment';
    END IF;
    IF p_corrects_fy_end IS NULL OR extract(month FROM p_corrects_fy_end) <> 3 OR extract(day FROM p_corrects_fy_end) <> 31
       OR p_corrects_fy_end > v_lock THEN
        RAISE EXCEPTION 'Choose the locked year this corrects';
    END IF;
    v_open_end := fy_end_of(v_lock + 1);
    IF p_entry_date IS NULL OR p_entry_date < v_lock + 1 OR p_entry_date > v_open_end OR p_entry_date > ist_today() THEN
        RAISE EXCEPTION 'Date it in %, the first open year', fy_label_of(v_open_end);
    END IF;
    -- the lock trigger refuses it on or before an approved books import's cut-off: say so now, not at approval
    SELECT b.as_of INTO v_import_as_of FROM book_imports b
    WHERE b.society_id = p_society_id AND b.status = 'approved';
    IF v_import_as_of IS NOT NULL AND p_entry_date <= v_import_as_of THEN
        RAISE EXCEPTION 'The books up to % came from the import: date this entry after %, or correct the imported voucher',
            to_char(v_import_as_of, 'DD Mon YYYY'), to_char(v_import_as_of, 'DD Mon YYYY');
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 5 THEN
        RAISE EXCEPTION 'Explain the adjustment (at least a few words)';
    END IF;
    PERFORM ensure_prior_period_ledger(p_society_id);
    v_lines := validate_adjustment_lines(p_society_id, p_lines);
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) x WHERE x ->> 'code' = '5950')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) x
                  JOIN accounts a ON a.society_id = p_society_id AND a.code = x ->> 'code'
                  WHERE a.code <> '5950' AND a.type NOT IN ('asset', 'liability', 'equity')) THEN
        RAISE EXCEPTION 'A prior period item uses Prior Period Items and balance-sheet ledgers only';
    END IF;

    v_number := 'AP-' || lpad(next_society_number(p_society_id, 'adjustment_proposals', 'proposal_number', 'AP-')::text, 4, '0');
    INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, corrects_fy_end, proposed_by)
    VALUES (p_society_id, v_number, 'prior_period', p_entry_date, trim(p_reason), v_lines, p_corrects_fy_end, auth.uid())
    RETURNING id INTO v_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'adjustment.proposed', 'adjustment_proposal', v_id::text,
            jsonb_build_object('number', v_number, 'kind', 'prior_period', 'lines', v_lines, 'reason', trim(p_reason),
                               'corrects_fy_end', p_corrects_fy_end));
    RETURN jsonb_build_object('id', v_id, 'proposal_number', v_number);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.propose_prior_period(UUID, DATE, DATE, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.propose_prior_period(UUID, DATE, DATE, TEXT, JSONB) TO authenticated;

-- from 014_ca_workspace.sql; + Prior Period Items (5950) is used only by a prior period item
CREATE OR REPLACE FUNCTION public.propose_adjustment(p_society_id UUID, p_entry_date DATE, p_reason TEXT, p_lines JSONB)
RETURNS JSONB AS $$
DECLARE
    v_lines JSONB;
    v_id UUID;
    v_number TEXT;
BEGIN
    IF NOT can_propose_adjustment(p_society_id) THEN
        RAISE EXCEPTION 'Only the committee or the society''s CA can propose adjustments';
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 5 THEN
        RAISE EXCEPTION 'Explain the adjustment (at least a few words)';
    END IF;
    PERFORM check_adjustment_date(p_society_id, p_entry_date);
    IF jsonb_typeof(p_lines) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_lines) x WHERE x ->> 'code' = '5950') THEN
        RAISE EXCEPTION 'Prior Period Items is used only by a prior period adjustment';
    END IF;
    v_lines := validate_adjustment_lines(p_society_id, p_lines);

    v_number := 'AP-' || lpad(next_society_number(p_society_id, 'adjustment_proposals', 'proposal_number', 'AP-')::text, 4, '0');
    INSERT INTO adjustment_proposals (society_id, proposal_number, kind, entry_date, reason, lines, proposed_by)
    VALUES (p_society_id, v_number, 'journal', p_entry_date, trim(p_reason), v_lines, auth.uid())
    RETURNING id INTO v_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'adjustment.proposed', 'adjustment_proposal', v_id::text,
            jsonb_build_object('number', v_number, 'lines', v_lines, 'reason', trim(p_reason)));
    RETURN jsonb_build_object('id', v_id, 'proposal_number', v_number);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- C3. A LOCKED YEAR REFUSES A PRIOR PERIOD ITEM; ITS LABEL WHEN DECIDED
-- ============================================================================
-- from 046_books_import.sql; + adjustment.prior_period is refused, like adjustment.approved, in a locked year and
-- before the import's cut-off (a prior period item waiting when its own year gets locked never posts into it)
CREATE OR REPLACE FUNCTION public.trg_journal_respect_lock()
RETURNS TRIGGER AS $$
DECLARE
    v_lock DATE := books_locked_until(NEW.society_id);
    v_imp RECORD;
    v_moved BOOLEAN := false;
BEGIN
    IF v_lock IS NOT NULL AND NEW.entry_date <= v_lock THEN
        IF NEW.reference_event_type IN ('adjustment.approved', 'adjustment.prior_period', 'opening.balance', 'opening.catchup',
                                        'opening.parties', 'opening_advance.applied', 'depreciation.run',
                                        'import.opening', 'import.voucher', 'import.round_off', 'import.advance_moved',
                                        'import.voucher_reversed', 'import.voucher_corrected', 'import.undone',
                                        'import.asset_netting') THEN
            RAISE EXCEPTION 'The books up to % are locked after audit — date this entry on or after %',
                to_char(v_lock, 'DD Mon YYYY'), to_char(v_lock + 1, 'DD Mon YYYY');
        END IF;
        NEW.narration := NEW.narration || ' [dated ' || to_char(NEW.entry_date, 'DD-Mon-YYYY') || '; that year is locked]';
        NEW.entry_date := v_lock + 1;
        v_moved := true;
    END IF;
    IF coalesce(NEW.reference_event_type, '') NOT LIKE 'import.%' THEN
        SELECT b.status, b.as_of, b.fy_start INTO v_imp FROM book_imports b
        WHERE b.society_id = NEW.society_id AND b.status <> 'undone';   -- uq_book_import_society
        IF v_imp.status = 'approved' AND NEW.entry_date <= v_imp.as_of
           AND NOT (NEW.reference_event_type = 'depreciation.run' AND NEW.entry_date >= v_imp.fy_start) THEN
            IF NEW.reference_event_type IN ('adjustment.approved', 'adjustment.prior_period', 'opening.balance',
                                            'opening.catchup', 'opening.parties', 'opening_advance.applied',
                                            'depreciation.run') THEN
                RAISE EXCEPTION 'The books up to % came from the import: date this entry after %, or correct the imported voucher',
                    to_char(v_imp.as_of, 'DD Mon YYYY'), to_char(v_imp.as_of, 'DD Mon YYYY');
            END IF;
            IF NOT v_moved THEN  -- one the year lock moved already says where it was dated
                NEW.narration := NEW.narration || ' [dated ' || to_char(NEW.entry_date, 'DD-Mon-YYYY') || '; before the import''s cut-off]';
            END IF;
            NEW.entry_date := v_imp.as_of + 1;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_journal_respect_lock() FROM PUBLIC, anon, authenticated;

-- from 052_manager_role.sql; + the label '<AP-no> · Prior period item'
CREATE OR REPLACE FUNCTION public.trg_notify_adjustment_decided()
RETURNS TRIGGER AS $$
DECLARE
    v_label TEXT;
BEGIN
    IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
        v_label := CASE NEW.kind WHEN 'year_lock' THEN 'Lock the books up to ' || to_char(NEW.entry_date, 'DD Mon YYYY')
                                 WHEN 'capitalise' THEN NEW.proposal_number || ' · Book as an asset'
                                 WHEN 'bank_move' THEN NEW.proposal_number || ' · Move to another bank'
                                 WHEN 'prior_period' THEN NEW.proposal_number || ' · Prior period item'
                                 ELSE NEW.proposal_number || ' · Adjustment' END;
        PERFORM notify_maker(NEW.society_id, NEW.proposed_by, 'adjustment_result',
            CASE WHEN NEW.status = 'approved' THEN 'Approved: ' ELSE 'Rejected: ' END || v_label,
            CASE WHEN NEW.status = 'approved' THEN NEW.reason ELSE NEW.decision_note END, 'audit', NEW.id);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_notify_adjustment_decided() FROM PUBLIC, anon, authenticated;

-- from 028_assets_and_banks.sql; + a bill type never points to Prior Period Items (vendor bills would post into it)
CREATE OR REPLACE FUNCTION public.trg_bill_type_ledger()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.society_id IS NOT NULL AND NEW.is_active AND NEW.account_code = '5950' THEN
        RAISE EXCEPTION 'Prior Period Items is only for prior period corrections.';
    END IF;
    IF NEW.society_id IS NOT NULL AND NEW.is_active AND NOT EXISTS (
        SELECT 1 FROM accounts
        WHERE society_id = NEW.society_id AND code = NEW.account_code AND type = 'expense' AND is_active
    ) THEN
        RAISE EXCEPTION 'A bill type can only point to an active expense ledger';
    END IF;
    IF NEW.society_id IS NOT NULL AND NEW.is_active AND NEW.asset_account_code IS NOT NULL
       AND NOT is_asset_ledger(NEW.society_id, NEW.asset_account_code) THEN
        RAISE EXCEPTION 'Choose a fixed-asset ledger for the asset suggestion';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_bill_type_ledger() FROM PUBLIC, anon, authenticated;

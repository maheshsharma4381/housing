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
--      year is locked.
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

-- The signed-in user is the society's Secretary (role secretary or society_admin; not Chairman / Treasurer)
CREATE OR REPLACE FUNCTION public.is_society_secretary(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT EXISTS (
        SELECT 1 FROM society_memberships m
        JOIN societies s ON s.id = m.society_id AND s.is_active = true
        WHERE m.society_id = p_society_id
          AND m.user_id = auth.uid()
          AND m.is_active = true
          AND m.role IN ('secretary', 'society_admin')
    )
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
        'auditor', CASE WHEN cardinality(v_auditors) = 0 THEN NULL
                        ELSE jsonb_build_object('name', (SELECT full_name FROM profiles WHERE id = v_auditors[1])) END,
        'can', jsonb_build_object(
            'keep_books', can_keep_books(p_society_id),
            'let_go', is_society_secretary(p_society_id),
            'mark', CASE WHEN cardinality(v_auditors) > 0 THEN is_society_auditor(p_society_id)
                         ELSE is_society_secretary(p_society_id) END)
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

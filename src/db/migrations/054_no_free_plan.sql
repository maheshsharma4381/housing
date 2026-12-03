-- ============================================================================
-- 054 NO FREE PLAN
--   A. The lapsed state and the one write guard. A society without a paid,
--      current plan and outside its trial is "lapsed" (view-only): its
--      subscription says 'lapsed', or its trial is over and the nightly job
--      has not run yet. society_is_writable() is false for it unless the
--      caller is the platform admin, a system job (cron, migrations, service
--      role) or an exempt function that set sahvaas.plan_guard = 'off' for its
--      transaction. One trigger, a_plan_guard (BEFORE INSERT OR UPDATE),
--      sits on every society table: societies, every table with a society_id
--      (except the platform and log tables) and every table that hangs off one
--      of those through a foreign key (except the "seen" marks). DELETE is not
--      guarded. Features are off while lapsed; reading follows the last plan
--      (society_can_view_feature), so the CA, the auditor and the TDS
--      register still read.
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- A1. THE LAPSED STATUS
-- ============================================================================
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_status_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_check
    CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'lapsed'));
-- a lapsed society keeps is_active = true (it is not suspended, only view-only)
ALTER TABLE societies DROP CONSTRAINT IF EXISTS societies_subscription_status_check;
ALTER TABLE societies ADD CONSTRAINT societies_subscription_status_check
    CHECK (subscription_status IN ('trial', 'active', 'suspended', 'cancelled', 'lapsed'));

-- Lapsed: the subscription says so, or the trial is over and the nightly job has not moved it yet.
-- No subscription row: not lapsed.
CREATE OR REPLACE FUNCTION public.society_is_lapsed(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT coalesce((SELECT s.status = 'lapsed' OR (s.status = 'trial' AND s.trial_ends_on < current_date)
                     FROM subscriptions s WHERE s.society_id = p_society_id), false)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_is_lapsed(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_is_lapsed(UUID) TO authenticated;

-- Writable: the platform admin; a system call (no signed-in user and not a web request: cron, migrations, the
-- service role); an exempt function (plan choice, invoice payment, a society's own creation) that set
-- sahvaas.plan_guard = 'off' for its transaction; or a society that is not lapsed.
-- A web request is told by its JWT role, or, when it has no JWT at all (an anonymous call without a bearer token),
-- by the database role the API switched to: anon or authenticated (SECURITY DEFINER does not change that setting).
CREATE OR REPLACE FUNCTION public.society_is_writable(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT is_platform_admin()
        OR (auth.uid() IS NULL
            AND coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('role', true), ''), 'none')
                NOT IN ('anon', 'authenticated'))
        OR coalesce(current_setting('sahvaas.plan_guard', true), '') = 'off'
        OR NOT society_is_lapsed(p_society_id)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_is_writable(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_is_writable(UUID) TO authenticated;

-- ============================================================================
-- A2. THE GUARD
-- ============================================================================
-- A row of societies (its id) or of a table with society_id
CREATE OR REPLACE FUNCTION public.trg_plan_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_society UUID;
BEGIN
    IF TG_TABLE_NAME = 'societies' THEN
        v_society := NEW.id;
    END IF;
    IF TG_TABLE_NAME <> 'societies' THEN
        v_society := NEW.society_id;
    END IF;
    IF v_society IS NOT NULL AND NOT society_is_writable(v_society) THEN
        RAISE EXCEPTION 'This society''s Sahvaas plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_plan_guard() FROM PUBLIC, anon, authenticated;

-- A row of a table without society_id: the society of its parent row (TG_ARGV[0] the parent table,
-- TG_ARGV[1] the foreign-key column). Security definer, so a parent row the writer cannot see still counts.
CREATE OR REPLACE FUNCTION public.trg_plan_guard_via()
RETURNS TRIGGER AS $$
DECLARE
    v_society UUID;
    v_ref TEXT := to_jsonb(NEW) ->> TG_ARGV[1];
BEGIN
    IF v_ref IS NOT NULL THEN
        EXECUTE format('SELECT society_id FROM %I WHERE id = $1', TG_ARGV[0]) INTO v_society USING v_ref::uuid;
    END IF;
    IF v_society IS NOT NULL AND NOT society_is_writable(v_society) THEN
        RAISE EXCEPTION 'This society''s Sahvaas plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_plan_guard_via() FROM PUBLIC, anon, authenticated;

-- a_plan_guard sorts before every other trigger name, so the plan message comes first (RLS checks run after
-- BEFORE triggers). Every new society table gets it too: tests/db/plan-guard.test.mjs enumerates them.
DO $$
DECLARE
    -- platform and log tables: written by the platform or by the system, never refused because of the plan
    v_exempt_society TEXT[] := ARRAY['audit_logs', 'notifications', 'notification_log', 'access_logs', 'otp_log',
        'setup_events', 'usage_metrics', 'ad_daily_stats', 'subscriptions', 'platform_invoices',
        'society_pricing_overrides', 'support_access_sessions', 'support_sessions'];
    -- "seen" marks written while a resident only reads
    v_exempt_child TEXT[] := ARRAY['notice_reads'];
    r RECORD;
BEGIN
    DROP TRIGGER IF EXISTS a_plan_guard ON public.societies;
    CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE ON public.societies
        FOR EACH ROW EXECUTE FUNCTION public.trg_plan_guard();

    FOR r IN
        SELECT c.relname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND c.relname <> ALL (v_exempt_society)
          AND EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attname = 'society_id' AND a.attnum > 0 AND NOT a.attisdropped)
        ORDER BY c.relname
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS a_plan_guard ON public.%I', r.relname);
        EXECUTE format('CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE ON public.%I '
                       'FOR EACH ROW EXECUTE FUNCTION public.trg_plan_guard()', r.relname);
    END LOOP;

    -- tables without society_id: through their first foreign key (by constraint name) to a guarded society table
    FOR r IN
        SELECT DISTINCT ON (c.relname) c.relname AS child, p.relname AS parent, a.attname AS col
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_class p ON p.oid = con.confrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        JOIN pg_attribute pa ON pa.attrelid = con.confrelid AND pa.attnum = con.confkey[1]
        WHERE con.contype = 'f' AND n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND array_length(con.conkey, 1) = 1 AND pa.attname = 'id'
          AND c.relname <> ALL (v_exempt_child)
          AND NOT EXISTS (SELECT 1 FROM pg_attribute x
                          WHERE x.attrelid = c.oid AND x.attname = 'society_id' AND x.attnum > 0 AND NOT x.attisdropped)
          AND p.relname <> ALL (v_exempt_society)
          AND EXISTS (SELECT 1 FROM pg_attribute x
                      WHERE x.attrelid = p.oid AND x.attname = 'society_id' AND x.attnum > 0 AND NOT x.attisdropped)
        ORDER BY c.relname, con.conname
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS a_plan_guard ON public.%I', r.child);
        EXECUTE format('CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE ON public.%I '
                       'FOR EACH ROW EXECUTE FUNCTION public.trg_plan_guard_via(%L, %L)', r.child, r.parent, r.col);
    END LOOP;
END
$$;

-- ============================================================================
-- A3. FEATURES ARE OFF WHILE LAPSED; READING FOLLOWS THE LAST PLAN
-- ============================================================================
-- from 015_saas_billing.sql; + nothing while lapsed
CREATE OR REPLACE FUNCTION public.society_has_feature(p_society_id UUID, p_key TEXT)
RETURNS BOOLEAN AS $$
    SELECT NOT society_is_lapsed(p_society_id) AND (society_in_trial(p_society_id) OR coalesce((
        SELECT p_key = ANY(p.feature_keys) FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.society_id = p_society_id
    ), false))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
GRANT EXECUTE ON FUNCTION public.society_has_feature(UUID, TEXT) TO authenticated;

-- Reading: the feature now, or (lapsed) the last plan's features without the Manager (a lapsed trial = Pro).
-- Writing in a lapsed society is stopped by the guard.
CREATE OR REPLACE FUNCTION public.society_can_view_feature(p_society_id UUID, p_key TEXT)
RETURNS BOOLEAN AS $$
    SELECT society_has_feature(p_society_id, p_key)
        OR (society_is_lapsed(p_society_id) AND p_key <> 'manager' AND coalesce((
            SELECT p_key = ANY(p.feature_keys) FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
            WHERE s.society_id = p_society_id
        ), false))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_can_view_feature(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_can_view_feature(UUID, TEXT) TO authenticated;

-- from 015_saas_billing.sql; + a lapsed society's CA still reads (the last plan had the CA portal)
CREATE OR REPLACE FUNCTION public.has_professional_permission(target_society_id UUID, required_permission TEXT)
RETURNS BOOLEAN AS $$
BEGIN
  RETURN society_can_view_feature(target_society_id, 'ca_portal') AND EXISTS (
    SELECT 1 FROM society_professional_access spa
    JOIN societies s ON s.id = spa.society_id AND s.is_active = true
    WHERE spa.society_id = target_society_id
      AND spa.professional_user_id = auth.uid()
      AND spa.status = 'active'
      AND (spa.expires_at IS NULL OR spa.expires_at > now())
      AND spa.permissions ? required_permission
  );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
GRANT EXECUTE ON FUNCTION public.has_professional_permission(UUID, TEXT) TO authenticated;

-- from 053_year_close.sql; + a lapsed society's auditor still reads the year-close records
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
      AND society_can_view_feature(p_society_id, 'ca_portal')
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_auditor_ids(UUID) FROM PUBLIC, anon, authenticated;

-- from 051_tds_and_audit_trail.sql; + a lapsed society reads the TDS register its last plan had
CREATE OR REPLACE FUNCTION public.tds_register(p_society_id UUID, p_from DATE, p_to DATE)
RETURNS TABLE (paid_on DATE, reference TEXT, expense_number TEXT, vendor TEXT, pan TEXT, entity TEXT,
               section TEXT, rate NUMERIC, taxable NUMERIC, amount_paid NUMERIC, tds NUMERIC) AS $$
BEGIN
    IF NOT (can_view_expenses(p_society_id) OR can_view_financials(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s expenses';
    END IF;
    IF NOT society_can_view_feature(p_society_id, 'tds_register') THEN
        PERFORM require_feature(p_society_id, 'tds_register', 'The TDS register');
    END IF;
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
-- A4. FILES: A LAPSED SOCIETY'S FOLDERS TAKE NO NEW OR CHANGED FILES
-- ============================================================================
-- The buckets whose first folder is the society (society-files/<society>/…, staff-files/<society>/…,
-- request-files/<society>/…). Restrictive: on top of each bucket's own upload rules. Deleting is not guarded.
DROP POLICY IF EXISTS "society folders: plan guard (insert)" ON storage.objects;
DROP POLICY IF EXISTS "society folders: plan guard (update)" ON storage.objects;
CREATE POLICY "society folders: plan guard (insert)" ON storage.objects
    AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (
        bucket_id IS DISTINCT FROM 'society-files' AND bucket_id IS DISTINCT FROM 'staff-files'
        AND bucket_id IS DISTINCT FROM 'request-files'
        OR public.society_is_writable(public.storage_society_id(name))
    );
CREATE POLICY "society folders: plan guard (update)" ON storage.objects
    AS RESTRICTIVE FOR UPDATE TO authenticated
    USING (
        bucket_id IS DISTINCT FROM 'society-files' AND bucket_id IS DISTINCT FROM 'staff-files'
        AND bucket_id IS DISTINCT FROM 'request-files'
        OR public.society_is_writable(public.storage_society_id(name))
    )
    WITH CHECK (
        bucket_id IS DISTINCT FROM 'society-files' AND bucket_id IS DISTINCT FROM 'staff-files'
        AND bucket_id IS DISTINCT FROM 'request-files'
        OR public.society_is_writable(public.storage_society_id(name))
    );

-- ============================================================================
-- A5. THE YEAR-END CHECKLIST READS THE LAST PLAN'S BANK MATCH
-- ============================================================================
-- from 053_year_close.sql; + the Bank item follows society_can_view_feature (a lapsed Pro society's auditor sees the
-- statement lines, as before it lapsed). set_bank_reconciled (a write) keeps society_has_feature.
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
    IF society_can_view_feature(p_society_id, 'bank_match') AND v_lines > 0 THEN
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

-- from 053_year_close.sql; + statement_match follows society_can_view_feature (as year_end_items)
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
            'statement_match', society_can_view_feature(p_society_id, 'bank_match') AND v_lines > 0,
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

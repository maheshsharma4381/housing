-- ============================================================================
-- 054 NO FREE PLAN
--   A. The lapsed state and the one write guard. A society without a paid,
--      current plan and outside its trial is "lapsed" (view-only): its
--      subscription says 'lapsed', or its trial is over and the nightly job
--      has not run yet. society_is_writable() is false for it unless the
--      caller is the platform admin, a system job (cron, migrations, service
--      role) or an exempt function that set sahvaas.plan_guard = 'off' for its
--      transaction. One trigger, a_plan_guard (BEFORE INSERT OR UPDATE OR
--      DELETE), sits on every society table: societies, every table with a
--      society_id (except the platform and log tables) and every table that
--      hangs off one of those through a foreign key (except the "seen" marks).
--      View-only means nothing changes, deleting included (ruling N2); the
--      platform admin still deletes (a whole society too: its cascades pass).
--      Features are off while lapsed; reading follows the last plan
--      (society_can_view_feature), so the CA, the auditor and the TDS
--      register still read.
--   B. No Free plan: the trial (trial_days, 0 = none), then view-only until a
--      plan is paid; an unpaid renewal is view-only after its grace. Free
--      cannot be chosen (the row stays, inactive); Free societies get a fresh
--      trial; paying (also through the gateway webhook) opens writes at once.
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
-- A row of societies (its id) or of a table with society_id; the old row when it is deleted
CREATE OR REPLACE FUNCTION public.trg_plan_guard()
RETURNS TRIGGER AS $$
DECLARE
    v_society UUID;
BEGIN
    IF TG_TABLE_NAME = 'societies' THEN
        IF TG_OP = 'DELETE' THEN
            v_society := OLD.id;
        ELSE
            v_society := NEW.id;
        END IF;
    END IF;
    IF TG_TABLE_NAME <> 'societies' THEN
        IF TG_OP = 'DELETE' THEN
            v_society := OLD.society_id;
        ELSE
            v_society := NEW.society_id;
        END IF;
    END IF;
    IF v_society IS NOT NULL AND NOT society_is_writable(v_society) THEN
        RAISE EXCEPTION 'This society''s Sahvaas plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_plan_guard() FROM PUBLIC, anon, authenticated;

-- A row of a table without society_id: the society of its parent row (TG_ARGV[0] the parent table,
-- TG_ARGV[1] the foreign-key column). Security definer, so a parent row the writer cannot see still counts. A row
-- deleted together with its parent (a cascade) finds no parent and passes: the parent's own delete was checked.
CREATE OR REPLACE FUNCTION public.trg_plan_guard_via()
RETURNS TRIGGER AS $$
DECLARE
    v_society UUID;
    v_ref TEXT := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END ->> TG_ARGV[1];
BEGIN
    IF v_ref IS NOT NULL THEN
        EXECUTE format('SELECT society_id FROM %I WHERE id = $1', TG_ARGV[0]) INTO v_society USING v_ref::uuid;
    END IF;
    IF v_society IS NOT NULL AND NOT society_is_writable(v_society) THEN
        RAISE EXCEPTION 'This society''s Sahvaas plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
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
    CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON public.societies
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
        EXECUTE format('CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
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
        EXECUTE format('CREATE TRIGGER a_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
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
-- A4. FILES: A LAPSED SOCIETY'S FOLDERS TAKE NO NEW, CHANGED OR DELETED FILES
-- ============================================================================
-- The buckets whose first folder is the society (society-files/<society>/…, staff-files/<society>/…,
-- request-files/<society>/…). Restrictive: on top of each bucket's own upload and delete rules (ruling N2: a delete
-- in a lapsed society's folder finds no file).
DROP POLICY IF EXISTS "society folders: plan guard (insert)" ON storage.objects;
DROP POLICY IF EXISTS "society folders: plan guard (update)" ON storage.objects;
DROP POLICY IF EXISTS "society folders: plan guard (delete)" ON storage.objects;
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
CREATE POLICY "society folders: plan guard (delete)" ON storage.objects
    AS RESTRICTIVE FOR DELETE TO authenticated USING (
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

-- ============================================================================
-- B. TRIAL, LAPSE, CHOOSE AND PAY — NO FREE PLAN
--   A new society gets the trial (trial_days; 0 = it starts view-only). When the trial, or a paid period and its
--   grace, ends unpaid, the subscription becomes 'lapsed' (plan and period kept) instead of moving to Free. Choosing
--   a plan and paying for it opens the society again at once. The Free row stays, inactive, for history.
--   The exempt functions (a society's own creation, invoice payment) set sahvaas.plan_guard = 'off' and put the
--   previous value back before they return, so the flag never reaches the rest of the transaction.
-- ============================================================================

-- ============================================================================
-- B1. PLANS
-- ============================================================================
UPDATE subscription_plans SET is_active = false WHERE tier_code = 'free';
UPDATE subscription_plans SET
    features_included = '["Billing & UPI collection","Receipts","Notices & tickets","Double-entry books","CA & auditor portal","Asset register & depreciation","Manager login (staff or agency)"]'::jsonb,
    description = 'Everything to run the society, including the CA portal.'
WHERE tier_code = 'basic';

-- ============================================================================
-- B2. EXISTING FREE SOCIETIES: A FRESH TRIAL FROM TODAY
-- ============================================================================
-- A migration is a system call (never refused by the guard). Suspended / cancelled societies keep that status.
DO $$
DECLARE
    v_days INT := coalesce(billing_setting('trial_days')::int, 30);
    v_free UUID := plan_id_of('free');
BEGIN
    UPDATE subscriptions SET next_plan_id = NULL, updated_at = timezone('utc'::text, now()) WHERE next_plan_id = v_free;

    UPDATE societies SET subscription_status = CASE WHEN v_days > 0 THEN 'trial' ELSE 'lapsed' END,
                         updated_at = timezone('utc'::text, now())
    WHERE subscription_status IN ('trial', 'active', 'lapsed')
      AND id IN (SELECT society_id FROM subscriptions WHERE plan_id = v_free);

    IF v_days > 0 THEN
        UPDATE subscriptions
        SET plan_id = plan_id_of('pro'), status = 'trial', current_period_start = current_date,
            trial_ends_on = current_date + v_days - 1, current_period_end = current_date + v_days - 1,
            next_plan_id = NULL, updated_at = timezone('utc'::text, now())
        WHERE plan_id = v_free;
    ELSE
        UPDATE subscriptions
        SET plan_id = plan_id_of('pro'), status = 'lapsed', current_period_start = current_date,
            trial_ends_on = current_date - 1, current_period_end = NULL,
            next_plan_id = NULL, updated_at = timezone('utc'::text, now())
        WHERE plan_id = v_free;
    END IF;
END
$$;

-- ============================================================================
-- B3. THE TRIAL; A SOCIETY'S OWN CREATION IS NEVER REFUSED
-- ============================================================================
-- from 015_saas_billing.sql; + trial_days <= 0: the society starts view-only
CREATE OR REPLACE FUNCTION public.start_trial(p_society_id UUID)
RETURNS VOID AS $$
DECLARE
    v_days INT := coalesce(billing_setting('trial_days')::int, 30);
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    IF v_days > 0 THEN
        INSERT INTO subscriptions (society_id, plan_id, billing_term, status, current_period_start, current_period_end, trial_ends_on, unit_count)
        VALUES (p_society_id, plan_id_of('pro'), 'annual', 'trial', current_date, current_date + v_days - 1, current_date + v_days - 1, 0)
        ON CONFLICT (society_id) DO NOTHING;
        RETURN;
    END IF;

    INSERT INTO subscriptions (society_id, plan_id, billing_term, status, current_period_start, current_period_end, trial_ends_on, unit_count)
    VALUES (p_society_id, plan_id_of('pro'), 'annual', 'lapsed', current_date, NULL, current_date - 1, 0)
    ON CONFLICT (society_id) DO NOTHING;
    IF FOUND THEN
        -- the society is lapsed from this row on: its own status mirror is not refused
        PERFORM set_config('sahvaas.plan_guard', 'off', true);
        UPDATE societies SET subscription_status = 'lapsed', updated_at = timezone('utc'::text, now())
        WHERE id = p_society_id AND subscription_status IN ('trial', 'active');
        PERFORM set_config('sahvaas.plan_guard', v_guard, true);
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.start_trial(UUID) FROM PUBLIC, anon, authenticated;

-- from 015_saas_billing.sql; + the guard is off for the rest of the society's creation (membership, settings,
-- accounts): with trial_days = 0 the society is view-only from its first row.
-- NOTE: this trigger turns sahvaas.plan_guard off and does NOT put it back: the flag stays off for the rest of the
-- transaction. That is safe only because a society row is inserted by create_society (which puts the previous value
-- back before it returns) or by the platform admin / a system call (never refused by the guard anyway). Any new way
-- of inserting a society must put the flag back the same way.
CREATE OR REPLACE FUNCTION public.trg_society_start_trial()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    PERFORM start_trial(NEW.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_society_start_trial() FROM PUBLIC, anon, authenticated;

-- from 013_accounting.sql; + this top-up runs at commit, after create_society has put the guard back; it is part of
-- the society's creation, so it is exempt too
CREATE OR REPLACE FUNCTION public.trg_society_default_accounts()
RETURNS TRIGGER AS $$
DECLARE
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    IF EXISTS (SELECT 1 FROM societies WHERE id = NEW.id) THEN
        PERFORM set_config('sahvaas.plan_guard', 'off', true);
        PERFORM ensure_default_accounts(NEW.id);
        PERFORM set_config('sahvaas.plan_guard', v_guard, true);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.trg_society_default_accounts() FROM PUBLIC, anon, authenticated;

-- from 034_setup.sql; + puts the guard back after the society's own rows (trg_society_start_trial turned it off)
CREATE OR REPLACE FUNCTION public.create_society(
    p_name TEXT,
    p_address_line1 TEXT,
    p_city TEXT,
    p_state TEXT,
    p_pincode TEXT,
    p_contact_email TEXT,
    p_contact_phone TEXT,
    p_registration_number TEXT DEFAULT NULL,
    p_address_line2 TEXT DEFAULT NULL,
    p_creator_role TEXT DEFAULT 'secretary'
)
RETURNS UUID AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_society_id UUID;
    v_slug TEXT;
    v_recent INT;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'You must be signed in to register a society';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = v_uid) THEN
        RAISE EXCEPTION 'Profile not found for current user';
    END IF;
    IF length(trim(coalesce(p_name, ''))) < 3 THEN
        RAISE EXCEPTION 'Society name must be at least 3 characters';
    END IF;
    IF coalesce(p_pincode, '') !~ '^[0-9]{6}$' THEN
        RAISE EXCEPTION 'Pincode must be 6 digits';
    END IF;
    -- The short form (034): address and contact details come later, in the Society profile
    IF length(trim(coalesce(p_city, ''))) = 0 OR length(trim(coalesce(p_state, ''))) = 0 THEN
        RAISE EXCEPTION 'City and state are required';
    END IF;
    IF length(trim(coalesce(p_contact_email, ''))) > 0 AND p_contact_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
        RAISE EXCEPTION 'A valid contact email is required';
    END IF;
    IF length(trim(coalesce(p_contact_phone, ''))) > 0 AND length(regexp_replace(p_contact_phone, '[^0-9]', '', 'g')) < 10 THEN
        RAISE EXCEPTION 'A valid 10-digit contact phone is required';
    END IF;
    IF p_creator_role NOT IN ('society_admin', 'secretary', 'chairman', 'treasurer') THEN
        RAISE EXCEPTION 'Creator role must be secretary, chairman, treasurer or society_admin';
    END IF;

    -- Basic abuse guard: max 3 new societies per user per day
    SELECT count(*) INTO v_recent
    FROM society_memberships
    WHERE user_id = v_uid AND created_at > now() - interval '1 day'
      AND role IN ('society_admin', 'secretary', 'chairman', 'treasurer')
      AND unit_id IS NULL;
    IF v_recent >= 3 AND NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Too many societies created today. Please contact support.';
    END IF;

    v_slug := trim(BOTH '-' FROM left(lower(regexp_replace(trim(p_name), '[^a-zA-Z0-9]+', '-', 'g')), 80));
    IF v_slug = '' THEN
        v_slug := 'society';
    END IF;
    IF EXISTS (SELECT 1 FROM societies WHERE slug = v_slug) THEN
        v_slug := v_slug || '-' || substr(md5(random()::text), 1, 6);
    END IF;

    INSERT INTO societies (
        name, slug, registration_number, address_line1, address_line2,
        city, state, pincode, contact_email, contact_phone
    ) VALUES (
        trim(p_name), v_slug, nullif(trim(p_registration_number), ''), trim(coalesce(p_address_line1, '')), nullif(trim(p_address_line2), ''),
        trim(p_city), trim(p_state), p_pincode, lower(trim(coalesce(p_contact_email, ''))), trim(coalesce(p_contact_phone, ''))
    )
    RETURNING id INTO v_society_id;

    INSERT INTO society_settings (society_id) VALUES (v_society_id);

    INSERT INTO society_memberships (society_id, user_id, role, is_primary_contact)
    VALUES (v_society_id, v_uid, p_creator_role, true);

    -- Default chart of accounts (used by the ledger engine in a later phase)
    INSERT INTO accounts (society_id, code, name, type, is_system) VALUES
        (v_society_id, '1000', 'Bank Accounts',               'asset',     true),
        (v_society_id, '1100', 'Cash in Hand',                'asset',     true),
        (v_society_id, '1200', 'Members Receivable',          'asset',     true),
        (v_society_id, '2000', 'Sundry Creditors',            'liability', true),
        (v_society_id, '2100', 'GST Payable',                 'liability', true),
        (v_society_id, '2200', 'TDS Payable',                 'liability', true),
        (v_society_id, '2300', 'Advance Maintenance Received','liability', true),
        (v_society_id, '3000', 'Sinking Fund',                'equity',    true),
        (v_society_id, '3100', 'Repair & Maintenance Fund',   'equity',    true),
        (v_society_id, '3200', 'General Reserve',             'equity',    true),
        (v_society_id, '4000', 'Maintenance Charges',         'income',    true),
        (v_society_id, '4100', 'Interest on Late Payment',    'income',    true),
        (v_society_id, '4200', 'Other Income',                'income',    true),
        (v_society_id, '5000', 'Repairs & Maintenance',       'expense',   true),
        (v_society_id, '5100', 'Security Charges',            'expense',   true),
        (v_society_id, '5200', 'Housekeeping',                'expense',   true),
        (v_society_id, '5300', 'Electricity (Common Areas)',  'expense',   true),
        (v_society_id, '5400', 'Water Charges',               'expense',   true),
        (v_society_id, '5900', 'Other Expenses',              'expense',   true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_society_id, v_uid, 'society.created', 'society', v_society_id::text,
            jsonb_build_object('name', trim(p_name), 'slug', v_slug));
    INSERT INTO setup_events (society_id, step, user_id) VALUES (v_society_id, 'society', v_uid) ON CONFLICT DO NOTHING;

    PERFORM set_config('sahvaas.plan_guard', v_guard, true);
    RETURN v_society_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.create_society(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_society(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- B4. CHOOSING A PLAN
-- ============================================================================
-- from 052_manager_role.sql; - the Free branch (a plan without a price is refused); + a lapsed society: its unpaid
-- renewal is voided with the new / upgrade invoices, and the plan it chooses (even the one it had) starts today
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
    v_lapsed BOOLEAN;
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
    IF v_new.monthly_rate_per_unit_inr = 0 THEN
        RAISE EXCEPTION 'Choose Basic or Pro';
    END IF;
    PERFORM start_trial(p_society_id);
    SELECT * INTO v_sub FROM subscriptions WHERE society_id = p_society_id FOR UPDATE;
    SELECT * INTO v_cur FROM subscription_plans WHERE id = v_sub.plan_id;

    v_lapsed := society_is_lapsed(p_society_id);
    v_in_trial := NOT v_lapsed AND v_sub.trial_ends_on >= current_date
                  AND (v_sub.status = 'trial' OR v_sub.current_period_start > current_date);
    v_paid_period := NOT v_lapsed AND NOT v_in_trial AND v_sub.status IN ('active', 'past_due')
                     AND v_cur.monthly_rate_per_unit_inr > 0 AND v_sub.current_period_end >= current_date;

    -- A new choice replaces any unpaid new / upgrade invoice; in a lapsed society, the unpaid renewal too
    UPDATE platform_invoices SET status = 'void'
    WHERE society_id = p_society_id AND status = 'issued'
      AND (kind IN ('new', 'upgrade') OR (v_lapsed AND kind = 'renewal'));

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
REVOKE ALL ON FUNCTION public.choose_plan(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.choose_plan(UUID, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- B5. PAYING: THE SOCIETY OPENS AT ONCE
-- ============================================================================
-- The society's unpaid plan invoices (new, renewal, upgrade), except p_keep, are cancelled when a plan is paid or
-- given: none of them can be paid afterwards (paying an old renewal would roll the period back).
CREATE OR REPLACE FUNCTION public.void_open_plan_invoices(p_society_id UUID, p_keep UUID DEFAULT NULL)
RETURNS INT AS $$
DECLARE
    v_n INT;
BEGIN
    UPDATE platform_invoices SET status = 'void'
    WHERE society_id = p_society_id AND status = 'issued' AND kind IN ('new', 'renewal', 'upgrade')
      AND id IS DISTINCT FROM p_keep;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.void_open_plan_invoices(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- from 015_saas_billing.sql; + exempt from the guard (the society's status mirror and its Sahvaas draft bill),
-- also from the gateway webhook (no user); a lapsed society becomes active; a cancelled (void) invoice is never paid:
-- a gateway payment that lands on one is kept on the invoice for the platform admin and changes nothing else; paying a
-- new or renewal invoice cancels the society's other unpaid plan invoices
CREATE OR REPLACE FUNCTION public.apply_platform_invoice_payment(
    p_invoice_id UUID, p_method TEXT, p_reference TEXT, p_paid_on DATE, p_gateway_payment_id TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_inv platform_invoices%ROWTYPE;
    v_vendor UUID;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    SELECT * INTO v_inv FROM platform_invoices WHERE id = p_invoice_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice not found';
    END IF;
    IF v_inv.status = 'paid' THEN
        PERFORM set_config('sahvaas.plan_guard', v_guard, true);
        RETURN jsonb_build_object('status', 'paid', 'already', true);
    END IF;
    IF v_inv.status = 'void' THEN
        IF p_gateway_payment_id IS NULL THEN
            RAISE EXCEPTION 'This invoice was cancelled.';
        END IF;
        -- the money has moved: keep it on record (Billing & Plans shows it) for the platform admin to refund or apply
        UPDATE platform_invoices
        SET paid_on = coalesce(p_paid_on, current_date), payment_method = p_method,
            payment_reference = nullif(trim(coalesce(p_reference, '')), ''), gateway_payment_id = p_gateway_payment_id
        WHERE id = p_invoice_id;
        RAISE WARNING 'Gateway payment % landed on cancelled invoice % (society %): refund or apply it',
            p_gateway_payment_id, v_inv.invoice_number, v_inv.society_id;
        PERFORM set_config('sahvaas.plan_guard', v_guard, true);
        RETURN jsonb_build_object('status', 'void', 'already', false, 'invoice_number', v_inv.invoice_number,
            'message', 'This invoice was cancelled. Your payment is recorded; Sahvaas will refund or adjust it.');
    END IF;

    UPDATE platform_invoices
    SET status = 'paid', paid_on = coalesce(p_paid_on, current_date), payment_method = p_method,
        payment_reference = nullif(trim(coalesce(p_reference, '')), ''), gateway_payment_id = p_gateway_payment_id
    WHERE id = p_invoice_id;

    IF v_inv.kind = 'upgrade' THEN
        UPDATE subscriptions SET plan_id = v_inv.plan_id, next_plan_id = NULL, updated_at = timezone('utc'::text, now())
        WHERE society_id = v_inv.society_id;
    ELSE
        UPDATE subscriptions
        SET plan_id = v_inv.plan_id, billing_term = v_inv.billing_term, status = 'active',
            current_period_start = v_inv.period_start, current_period_end = v_inv.period_end,
            next_plan_id = NULL, unit_count = v_inv.billable_units, updated_at = timezone('utc'::text, now())
        WHERE society_id = v_inv.society_id;
    END IF;
    -- a plan period is paid: the other unpaid plan invoices (an old renewal, a replaced choice) are cancelled
    IF v_inv.kind IN ('new', 'renewal') THEN
        PERFORM void_open_plan_invoices(v_inv.society_id, p_invoice_id);
    END IF;
    -- (an old upgrade invoice paid after the society lapsed changes the plan, not the lapse)
    UPDATE societies SET subscription_status = 'active', updated_at = timezone('utc'::text, now())
    WHERE id = v_inv.society_id AND subscription_status IN ('trial', 'lapsed') AND NOT society_is_lapsed(v_inv.society_id);

    -- The society pays Sahvaas from its own funds: a draft bill for the committee to approve
    SELECT id INTO v_vendor FROM vendors WHERE society_id = v_inv.society_id AND lower(name) = lower(v_inv.seller ->> 'name') LIMIT 1;
    IF v_vendor IS NULL THEN
        INSERT INTO vendors (society_id, name, phone, gstin, category)
        VALUES (v_inv.society_id, coalesce(v_inv.seller ->> 'name', 'Sahvaas'), coalesce(billing_setting('seller_phone'), '0000000000'),
                nullif(v_inv.seller ->> 'gstin', ''), 'other')
        RETURNING id INTO v_vendor;
    END IF;
    INSERT INTO expenses (society_id, vendor_id, category, title, invoice_number, invoice_date, subtotal, gst_amount, tds_amount, status)
    VALUES (v_inv.society_id, v_vendor, 'software',
            'Sahvaas ' || initcap(v_inv.plan_code) || ' plan · ' || to_char(v_inv.period_start, 'DD Mon YYYY') || ' – ' || to_char(v_inv.period_end, 'DD Mon YYYY'),
            v_inv.invoice_number, v_inv.issued_on, v_inv.taxable, v_inv.gst_amount, 0, 'pending_approval');

    -- Gateway webhooks have no user; the invoice itself records method and payment id
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    SELECT v_inv.society_id, auth.uid(), 'billing.invoice_paid', 'platform_invoice', p_invoice_id::text,
           jsonb_build_object('number', v_inv.invoice_number, 'total', v_inv.total, 'method', p_method, 'reference', p_reference)
    WHERE auth.uid() IS NOT NULL;
    PERFORM set_config('sahvaas.plan_guard', v_guard, true);
    RETURN jsonb_build_object('status', 'paid', 'already', false, 'invoice_number', v_inv.invoice_number);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.apply_platform_invoice_payment(UUID, TEXT, TEXT, DATE, TEXT) FROM PUBLIC, anon, authenticated;

-- from 015_saas_billing.sql; + the same payment again answers with the invoice's status (a cancelled invoice stays void)
CREATE OR REPLACE FUNCTION public.gateway_record_payment(
    p_secret TEXT, p_invoice_id UUID, p_order_id TEXT, p_payment_id TEXT, p_amount_paise BIGINT
)
RETURNS JSONB AS $$
DECLARE
    v_hash TEXT;
    v_inv platform_invoices%ROWTYPE;
BEGIN
    SELECT value_sha256 INTO v_hash FROM platform_secrets WHERE key = 'gateway';
    IF v_hash IS NULL OR sha256_hex(coalesce(p_secret, '')) <> v_hash THEN
        RAISE EXCEPTION 'Not authorised';
    END IF;
    SELECT * INTO v_inv FROM platform_invoices WHERE id = p_invoice_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice not found';
    END IF;
    IF v_inv.gateway_payment_id = p_payment_id THEN
        RETURN jsonb_build_object('status', v_inv.status, 'already', true);
    END IF;
    IF v_inv.gateway_order_id IS NOT NULL AND v_inv.gateway_order_id <> p_order_id THEN
        RAISE EXCEPTION 'Order does not match this invoice';
    END IF;
    IF p_amount_paise <> round(v_inv.total * 100) THEN
        RAISE EXCEPTION 'Amount % paise does not match invoice total', p_amount_paise;
    END IF;
    RETURN apply_platform_invoice_payment(p_invoice_id, 'gateway', p_payment_id, current_date, p_payment_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.gateway_record_payment(TEXT, UUID, TEXT, TEXT, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gateway_record_payment(TEXT, UUID, TEXT, TEXT, BIGINT) TO anon, authenticated;

-- ============================================================================
-- B6. THE DAILY LIFECYCLE: VIEW-ONLY INSTEAD OF FREE
-- ============================================================================
-- from 015_saas_billing.sql; a) trial over -> lapsed (the plan is kept); the scheduled switch to Free is gone;
-- d) renewal unpaid `downgrade_days` after its invoice -> lapsed (plan and period kept)
CREATE OR REPLACE FUNCTION public.run_subscription_lifecycle(p_today DATE DEFAULT current_date)
RETURNS JSONB AS $$
DECLARE
    r RECORD;
    v_renew_before INT := coalesce(billing_setting('renew_days_before')::int, 15);
    v_downgrade_days INT := coalesce(billing_setting('downgrade_days')::int, 30);
    v_trials INT := 0;
    v_renewals INT := 0;
    v_grace INT := 0;
    v_lapsed INT := 0;
    v_quote JSONB;
    v_start DATE;
BEGIN
    IF auth.uid() IS NOT NULL AND NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Platform admin only';
    END IF;

    -- a) Trial over without a paid plan -> view-only
    FOR r IN SELECT * FROM subscriptions WHERE status = 'trial' AND trial_ends_on < p_today LOOP
        UPDATE subscriptions SET status = 'lapsed', updated_at = timezone('utc'::text, now())
        WHERE society_id = r.society_id;
        UPDATE societies SET subscription_status = 'lapsed', updated_at = timezone('utc'::text, now())
        WHERE id = r.society_id AND subscription_status IN ('trial', 'active');
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id)
        SELECT r.society_id, auth.uid(), 'billing.trial_ended', 'society', r.society_id::text WHERE auth.uid() IS NOT NULL;
        v_trials := v_trials + 1;
    END LOOP;

    -- c) Renewal invoice `renew_days_before` days before a paid period ends
    FOR r IN
        SELECT s.*, coalesce(np.tier_code, p.tier_code) AS renew_code
        FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        LEFT JOIN subscription_plans np ON np.id = s.next_plan_id
        WHERE s.status IN ('active', 'past_due') AND s.auto_renew AND p.monthly_rate_per_unit_inr > 0
          AND s.current_period_end IS NOT NULL AND s.current_period_end - p_today <= v_renew_before
          AND coalesce(np.monthly_rate_per_unit_inr, 1) > 0
          AND NOT EXISTS (SELECT 1 FROM platform_invoices i WHERE i.society_id = s.society_id AND i.status IN ('issued', 'paid')
                          AND i.kind IN ('new', 'renewal') AND i.period_start = s.current_period_end + 1)
    LOOP
        v_quote := subscription_quote(r.society_id, r.renew_code, r.billing_term) - 'free_months';
        v_start := r.current_period_end + 1;
        PERFORM create_platform_invoice(r.society_id, v_quote, 'renewal', v_start,
            (v_start + make_interval(months => CASE WHEN r.billing_term = 'annual' THEN 12 ELSE 1 END) - interval '1 day')::date, p_today);
        v_renewals := v_renewals + 1;
    END LOOP;

    -- d) Period over and renewal unpaid: grace (past_due), then view-only after `downgrade_days` from the invoice
    FOR r IN
        SELECT s.society_id, s.status, i.issued_on
        FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        JOIN platform_invoices i ON i.society_id = s.society_id AND i.status = 'issued' AND i.kind = 'renewal'
                                 AND i.period_start = s.current_period_end + 1
        WHERE p.monthly_rate_per_unit_inr > 0 AND s.current_period_end < p_today AND s.status <> 'lapsed'
    LOOP
        IF p_today > r.issued_on + v_downgrade_days THEN
            UPDATE subscriptions SET status = 'lapsed', updated_at = timezone('utc'::text, now())
            WHERE society_id = r.society_id;
            UPDATE societies SET subscription_status = 'lapsed', updated_at = timezone('utc'::text, now())
            WHERE id = r.society_id AND subscription_status IN ('trial', 'active');
            INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id)
            SELECT r.society_id, auth.uid(), 'billing.lapsed', 'society', r.society_id::text WHERE auth.uid() IS NOT NULL;
            v_lapsed := v_lapsed + 1;
        ELSIF r.status <> 'past_due' THEN
            UPDATE subscriptions SET status = 'past_due', updated_at = timezone('utc'::text, now()) WHERE society_id = r.society_id;
            v_grace := v_grace + 1;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('trials_ended', v_trials, 'renewal_invoices', v_renewals, 'in_grace', v_grace, 'lapsed', v_lapsed);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.run_subscription_lifecycle(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.run_subscription_lifecycle(DATE) TO authenticated;

-- ============================================================================
-- B7. THE PLAN SUMMARY
-- ============================================================================
-- from 052_manager_role.sql; + lapsed: 'Plan ended', the last plan's features to read (without the Manager), no ads;
-- the trial is called 'Trial'; open_invoice.moves_to_free_on is now view_only_on: the day the unpaid renewal of the
-- current period makes the society view-only (as run_subscription_lifecycle counts it), whichever invoice is newest;
-- null when no such renewal is open
CREATE OR REPLACE FUNCTION public.society_plan(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_sub subscriptions%ROWTYPE;
    v_plan subscription_plans%ROWTYPE;
    v_next TEXT;
    v_trial BOOLEAN;
    v_lapsed BOOLEAN;
    v_inv platform_invoices%ROWTYPE;
    v_view_only DATE;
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
    v_lapsed := society_is_lapsed(p_society_id);
    v_trial := NOT v_lapsed AND society_in_trial(p_society_id);
    SELECT * INTO v_inv FROM platform_invoices WHERE society_id = p_society_id AND status = 'issued' ORDER BY issued_on DESC LIMIT 1;
    SELECT i.issued_on + coalesce(billing_setting('downgrade_days')::int, 30) + 1 INTO v_view_only
    FROM platform_invoices i
    WHERE i.society_id = p_society_id AND i.status = 'issued' AND i.kind = 'renewal'
      AND i.period_start = v_sub.current_period_end + 1
    ORDER BY i.issued_on LIMIT 1;

    RETURN jsonb_build_object(
        'plan_code', CASE WHEN v_lapsed THEN 'lapsed' WHEN v_trial AND v_sub.status = 'trial' THEN 'trial' ELSE v_plan.tier_code END,
        'paid_plan_code', v_plan.tier_code,
        'plan_name', CASE WHEN v_lapsed THEN 'Plan ended' WHEN v_trial AND v_sub.status = 'trial' THEN 'Trial' ELSE v_plan.name END,
        'status', CASE WHEN v_lapsed THEN 'lapsed' ELSE v_sub.status END,
        'in_trial', v_trial, 'trial_ends_on', v_sub.trial_ends_on,
        'term', v_sub.billing_term, 'period_start', v_sub.current_period_start, 'period_end', v_sub.current_period_end,
        'next_plan_code', v_next,
        'features', CASE WHEN v_lapsed THEN array_remove(v_plan.feature_keys, 'manager')
                         WHEN v_trial THEN v_all ELSE v_plan.feature_keys END,
        'show_ads', NOT v_lapsed AND NOT v_trial AND v_plan.show_ads,
        'open_invoice', CASE WHEN v_inv.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', v_inv.id, 'invoice_number', v_inv.invoice_number, 'total', v_inv.total, 'kind', v_inv.kind,
            'issued_on', v_inv.issued_on, 'due_on', v_inv.due_on, 'period_start', v_inv.period_start, 'period_end', v_inv.period_end,
            'overdue', v_inv.due_on < current_date,
            'view_only_on', v_view_only
        ) END
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.society_plan(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_plan(UUID) TO authenticated;

-- ============================================================================
-- C. SIGN-IN, NIGHTLY JOBS AND THE PLATFORM CONSOLE
-- ============================================================================
-- Signing in never fails because a society lapsed: its invites and phone-matched flats stay pending (the plan guard
-- would refuse the membership / flat writes). The nightly jobs run with no JWT, which the guard counts as a system
-- call, so a lapsed society is skipped explicitly: no late fee, no reminder, until a plan is paid.

-- from 012_consent_and_roles.sql; + a lapsed society's invite stays pending
CREATE OR REPLACE FUNCTION public.claim_my_invites()
RETURNS INT AS $$
DECLARE
    v_email TEXT := current_verified_email();
    v_invite member_invites%ROWTYPE;
    v_count INT := 0;
BEGIN
    IF v_email IS NULL THEN
        RETURN 0;
    END IF;
    FOR v_invite IN
        SELECT mi.* FROM member_invites mi
        JOIN societies s ON s.id = mi.society_id AND s.is_active = true
        WHERE mi.status = 'pending' AND lower(mi.email) = v_email
          AND NOT society_is_lapsed(mi.society_id)
        FOR UPDATE OF mi
    LOOP
        PERFORM accept_member_invite_row(v_invite, auth.uid());
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.claim_my_invites() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_my_invites() TO authenticated;

-- from 012_consent_and_roles.sql; + a lapsed society's invite stays pending (and is not marked expired)
CREATE OR REPLACE FUNCTION public.claim_professional_invites()
RETURNS INT AS $$
DECLARE
    v_email TEXT := current_verified_email();
    v_invite professional_invites%ROWTYPE;
    v_count INT := 0;
BEGIN
    IF v_email IS NULL THEN
        RETURN 0;
    END IF;
    UPDATE professional_invites SET status = 'expired'
    WHERE status = 'pending' AND lower(invited_email) = v_email AND expires_at <= now()
      AND NOT society_is_lapsed(society_id);
    FOR v_invite IN
        SELECT pi.* FROM professional_invites pi
        JOIN societies s ON s.id = pi.society_id AND s.is_active = true
        WHERE pi.status = 'pending' AND lower(pi.invited_email) = v_email
          AND NOT society_is_lapsed(pi.society_id)
        FOR UPDATE OF pi
    LOOP
        PERFORM accept_professional_invite_row(v_invite, auth.uid());
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.claim_professional_invites() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_professional_invites() TO authenticated;

-- from 031_joining_link.sql; + flats of a lapsed society are not attached (used by claim_my_flats and the joining link)
CREATE OR REPLACE FUNCTION public.attach_flats_by_phone(p_society_id UUID, p_uid UUID, p_phone TEXT)
RETURNS TABLE (society_id UUID, society_name TEXT, flat TEXT) AS $$
DECLARE
    v_unit RECORD;
BEGIN
    IF p_phone IS NULL OR p_uid IS NULL THEN
        RETURN;
    END IF;
    FOR v_unit IN
        SELECT u.id, u.society_id, u.unit_number, s.name
        FROM unit_owner_contacts c
        JOIN units u ON u.id = c.unit_id
        JOIN societies s ON s.id = u.society_id AND s.is_active
        WHERE c.owner_mobile = p_phone
          AND (p_society_id IS NULL OR u.society_id = p_society_id)
          AND NOT society_is_lapsed(u.society_id)
          -- any membership of this person on the flat: already theirs, or the committee removed them (only it brings them back)
          AND NOT EXISTS (SELECT 1 FROM society_memberships m WHERE m.user_id = p_uid AND m.unit_id = u.id)
          -- a flat whose owner has already joined is not shared with a second person without the committee
          AND NOT EXISTS (SELECT 1 FROM society_memberships m WHERE m.unit_id = u.id AND m.role = 'resident_owner' AND m.is_active)
        ORDER BY s.name, u.unit_number
    LOOP
        PERFORM upsert_flat_membership(v_unit.society_id, p_uid, v_unit.id, 'resident_owner');
        PERFORM attach_flat_owner(v_unit.society_id, v_unit.id, p_uid, NULL);
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (v_unit.society_id, p_uid, 'member.joined_by_mobile', 'unit', v_unit.id::text, jsonb_build_object('flat', v_unit.unit_number));
        society_id := v_unit.society_id;
        society_name := v_unit.name;
        flat := v_unit.unit_number;
        RETURN NEXT;
    END LOOP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.attach_flats_by_phone(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;

-- from 010_launch.sql; + a lapsed society gets no late fees
CREATE OR REPLACE FUNCTION public.apply_late_fees_all(p_as_of DATE DEFAULT current_date)
RETURNS INT AS $$
DECLARE
    r RECORD;
    v_count INT := 0;
BEGIN
    FOR r IN SELECT id FROM societies WHERE is_active = true AND NOT society_is_lapsed(id) LOOP
        -- one society's failure must not stop the nightly run for the rest
        BEGIN
            PERFORM run_late_fees(r.id, p_as_of);
            v_count := v_count + 1;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'late fees skipped for society %: %', r.id, SQLERRM;
        END;
    END LOOP;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.apply_late_fees_all(DATE) FROM PUBLIC, anon, authenticated;

-- from 030_notifications.sql; + a lapsed society's members get no dues reminders
CREATE OR REPLACE FUNCTION public.send_dues_reminders(p_as_of DATE DEFAULT current_date)
RETURNS INT AS $$
DECLARE
    r RECORD;
    v_sent INT := 0;
BEGIN
    FOR r IN
        SELECT b.id, b.society_id, b.user_id, b.balance_due, b.due_date, u.unit_number,
               s.reminder_first_days AS first_days, s.reminder_every_days AS every_days, (p_as_of - b.due_date) AS d
        FROM bills b
        JOIN units u ON u.id = b.unit_id
        JOIN society_settings s ON s.society_id = b.society_id
        WHERE b.balance_due > 0 AND b.status IN ('issued', 'partially_paid', 'overdue') AND b.due_date < p_as_of
          AND NOT society_is_lapsed(b.society_id)
          -- the holder still owns the flat (not a seller who stays in the society)
          AND EXISTS (SELECT 1 FROM society_memberships m
                      WHERE m.society_id = b.society_id AND m.unit_id = b.unit_id AND m.user_id = b.user_id
                        AND m.role = 'resident_owner' AND m.is_active)
          -- someone paid and the committee has not verified it yet
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.unit_id = b.unit_id AND p.status = 'pending_verification')
    LOOP
        CONTINUE WHEN NOT (r.d = r.first_days OR (r.d > r.first_days AND (r.d - r.first_days) % r.every_days = 0));
        CONTINUE WHEN EXISTS (SELECT 1 FROM notifications n
                              WHERE n.kind = 'dues_reminder' AND n.ref_id = r.id AND n.ref_date = p_as_of);
        v_sent := v_sent + notify_users(r.society_id, ARRAY[r.user_id], 'dues_reminder',
            'Reminder: ' || money_text(r.balance_due) || ' due for Flat ' || r.unit_number,
            'Due since ' || to_char(r.due_date, 'DD Mon YYYY'), 'bills', r.id, p_as_of);
    END LOOP;
    RETURN v_sent;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.send_dues_reminders(DATE) FROM PUBLIC, anon, authenticated;

-- from 037_platform.sql; + the plan key is 'lapsed' / 'trial' / the plan (no 'free'); a lapsed society is not revenue
CREATE OR REPLACE FUNCTION public.platform_revenue()
RETURNS JSONB AS $$
DECLARE
    v_month_start DATE := date_trunc('month', current_date)::date;
    v_month_end DATE := (date_trunc('month', current_date) + interval '1 month - 1 day')::date;
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Only the platform owner can see this';
    END IF;
    RETURN (
        -- active societies only; a complimentary plan (no paid invoice for today) is not revenue
        WITH b AS (SELECT o.*, society_is_lapsed(o.society_id) AS lapsed
                   FROM platform_billing_overview() o JOIN societies s ON s.id = o.society_id AND s.is_active)
        SELECT jsonb_build_object(
            'plans', coalesce((SELECT jsonb_object_agg(k, c) FROM (
                SELECT CASE WHEN lapsed THEN 'lapsed' WHEN in_trial THEN 'trial' ELSE plan_code END AS k, count(*) c FROM b GROUP BY 1) p), '{}'::jsonb),
            'mrr', (SELECT coalesce(sum(monthly_value), 0) FROM b WHERE NOT in_trial AND NOT lapsed
                      AND EXISTS (SELECT 1 FROM platform_invoices i WHERE i.society_id = b.society_id AND i.status = 'paid'
                                    AND i.period_start <= current_date AND i.period_end >= current_date)),
            'trials_ending_this_week', (SELECT count(*) FROM b WHERE in_trial AND trial_ends_on BETWEEN current_date AND current_date + 7),
            'unpaid_invoices', (SELECT jsonb_build_object('count', count(*), 'total', coalesce(sum(total), 0))
                                FROM platform_invoices i JOIN societies s ON s.id = i.society_id AND s.is_active WHERE i.status = 'issued'),
            -- what sponsors pay this month against what login codes cost
            'ads_this_month', (SELECT coalesce(sum(monthly_price), 0) FROM ad_campaigns
                               WHERE status = 'live' AND starts_on <= v_month_end AND ends_on >= v_month_start),
            'otp_cost_this_month', (SELECT coalesce(sum(cost), 0) FROM otp_log WHERE created_at >= v_month_start)
        )
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.platform_revenue() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_revenue() TO authenticated;

-- from 037_platform.sql; + the plan filter uses the same key: lapsed / trial / the plan (no 'free')
CREATE OR REPLACE FUNCTION public.platform_announce(p_title TEXT, p_body TEXT, p_plan TEXT DEFAULT NULL, p_state TEXT DEFAULT NULL)
RETURNS INT AS $$
DECLARE
    r RECORD;
    v_sent INT := 0;
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Only the platform owner can send announcements';
    END IF;
    IF length(trim(coalesce(p_title, ''))) < 3 THEN
        RAISE EXCEPTION 'Give the announcement a title';
    END IF;
    FOR r IN
        SELECT s.id FROM societies s
        LEFT JOIN platform_billing_overview() b ON b.society_id = s.id
        WHERE s.is_active
          AND (nullif(trim(coalesce(p_state, '')), '') IS NULL OR lower(s.state) = lower(trim(p_state)))
          AND (nullif(trim(coalesce(p_plan, '')), '') IS NULL
               OR (CASE WHEN society_is_lapsed(s.id) THEN 'lapsed' WHEN b.in_trial THEN 'trial' ELSE b.plan_code END) = trim(p_plan))
    LOOP
        v_sent := v_sent + notify_users(r.id, committee_admin_ids(r.id), 'announcement', trim(p_title), nullif(trim(coalesce(p_body, '')), ''), NULL, NULL);
    END LOOP;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (NULL, auth.uid(), 'platform.announcement', 'announcement', 'all',
            jsonb_build_object('title', p_title, 'plan', p_plan, 'state', p_state, 'sent', v_sent));
    RETURN v_sent;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.platform_announce(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_announce(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- from 010_launch.sql; + a lapsed society is not reopened by its status (it would work without a plan): the platform
-- admin gives it a plan instead (platform_assign_plan); suspending and cancelling still work
CREATE OR REPLACE FUNCTION public.platform_set_society_status(p_society_id UUID, p_status TEXT, p_reason TEXT DEFAULT NULL)
RETURNS VOID AS $$
DECLARE
    v_old TEXT;
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Platform admin only';
    END IF;
    IF p_status NOT IN ('trial', 'active', 'suspended', 'cancelled') THEN
        RAISE EXCEPTION 'Invalid status %', p_status;
    END IF;
    IF p_status IN ('suspended', 'cancelled') AND length(trim(coalesce(p_reason, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required to suspend or cancel a society';
    END IF;
    SELECT subscription_status INTO v_old FROM societies WHERE id = p_society_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Society not found';
    END IF;
    IF p_status IN ('trial', 'active') AND society_is_lapsed(p_society_id) THEN
        RAISE EXCEPTION 'Assign a plan to reopen this society.';
    END IF;

    UPDATE societies
    SET subscription_status = p_status,
        is_active = p_status IN ('trial', 'active'),
        updated_at = timezone('utc'::text, now())
    WHERE id = p_society_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value, reason)
    VALUES (p_society_id, auth.uid(), 'platform.society_status', 'society', p_society_id::text,
            jsonb_build_object('status', v_old), jsonb_build_object('status', p_status), p_reason);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.platform_set_society_status(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_set_society_status(UUID, TEXT, TEXT) TO authenticated;

-- from 010_launch.sql; + the society's unpaid plan invoices (a renewal, a plan it chose, an upgrade) are cancelled:
-- the complimentary plan replaces them, and paying one later would change the plan again
CREATE OR REPLACE FUNCTION public.platform_assign_plan(
    p_society_id UUID, p_tier_code TEXT, p_billing_term TEXT DEFAULT 'annual', p_period_end DATE DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    v_plan UUID;
    v_units INT;
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Platform admin only';
    END IF;
    SELECT id INTO v_plan FROM subscription_plans WHERE tier_code = p_tier_code AND is_active;
    IF v_plan IS NULL THEN
        RAISE EXCEPTION 'Unknown plan %', p_tier_code;
    END IF;
    SELECT total_units INTO v_units FROM societies WHERE id = p_society_id;

    PERFORM void_open_plan_invoices(p_society_id);

    INSERT INTO subscriptions (society_id, plan_id, billing_term, status, current_period_start, current_period_end, unit_count)
    VALUES (p_society_id, v_plan, p_billing_term, 'active', current_date,
            coalesce(p_period_end, (current_date + CASE WHEN p_billing_term = 'monthly' THEN interval '1 month' ELSE interval '1 year' END)::date),
            coalesce(v_units, 0))
    ON CONFLICT (society_id) DO UPDATE SET
        plan_id = EXCLUDED.plan_id, billing_term = EXCLUDED.billing_term, status = 'active',
        current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
        unit_count = EXCLUDED.unit_count;

    UPDATE societies SET subscription_status = 'active', is_active = true, updated_at = timezone('utc'::text, now())
    WHERE id = p_society_id;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'platform.plan_assigned', 'society', p_society_id::text,
            jsonb_build_object('tier', p_tier_code, 'term', p_billing_term));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.platform_assign_plan(UUID, TEXT, TEXT, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_assign_plan(UUID, TEXT, TEXT, DATE) TO authenticated;

-- ============================================================================
-- C2. A LAPSED SOCIETY CAN STILL TAKE ACCESS AWAY (RULING N3)
-- ============================================================================
-- View-only must not lock the committee out of security: revoking a CA / auditor grant, removing a Manager or a
-- member and cancelling a pending invite still work. Exactly these four functions are exempt: each checks its own
-- permission first, then turns sahvaas.plan_guard off for its one write and puts the previous value back. The plain
-- table writes (and every way of giving access) stay refused while lapsed.

-- from 052_manager_role.sql; + exempt from the plan guard (ruling N3)
CREATE OR REPLACE FUNCTION public.remove_member(p_membership_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_m society_memberships%ROWTYPE;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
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

    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    UPDATE society_memberships SET is_active = false, updated_at = timezone('utc'::text, now()) WHERE id = p_membership_id;
    PERFORM set_config('sahvaas.plan_guard', v_guard, true);

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value)
    VALUES (v_m.society_id, auth.uid(), 'member.removed', 'society_membership', p_membership_id::text,
            jsonb_build_object('user_id', v_m.user_id, 'role', v_m.role, 'unit_id', v_m.unit_id));
    RETURN jsonb_build_object('membership_id', p_membership_id, 'is_active', false);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.remove_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_member(UUID) TO authenticated;

-- Revoke a CA / auditor grant. Who may: as the society_pro_access_write policy (052): the committee roles or the
-- platform admin. revoked_at is stamped by spa_track_revocation (009). Replaces the app's direct table update.
CREATE OR REPLACE FUNCTION public.revoke_professional_access(p_access_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS VOID AS $$
DECLARE
    v_spa society_professional_access%ROWTYPE;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    SELECT * INTO v_spa FROM society_professional_access WHERE id = p_access_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_approver(v_spa.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can revoke a CA or auditor''s access';
    END IF;
    IF v_spa.status = 'revoked' THEN
        RETURN;
    END IF;
    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    UPDATE society_professional_access
    SET status = 'revoked', revocation_reason = nullif(trim(coalesce(p_reason, '')), '')
    WHERE id = p_access_id;
    PERFORM set_config('sahvaas.plan_guard', v_guard, true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.revoke_professional_access(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_professional_access(UUID, TEXT) TO authenticated;

-- Cancel a pending CA / auditor invite (it is deleted, as the app did). Who may: as professional_invites_admin_write
-- (052). Replaces the app's direct table delete.
CREATE OR REPLACE FUNCTION public.cancel_professional_invite(p_invite_id UUID)
RETURNS VOID AS $$
DECLARE
    v_inv professional_invites%ROWTYPE;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    SELECT * INTO v_inv FROM professional_invites WHERE id = p_invite_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_approver(v_inv.society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can cancel a CA or auditor invite';
    END IF;
    IF v_inv.status <> 'pending' THEN
        RAISE EXCEPTION 'This invite is no longer pending';
    END IF;
    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    DELETE FROM professional_invites WHERE id = p_invite_id;
    PERFORM set_config('sahvaas.plan_guard', v_guard, true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.cancel_professional_invite(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_professional_invite(UUID) TO authenticated;

-- Cancel (revoke) a pending member or Manager invite. Who may: as member_invites_admin_update (052): the committee
-- roles or the platform admin; the Manager or a member with the tick for resident invites. Replaces the app's direct
-- table update.
CREATE OR REPLACE FUNCTION public.cancel_member_invite(p_invite_id UUID)
RETURNS VOID AS $$
DECLARE
    v_inv member_invites%ROWTYPE;
    v_guard TEXT := coalesce(current_setting('sahvaas.plan_guard', true), '');
BEGIN
    SELECT * INTO v_inv FROM member_invites WHERE id = p_invite_id FOR UPDATE;
    IF NOT FOUND OR NOT (is_platform_admin() OR is_society_approver(v_inv.society_id)
                         OR (is_society_admin(v_inv.society_id) AND v_inv.role IN ('resident_owner', 'resident_tenant'))) THEN
        RAISE EXCEPTION 'Only the society committee can cancel this invite';
    END IF;
    IF v_inv.status <> 'pending' THEN
        RAISE EXCEPTION 'This invite is no longer pending';
    END IF;
    PERFORM set_config('sahvaas.plan_guard', 'off', true);
    UPDATE member_invites SET status = 'revoked' WHERE id = p_invite_id;
    PERFORM set_config('sahvaas.plan_guard', v_guard, true);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.cancel_member_invite(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_member_invite(UUID) TO authenticated;

-- from 041_tenancy.sql; + a lapsed society gets no tenancy reminders (the daily job has no JWT: a system call)
CREATE OR REPLACE FUNCTION public.tenancy_reminders()
RETURNS INT AS $$
DECLARE
    v_t RECORD;
    v_count INT := 0;
    v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
    FOR v_t IN
        SELECT t.* FROM tenancies t JOIN societies s ON s.id = t.society_id AND s.is_active
        WHERE t.status = 'active' AND t.reminded_at IS NULL AND t.end_date <= v_today + 30
          AND NOT society_is_lapsed(t.society_id)
        FOR UPDATE OF t
    LOOP
        PERFORM notify_users(v_t.society_id, (
            SELECT array_agg(DISTINCT x) FROM (
                SELECT unnest(society_managers(v_t.society_id)) AS x
                UNION SELECT m.user_id FROM society_memberships m
                WHERE m.unit_id = v_t.unit_id AND m.is_active
                  AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member')
            ) y WHERE x IS NOT NULL
        ), 'tenancy', 'Tenancy of flat ' || flat_label(v_t.unit_id) || ' ends on ' || to_char(v_t.end_date, 'DD Mon YYYY'),
           v_t.tenant_name, 'requests', v_t.id);
        UPDATE tenancies SET reminded_at = now() WHERE id = v_t.id;
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE ALL ON FUNCTION public.tenancy_reminders() FROM PUBLIC, anon, authenticated;

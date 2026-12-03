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

-- Writable: the platform admin; a system call (no signed-in user and not an anonymous web call: cron,
-- migrations, the service role); an exempt function (plan choice, invoice payment, a society's own creation)
-- that set sahvaas.plan_guard = 'off' for its transaction; or a society that is not lapsed
CREATE OR REPLACE FUNCTION public.society_is_writable(p_society_id UUID)
RETURNS BOOLEAN AS $$
    SELECT is_platform_admin()
        OR (auth.uid() IS NULL AND coalesce(auth.jwt() ->> 'role', '') <> 'anon')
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

-- ============================================================================
-- 055 HISHO NAMES
--   The product is now called Hisho. The app already says so; this migration
--   changes what the database itself says to people:
--   A. Every function whose messages, notifications, letters or bills say
--      "Sahvaas" is redefined from its latest body (the file named above each
--      one) with only that word changed to "Hisho". Privileges are restated as
--      they were.
--   B. Stored text that is still live: the billing seller name (when it is
--      still the old default), the seller name on unpaid plan invoices, a
--      society's vendor named "Sahvaas" (so the next plan bill finds it), the
--      ledger 'Prior Period Items (Sahvaas)', and the support-view and
--      committee-role notifications.
--   Kept as they were: internal names (the sahvaas.* settings, cron job names,
--   vault secret names, the _sahvaas_migrations table), and documents already
--   issued (paid or cancelled plan invoices, NOC letters, bills booked in the
--   accounts).
-- Re-runnable.
-- ============================================================================

-- ============================================================================
-- A. FUNCTIONS
-- ============================================================================

-- from 011_integrity.sql
CREATE OR REPLACE FUNCTION public.societies_guard_platform_fields()
RETURNS TRIGGER AS $$
BEGIN
    -- SECURITY DEFINER RPCs run as the function owner, so only direct client edits reach this check
    IF current_user IN ('authenticated', 'anon') AND NOT public.is_platform_admin() THEN
        IF NEW.subscription_status IS DISTINCT FROM OLD.subscription_status
           OR NEW.is_active IS DISTINCT FROM OLD.is_active
           OR NEW.slug IS DISTINCT FROM OLD.slug
           OR NEW.total_units IS DISTINCT FROM OLD.total_units THEN
            RAISE EXCEPTION 'Subscription, activation, slug and unit count are managed by Hisho';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public;

-- from 014_ca_workspace.sql
CREATE OR REPLACE FUNCTION public.unlock_financial_year(p_society_id UUID, p_fy_end DATE, p_reason TEXT)
RETURNS JSONB AS $$
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Only Hisho support can unlock an audited year';
    END IF;
    IF length(trim(coalesce(p_reason, ''))) = 0 THEN
        RAISE EXCEPTION 'A reason is required';
    END IF;
    DELETE FROM financial_year_locks WHERE society_id = p_society_id AND fy_end >= p_fy_end;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
    VALUES (p_society_id, auth.uid(), 'books.year_unlocked', 'society', p_society_id::text,
            jsonb_build_object('fy_end', p_fy_end), trim(p_reason));
    RETURN jsonb_build_object('unlocked_from', p_fy_end);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 015_saas_billing.sql
CREATE OR REPLACE FUNCTION public.subscription_quote(p_society_id UUID, p_plan_code TEXT, p_term TEXT, p_months NUMERIC DEFAULT NULL)
RETURNS JSONB AS $$
DECLARE
    v_plan subscription_plans%ROWTYPE;
    v_ovr society_pricing_overrides%ROWTYPE;
    v_units INT;
    v_billable INT;
    v_rate NUMERIC;
    v_annual NUMERIC := coalesce(billing_setting('annual_months')::numeric, 10);
    v_min INT := coalesce(billing_setting('min_billable_flats')::int, 20);
    v_gst_rate NUMERIC := coalesce(billing_setting('gst_rate')::numeric, 18);
    v_months NUMERIC;
    v_gross NUMERIC;
    v_discount NUMERIC;
    v_taxable NUMERIC;
    v_gst NUMERIC;
BEGIN
    IF NOT (is_platform_admin() OR is_committee_viewer(p_society_id)) THEN
        RAISE EXCEPTION 'Only the society committee can see Hisho pricing';
    END IF;
    IF p_term NOT IN ('monthly', 'annual') THEN
        RAISE EXCEPTION 'Billing must be monthly or annual';
    END IF;
    SELECT * INTO v_plan FROM subscription_plans WHERE tier_code = p_plan_code AND is_active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unknown plan %', p_plan_code;
    END IF;
    SELECT * INTO v_ovr FROM society_pricing_overrides
    WHERE society_id = p_society_id AND (valid_till IS NULL OR valid_till >= current_date);

    SELECT count(*) INTO v_units FROM units WHERE society_id = p_society_id;
    v_units := greatest(v_units - coalesce(v_ovr.excluded_units, 0), 0);
    v_rate := CASE WHEN v_plan.monthly_rate_per_unit_inr = 0 THEN 0 ELSE coalesce(v_ovr.custom_rate, v_plan.monthly_rate_per_unit_inr) END;
    v_billable := CASE WHEN v_rate = 0 THEN v_units ELSE greatest(v_units, v_min) END;
    -- Annual billing charges `annual_months` (e.g. 10) for 12 months of use
    v_months := coalesce(p_months, 1) * CASE WHEN p_term = 'annual' THEN v_annual / CASE WHEN p_months IS NULL THEN 1 ELSE 12 END ELSE 1 END;
    v_gross := round(v_billable * v_rate * v_months, 2);
    v_discount := round(v_gross * coalesce(v_ovr.discount_percent, 0) / 100, 2);
    v_taxable := v_gross - v_discount;
    v_gst := round(v_taxable * v_gst_rate / 100, 2);

    RETURN jsonb_build_object(
        'plan_code', v_plan.tier_code, 'plan_name', v_plan.name, 'term', p_term,
        'units', v_units, 'billable_units', v_billable, 'min_billable', v_min, 'rate', v_rate,
        'months_charged', v_months, 'period_months', CASE WHEN p_term = 'annual' THEN 12 ELSE 1 END,
        'gross', v_gross, 'discount', v_discount, 'discount_percent', coalesce(v_ovr.discount_percent, 0),
        'taxable', v_taxable, 'gst_rate', v_gst_rate, 'gst', v_gst, 'total', v_taxable + v_gst,
        'monthly_equivalent', round(v_taxable / CASE WHEN p_months IS NOT NULL THEN greatest(p_months, 1)
                                                      WHEN p_term = 'annual' THEN 12 ELSE 1 END, 2),
        'savings_vs_monthly', CASE WHEN p_term = 'annual' AND p_months IS NULL THEN round(v_billable * v_rate * (12 - v_annual), 2) ELSE 0 END,
        'free_months', coalesce(v_ovr.free_months, 0)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- from 054_no_free_plan.sql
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
        RAISE EXCEPTION 'Only the society committee can change the Hisho plan';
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

-- from 054_no_free_plan.sql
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
            'message', 'This invoice was cancelled. Your payment is recorded; Hisho will refund or adjust it.');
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

    -- The society pays Hisho from its own funds: a draft bill for the committee to approve
    SELECT id INTO v_vendor FROM vendors WHERE society_id = v_inv.society_id AND lower(name) = lower(v_inv.seller ->> 'name') LIMIT 1;
    IF v_vendor IS NULL THEN
        INSERT INTO vendors (society_id, name, phone, gstin, category)
        VALUES (v_inv.society_id, coalesce(v_inv.seller ->> 'name', 'Hisho'), coalesce(billing_setting('seller_phone'), '0000000000'),
                nullif(v_inv.seller ->> 'gstin', ''), 'other')
        RETURNING id INTO v_vendor;
    END IF;
    INSERT INTO expenses (society_id, vendor_id, category, title, invoice_number, invoice_date, subtotal, gst_amount, tds_amount, status)
    VALUES (v_inv.society_id, v_vendor, 'software',
            'Hisho ' || initcap(v_inv.plan_code) || ' plan · ' || to_char(v_inv.period_start, 'DD Mon YYYY') || ' – ' || to_char(v_inv.period_end, 'DD Mon YYYY'),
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

-- from 054_no_free_plan.sql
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
        RAISE EXCEPTION 'Only the society committee can see the Hisho plan';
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

-- from 052_manager_role.sql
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
        RAISE EXCEPTION 'Only the society committee can pay the Hisho invoice';
    END IF;
    IF v_inv.status <> 'issued' THEN
        RAISE EXCEPTION 'This invoice is %', v_inv.status;
    END IF;
    UPDATE platform_invoices SET gateway_order_id = p_order_id WHERE id = p_invoice_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 020_ledger_management.sql
CREATE OR REPLACE FUNCTION public.update_account_group(p_group_id UUID, p_name TEXT, p_parent_id UUID)
RETURNS VOID AS $$
DECLARE
    v_group account_groups%ROWTYPE;
    v_parent account_groups%ROWTYPE;
    v_name TEXT;
BEGIN
    SELECT * INTO v_group FROM account_groups WHERE id = p_group_id;
    IF v_group.id IS NULL THEN
        RAISE EXCEPTION 'Unknown group';
    END IF;
    PERFORM require_manage_accounts(v_group.society_id);
    IF v_group.parent_id IS NULL THEN
        RAISE EXCEPTION 'Primary groups cannot be changed';
    END IF;

    IF p_parent_id IS NOT NULL AND p_parent_id <> v_group.parent_id THEN
        IF v_group.system_key IS NOT NULL THEN
            RAISE EXCEPTION 'Hisho uses this group — you can rename it but not move it';
        END IF;
        SELECT * INTO v_parent FROM account_groups WHERE id = p_parent_id AND society_id = v_group.society_id;
        IF v_parent.id IS NULL THEN
            RAISE EXCEPTION 'Choose a parent group of this society';
        END IF;
        IF v_parent.nature <> v_group.nature THEN
            RAISE EXCEPTION 'A group can only move under a group of the same nature';
        END IF;
        IF EXISTS (
            WITH RECURSIVE up AS (
                SELECT id, parent_id FROM account_groups WHERE id = v_parent.id
                UNION ALL
                SELECT g.id, g.parent_id FROM account_groups g JOIN up ON g.id = up.parent_id
            )
            SELECT 1 FROM up WHERE id = v_group.id
        ) THEN
            RAISE EXCEPTION 'A group cannot move inside itself';
        END IF;
        IF NOT group_allows_ledgers(v_parent.id) THEN
            RAISE EXCEPTION 'Groups cannot move into % — Hisho fills it automatically', v_parent.name;
        END IF;
        UPDATE account_groups SET parent_id = v_parent.id WHERE id = v_group.id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
        VALUES (v_group.society_id, auth.uid(), 'chart.group_moved', 'account_group', v_group.id::text,
                jsonb_build_object('name', v_group.name, 'parent', (SELECT name FROM account_groups WHERE id = v_group.parent_id)),
                jsonb_build_object('name', v_group.name, 'parent', v_parent.name));
    END IF;

    IF p_name IS NOT NULL THEN
        v_name := chart_name(p_name);
        IF v_name IS DISTINCT FROM v_group.name THEN
            BEGIN
                UPDATE account_groups SET name = v_name WHERE id = v_group.id;
            EXCEPTION WHEN unique_violation THEN
                RAISE EXCEPTION 'A group named % already exists', v_name;
            END;
            INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
            VALUES (v_group.society_id, auth.uid(), 'chart.group_renamed', 'account_group', v_group.id::text,
                    jsonb_build_object('name', v_group.name), jsonb_build_object('name', v_name));
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 020_ledger_management.sql
CREATE OR REPLACE FUNCTION public.create_ledger(p_society_id UUID, p_group_id UUID, p_name TEXT)
RETURNS TEXT AS $$
DECLARE
    v_group account_groups%ROWTYPE;
    v_name TEXT;
    v_digit TEXT;
    v_next INT;
    v_code TEXT;
BEGIN
    PERFORM require_manage_accounts(p_society_id);
    v_name := chart_name(p_name);
    SELECT * INTO v_group FROM account_groups WHERE id = p_group_id AND society_id = p_society_id;
    IF v_group.id IS NULL THEN
        RAISE EXCEPTION 'Choose a group of this society';
    END IF;
    IF NOT group_allows_ledgers(v_group.id) THEN
        RAISE EXCEPTION 'Ledgers in % are created by Hisho automatically', v_group.name;
    END IF;

    v_digit := CASE v_group.nature
        WHEN 'asset' THEN '1' WHEN 'liability' THEN '2' WHEN 'equity' THEN '3'
        WHEN 'income' THEN '4' ELSE '5' END;

    -- Serialize code generation per society
    PERFORM 1 FROM societies WHERE id = p_society_id FOR UPDATE;
    SELECT coalesce(max(substr(code, 3)::int), 0) + 1 INTO v_next
    FROM accounts WHERE society_id = p_society_id AND code ~ ('^' || v_digit || 'C[0-9]{3}$');
    IF v_next > 999 THEN
        RAISE EXCEPTION 'This society has reached 999 ledgers of this nature';
    END IF;
    v_code := v_digit || 'C' || lpad(v_next::text, 3, '0');

    BEGIN
        INSERT INTO accounts (society_id, code, name, type, group_id, is_system)
        VALUES (p_society_id, v_code, v_name, v_group.nature, v_group.id, false);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A ledger named % already exists', v_name;
    END;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'chart.ledger_created', 'ledger', v_code,
            jsonb_build_object('code', v_code, 'name', v_name, 'group', v_group.name));
    RETURN v_code;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 020_ledger_management.sql
CREATE OR REPLACE FUNCTION public.update_ledger(p_society_id UUID, p_code TEXT, p_name TEXT, p_group_id UUID)
RETURNS VOID AS $$
DECLARE
    v_ledger accounts%ROWTYPE;
    v_group account_groups%ROWTYPE;
    v_name TEXT;
BEGIN
    PERFORM require_manage_accounts(p_society_id);
    SELECT * INTO v_ledger FROM accounts WHERE society_id = p_society_id AND code = p_code;
    IF v_ledger.id IS NULL THEN
        RAISE EXCEPTION 'Unknown ledger %', p_code;
    END IF;

    IF p_group_id IS NOT NULL AND p_group_id <> v_ledger.group_id THEN
        IF v_ledger.is_system THEN
            RAISE EXCEPTION 'Hisho posts to this ledger automatically — you can rename it but not move it';
        END IF;
        SELECT * INTO v_group FROM account_groups WHERE id = p_group_id AND society_id = p_society_id;
        IF v_group.id IS NULL OR v_group.nature <> v_ledger.type THEN
            RAISE EXCEPTION 'A ledger can only move to a group of the same nature';
        END IF;
        IF NOT group_allows_ledgers(v_group.id) THEN
            RAISE EXCEPTION 'Ledgers in % are created by Hisho automatically', v_group.name;
        END IF;
        UPDATE accounts SET group_id = v_group.id WHERE id = v_ledger.id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
        VALUES (p_society_id, auth.uid(), 'chart.ledger_moved', 'ledger', p_code,
                jsonb_build_object('name', v_ledger.name, 'group', (SELECT name FROM account_groups WHERE id = v_ledger.group_id)),
                jsonb_build_object('name', v_ledger.name, 'group', v_group.name));
    END IF;

    IF p_name IS NOT NULL THEN
        v_name := chart_name(p_name);
        IF v_name IS DISTINCT FROM v_ledger.name THEN
            BEGIN
                UPDATE accounts SET name = v_name WHERE id = v_ledger.id;
            EXCEPTION WHEN unique_violation THEN
                RAISE EXCEPTION 'A ledger named % already exists', v_name;
            END;
            INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
            VALUES (p_society_id, auth.uid(), 'chart.ledger_renamed', 'ledger', p_code,
                    jsonb_build_object('name', v_ledger.name), jsonb_build_object('name', v_name));
        END IF;
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 024_bill_types.sql
CREATE OR REPLACE FUNCTION public.set_bill_type_active(p_society_id UUID, p_key TEXT, p_active BOOLEAN)
RETURNS VOID AS $$
DECLARE
    v_own expense_categories%ROWTYPE;
BEGIN
    PERFORM require_manage_accounts(p_society_id);
    IF EXISTS (SELECT 1 FROM expense_categories WHERE society_id IS NULL AND key = p_key) THEN
        RAISE EXCEPTION 'Hisho''s standard bill types cannot be turned off';
    END IF;
    SELECT * INTO v_own FROM expense_categories WHERE society_id = p_society_id AND key = p_key;
    IF v_own.id IS NULL THEN
        RAISE EXCEPTION 'Unknown bill type %', p_key;
    END IF;
    -- A turned-off type no longer decides the ledger, so bills still waiting would land elsewhere
    IF NOT coalesce(p_active, false) AND EXISTS (
        SELECT 1 FROM expenses WHERE society_id = p_society_id AND category = p_key AND status IN ('draft', 'pending_approval')
    ) THEN
        RAISE EXCEPTION 'Bills of this type are waiting for approval — approve or reject them first';
    END IF;
    IF v_own.is_active IS DISTINCT FROM coalesce(p_active, false) THEN
        UPDATE expense_categories SET is_active = coalesce(p_active, false) WHERE id = v_own.id;
        INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
        VALUES (p_society_id, auth.uid(),
                CASE WHEN coalesce(p_active, false) THEN 'bill_type.activated' ELSE 'bill_type.deactivated' END,
                'bill_type', p_key, jsonb_build_object('label', v_own.label));
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 032_mobile_login.sql
CREATE OR REPLACE FUNCTION public.otp_claim(p_phone TEXT)
RETURNS JSONB AS $$
DECLARE
    v_m TEXT := normalize_mobile(p_phone);
    v_s otp_settings%ROWTYPE;
    v_soc UUID;
    v_known BOOLEAN;
    v_foreign BOOLEAN;
    v_reason TEXT;
    v_id UUID;
    v_prefer_sms BOOLEAN;
BEGIN
    IF v_m IS NULL THEN
        RETURN jsonb_build_object('allowed', false, 'reason', 'Enter a valid mobile number', 'log_id', NULL, 'foreign', false, 'known', false, 'prefer_sms', false);
    END IF;
    -- one decision at a time per number, so two quick taps cannot both pass the limits
    PERFORM pg_advisory_xact_lock(hashtext('otp:' || v_m));
    SELECT * INTO v_s FROM otp_settings WHERE id = 1;
    v_foreign := NOT (length(v_m) = 12 AND left(v_m, 2) = '91');

    -- A known number: registered against a flat, invited, or already a member, a professional or the platform owner
    SELECT c.society_id INTO v_soc FROM unit_owner_contacts c JOIN societies s ON s.id = c.society_id AND s.is_active
    WHERE c.owner_mobile = v_m LIMIT 1;
    IF v_soc IS NULL THEN
        SELECT o.society_id INTO v_soc FROM unit_ownerships o
        WHERE o.to_date IS NULL AND o.owner_user_id IS NULL AND normalize_mobile(o.owner_mobile) = v_m LIMIT 1;
    END IF;
    IF v_soc IS NULL THEN
        SELECT mi.society_id INTO v_soc FROM member_invites mi WHERE mi.status = 'pending' AND normalize_mobile(mi.mobile) = v_m LIMIT 1;
    END IF;
    IF v_soc IS NULL THEN
        SELECT pi.society_id INTO v_soc FROM professional_invites pi
        WHERE pi.status = 'pending' AND pi.expires_at > now() AND normalize_mobile(pi.invited_mobile) = v_m LIMIT 1;
    END IF;
    IF v_soc IS NULL THEN
        SELECT m.society_id INTO v_soc FROM auth.users au JOIN society_memberships m ON m.user_id = au.id AND m.is_active
        WHERE normalize_mobile(au.phone) = v_m ORDER BY m.created_at LIMIT 1;
    END IF;
    v_known := v_soc IS NOT NULL OR EXISTS (
        SELECT 1 FROM auth.users au
        WHERE normalize_mobile(au.phone) = v_m
          AND (EXISTS (SELECT 1 FROM platform_admins pa WHERE pa.user_id = au.id)
               OR EXISTS (SELECT 1 FROM society_professional_access spa
                          WHERE spa.professional_user_id = au.id AND spa.status = 'active')));

    IF EXISTS (SELECT 1 FROM otp_blocked_numbers WHERE mobile = v_m) THEN
        v_reason := 'This mobile number is blocked — contact Hisho support';
    ELSIF EXISTS (SELECT 1 FROM otp_log WHERE mobile = v_m AND status IN ('claimed', 'sent', 'failed')
                    AND created_at > timezone('utc'::text, now()) - make_interval(secs => v_s.resend_seconds)) THEN
        v_reason := 'Wait a minute before asking for another code';
    ELSIF (SELECT count(*) FROM otp_log WHERE mobile = v_m AND status IN ('claimed', 'sent')
             AND created_at > timezone('utc'::text, now()) - interval '1 day')
          >= (CASE WHEN v_known THEN v_s.per_number_daily ELSE v_s.unknown_per_number_daily END) THEN
        v_reason := 'Too many codes for this number today — try again tomorrow';
    -- Unregistered numbers share the platform cap; registered ones never wait behind them
    ELSIF NOT v_known AND (SELECT count(*) FROM otp_log WHERE NOT known AND status IN ('claimed', 'sent')
             AND created_at > timezone('utc'::text, now()) - interval '1 day') >= v_s.platform_daily_cap THEN
        v_reason := 'Mobile login is busy right now — try again later';
    -- Anyone can register a society and its numbers, so each society's numbers have their own bound
    ELSIF v_soc IS NOT NULL AND (SELECT count(*) FROM otp_log WHERE society_id = v_soc AND status IN ('claimed', 'sent')
             AND created_at > timezone('utc'::text, now()) - interval '1 day')
          >= (2 * greatest((SELECT count(*) FROM units WHERE society_id = v_soc), 1) + 20) THEN
        v_reason := 'Too many codes for your society today — try again tomorrow';
    ELSIF v_known AND (SELECT count(*) FROM otp_log WHERE known AND status IN ('claimed', 'sent')
             AND created_at > timezone('utc'::text, now()) - interval '1 day') >= v_s.known_daily_cap THEN
        v_reason := 'Mobile login is busy right now — try again later';
    END IF;
    -- WhatsApp accepts a message for a number that is not on WhatsApp and never delivers it:
    -- an Indian number asking again soon after a WhatsApp code gets this one by SMS
    v_prefer_sms := NOT v_foreign AND EXISTS (
        SELECT 1 FROM otp_log WHERE mobile = v_m AND status = 'sent' AND channel = 'whatsapp'
          AND created_at > timezone('utc'::text, now()) - interval '10 minutes');

    INSERT INTO otp_log (mobile, society_id, known, foreign_number, status, reason)
    VALUES (v_m, v_soc, v_known, v_foreign, CASE WHEN v_reason IS NULL THEN 'claimed' ELSE 'refused' END, v_reason)
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('allowed', v_reason IS NULL, 'reason', v_reason,
        'log_id', CASE WHEN v_reason IS NULL THEN v_id END, 'foreign', v_foreign, 'known', v_known, 'prefer_sms', v_prefer_sms);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 037_platform.sql
CREATE OR REPLACE FUNCTION public.start_support_view(p_society_id UUID, p_reason TEXT)
RETURNS JSONB AS $$
DECLARE
    v_id UUID;
    v_name TEXT;
    v_live TIMESTAMPTZ;
    v_expires TIMESTAMPTZ := timezone('utc'::text, now()) + interval '1 hour';
BEGIN
    IF NOT is_platform_admin() THEN
        RAISE EXCEPTION 'Only the platform owner can open a society for support';
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 3 THEN
        RAISE EXCEPTION 'Say why you are opening this society';
    END IF;
    SELECT name INTO v_name FROM societies WHERE id = p_society_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Society not found';
    END IF;
    -- an hour already open is reused: no second notice to the committee
    SELECT id, expires_at INTO v_id, v_live FROM support_sessions
    WHERE society_id = p_society_id AND admin_id = auth.uid() AND expires_at > timezone('utc'::text, now())
    ORDER BY expires_at DESC LIMIT 1;
    IF FOUND THEN
        RETURN jsonb_build_object('session_id', v_id, 'expires_at', v_live, 'reused', true);
    END IF;
    INSERT INTO support_sessions (society_id, admin_id, reason, expires_at)
    VALUES (p_society_id, auth.uid(), trim(p_reason), v_expires) RETURNING id INTO v_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'support.view_started', 'support_session', v_id::text, jsonb_build_object('reason', trim(p_reason)));
    PERFORM notify_users(p_society_id, committee_admin_ids(p_society_id), 'support_view',
        'Hisho support viewed your society on ' || to_char(timezone('Asia/Kolkata', now()), 'DD Mon YYYY'),
        v_name || ' · read-only, for one hour. Reason: ' || trim(p_reason), NULL, v_id);
    RETURN jsonb_build_object('session_id', v_id, 'expires_at', v_expires);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 040_flat_requests.sql
CREATE OR REPLACE FUNCTION public.render_noc(p_request_id UUID, p_on DATE)
RETURNS JSONB AS $$
DECLARE
    v_r flat_requests%ROWTYPE;
    v_t noc_types%ROWTYPE;
    v_s societies%ROWTYPE;
    v_u units%ROWTYPE;
    v_dues NUMERIC;
    v_date TEXT := to_char(p_on, 'DD Mon YYYY');
    v_body TEXT;
    v_name TEXT;
    v_owners TEXT;
    v_issued_to TEXT;
    v_warnings JSONB := '[]'::jsonb;
BEGIN
    SELECT * INTO v_r FROM flat_requests WHERE id = p_request_id;
    SELECT * INTO v_t FROM noc_types WHERE id = v_r.noc_type_id;
    SELECT * INTO v_s FROM societies WHERE id = v_r.society_id;
    SELECT * INTO v_u FROM units WHERE id = v_r.unit_id;
    SELECT full_name INTO v_name FROM profiles WHERE id = v_r.applicant_id;
    -- the member on the letter is the flat's owner(s), whoever asked (the committee may ask on their behalf)
    SELECT string_agg(DISTINCT p.full_name, ' and ' ORDER BY p.full_name) INTO v_owners
    FROM society_memberships m JOIN profiles p ON p.id = m.user_id
    WHERE m.unit_id = v_r.unit_id AND m.is_active
      AND m.role IN ('resident_owner', 'society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member');
    v_owners := coalesce(v_owners,
        (SELECT nullif(trim(c.owner_name), '') FROM unit_owner_contacts c WHERE c.unit_id = v_r.unit_id),
        (SELECT o.owner_name FROM unit_ownerships o WHERE o.unit_id = v_r.unit_id AND o.to_date IS NULL));
    v_issued_to := CASE WHEN EXISTS (SELECT 1 FROM society_memberships m WHERE m.unit_id = v_r.unit_id
                                     AND m.user_id = v_r.applicant_id AND m.is_active) THEN v_name ELSE v_owners END;
    IF NOT EXISTS (SELECT 1 FROM opening_balances ob WHERE ob.society_id = v_r.society_id AND ob.status = 'approved')
       AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.society_id = v_r.society_id AND b.is_opening_balance) THEN
        v_warnings := v_warnings || to_jsonb('Opening balances are not entered yet, so dues from before Hisho are not counted.'::text);
    END IF;
    IF v_u.share_certificate_no IS NULL AND v_t.body LIKE '%{share_certificate_no}%' THEN
        v_warnings := v_warnings || to_jsonb('The share certificate number of this flat is not recorded.'::text);
    END IF;
    v_dues := flat_dues_on(v_r.unit_id, p_on);
    v_body := v_t.body;
    v_body := replace(v_body, '{addressee}', coalesce(nullif(v_r.details ->> 'addressee', ''), 'To whomsoever it may concern'));
    v_body := replace(v_body, '{society_name}', v_s.name);
    v_body := replace(v_body, '{registration_number}', coalesce(nullif(v_s.registration_number, ''), '—'));
    v_body := replace(v_body, '{society_address}', concat_ws(', ', nullif(v_s.address_line1, ''), nullif(v_s.address_line2, ''),
        nullif(v_s.city, ''), trim(coalesce(v_s.state, '') || ' ' || coalesce(v_s.pincode, ''))));
    v_body := replace(v_body, '{member_name}', coalesce(nullif(v_owners, ''), '—'));
    v_body := replace(v_body, '{applicant_name}', coalesce(nullif(v_name, ''), '—'));
    v_body := replace(v_body, '{flat}', flat_label(v_r.unit_id));
    v_body := replace(v_body, '{share_certificate_no}', coalesce(v_u.share_certificate_no, 'not recorded'));
    v_body := replace(v_body, '{dues_line}', CASE WHEN v_dues > 0
        THEN 'As per the society''s accounts in Hisho, dues of ' || inr_text(v_dues) || ' are outstanding as on ' || v_date || '.'
        ELSE 'As per the society''s accounts in Hisho, there are no dues outstanding as on ' || v_date || '.' END);
    v_body := replace(v_body, '{date}', v_date);
    v_body := replace(v_body, '{purpose}', coalesce(nullif(v_r.details ->> 'purpose', ''), '—'));
    RETURN jsonb_build_object('title', v_t.title, 'body', v_body, 'dues_amount', v_dues, 'type_name', v_t.name,
                              'signatory', v_t.signatory, 'issued_to', v_issued_to, 'flat_label', flat_label(v_r.unit_id), 'date', p_on,
                              'warnings', v_warnings);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- from 050_audit_fixes_2.sql
CREATE OR REPLACE FUNCTION public.change_committee_role(p_society_id UUID, p_user_id UUID, p_role TEXT)
RETURNS JSONB AS $$
DECLARE
    committee CONSTANT TEXT[] := ARRAY['society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member'];
    v_cm society_memberships%ROWTYPE;
    v_previous TEXT;
    v_society TEXT;
BEGIN
    IF NOT (is_platform_admin() OR has_society_role(p_society_id, ARRAY['society_admin', 'secretary', 'chairman'])) THEN
        RAISE EXCEPTION 'Only the Secretary or Chairman can change committee roles';
    END IF;
    IF p_role IS NOT NULL AND NOT (p_role = ANY(committee)) THEN
        RAISE EXCEPTION 'Choose Secretary, Chairman, Treasurer or Committee member';
    END IF;

    SELECT * INTO v_cm FROM society_memberships
    WHERE society_id = p_society_id AND user_id = p_user_id AND is_active AND role = ANY(committee)
    ORDER BY created_at LIMIT 1
    FOR UPDATE;
    v_previous := v_cm.role;

    IF p_role IS NULL THEN
        IF v_cm.id IS NULL THEN
            RAISE EXCEPTION 'They are not on the committee';
        END IF;
        -- 050: a committee row that also holds their flat keeps the flat: it becomes the flat's owner row
        IF v_cm.unit_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM society_memberships
            WHERE society_id = p_society_id AND user_id = p_user_id AND unit_id = v_cm.unit_id AND is_active AND id <> v_cm.id) THEN
            UPDATE society_memberships SET role = 'resident_owner', is_accountant = false, updated_at = timezone('utc'::text, now())
            WHERE id = v_cm.id;
        ELSE
            UPDATE society_memberships SET is_active = false, updated_at = timezone('utc'::text, now()) WHERE id = v_cm.id;
        END IF;
    ELSIF v_cm.id IS NOT NULL THEN
        IF v_cm.role = p_role THEN
            RETURN jsonb_build_object('user_id', p_user_id, 'role', p_role, 'previous_role', v_previous);
        END IF;
        UPDATE society_memberships SET role = p_role, updated_at = timezone('utc'::text, now()) WHERE id = v_cm.id;
    ELSE
        IF NOT EXISTS (SELECT 1 FROM society_memberships WHERE society_id = p_society_id AND user_id = p_user_id AND is_active) THEN
            RAISE EXCEPTION 'Only members of this society can join the committee: invite them first';
        END IF;
        INSERT INTO society_memberships (society_id, user_id, role, unit_id, is_active)
        VALUES (p_society_id, p_user_id, p_role, NULL, true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM society_memberships
                   WHERE society_id = p_society_id AND is_active AND role IN ('society_admin', 'secretary', 'chairman')) THEN
        RAISE EXCEPTION 'The society needs a Secretary or Chairman: choose the new one before this change';
    END IF;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (p_society_id, auth.uid(), 'member.role_changed', 'society_membership', coalesce(v_cm.id::text, p_user_id::text),
            jsonb_build_object('user_id', p_user_id, 'role', v_previous),
            jsonb_build_object('user_id', p_user_id, 'role', p_role));

    IF p_user_id IS DISTINCT FROM auth.uid() THEN
        SELECT name INTO v_society FROM societies WHERE id = p_society_id;
        PERFORM notify_users(p_society_id, ARRAY[p_user_id], 'committee_role',
            CASE WHEN p_role IS NULL THEN 'You are no longer on the committee of ' || v_society
                 ELSE 'You are now ' || role_title(p_role) || ' of ' || v_society END,
            CASE WHEN p_role IS NULL THEN 'Your flat and payments stay as they are.'
                 ELSE 'Open Hisho to see what your role can do.' END,
            'home');
    END IF;

    RETURN jsonb_build_object('user_id', p_user_id, 'role', p_role, 'previous_role', v_previous);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql
CREATE OR REPLACE FUNCTION public.book_import_targets(p_import_id UUID)
RETURNS TABLE (row_no INT, name TEXT, head TEXT, target TEXT, code TEXT, unit_id UUID, vendor_id UUID, action TEXT, problem TEXT) AS $$
    WITH imp AS (
        SELECT b.id, b.society_id, b.fy_start, b.ledger_map FROM book_imports b WHERE b.id = p_import_id
    ),
    acc AS (
        SELECT a.code::text AS code, a.name::text AS name, a.is_active, import_norm(a.name) AS norm, account_group_key(a.group_id) AS gkey
        FROM accounts a JOIN imp ON a.society_id = imp.society_id
    ),
    ven AS (
        SELECT import_norm(v.name) AS norm, count(*) AS n, (array_agg(v.id))[1] AS id
        FROM vendors v JOIN imp ON v.society_id = imp.society_id
        GROUP BY 1
    ),
    -- the same index import_flat_unit reads, built once and joined on the Member rows' normalised Flat cell
    flats AS MATERIALIZED (
        SELECT f.k, f.unit_id FROM imp CROSS JOIN LATERAL import_flat_index(imp.society_id) f
    ),
    lrows AS (
        SELECT l.*, import_head_group(l.head) AS gkey,
               l.row_no > min(l.row_no) OVER (PARTITION BY l.norm) AS dup,
               CASE WHEN l.head = 'member' THEN import_norm(coalesce(l.flat_label, l.name)) END AS flat_norm,
               CASE WHEN l.head = 'fixed_asset' THEN import_norm(l.asset_type) END AS asset_norm
        FROM book_import_ledgers l WHERE l.import_id = p_import_id
    ),
    resolved AS (
        SELECT r.*, imp.society_id, imp.fy_start, led.code AS led_code, led.name AS led_name, led.gkey AS led_gkey,
               led.is_active AS led_active, flat.unit_id AS unit, ven.n AS ven_n, ven.id AS ven_id, ast.code AS asset_code
        FROM lrows r
        CROSS JOIN imp
        LEFT JOIN flats flat ON flat.k = r.flat_norm
        -- a ledger head: the CA's mapping wins, else a ledger of the same name (active, under the head's group, first)
        LEFT JOIN LATERAL (
            SELECT a.code, a.name, a.gkey, a.is_active FROM acc a
            WHERE r.gkey IS NOT NULL AND (a.code = imp.ledger_map ->> r.norm OR a.norm = r.norm)
            ORDER BY coalesce(a.code = imp.ledger_map ->> r.norm, false) DESC, a.is_active DESC,
                     coalesce(a.gkey = r.gkey, false) DESC, a.code
            LIMIT 1
        ) led ON true
        LEFT JOIN ven ON r.head = 'vendor' AND ven.norm = r.norm
        -- a fixed asset: the asset-type ledger of that name (the template lists asset_ledgers() names)
        LEFT JOIN LATERAL (
            SELECT a.code FROM acc a
            WHERE r.asset_norm <> '' AND a.norm = r.asset_norm AND a.is_active AND a.gkey = 'fixed_assets' AND a.code <> '1590'
            ORDER BY a.code
            LIMIT 1
        ) ast ON true
    ),
    judged AS (
        SELECT x.*,
            CASE
                -- chart_name's rule: the approval makes ledgers, vendors and assets by these names
                WHEN length(x.name) NOT BETWEEN 2 AND 128 THEN 'A name must be 2 to 128 characters'
                -- names are matched by their letters and digits: one with none matches nothing (and every other such name)
                WHEN x.norm = '' THEN 'Enter a ledger name with letters or digits'
                WHEN x.dup THEN format('Two ledgers are named "%s"', x.name)
                WHEN x.head = 'member' AND x.unit IS NULL THEN format('Flat "%s" is not in Hisho', coalesce(x.flat_label, x.name))
                WHEN x.head = 'vendor' AND x.ven_n > 1 THEN format('Two vendors in Hisho are named "%s"', x.name)
                WHEN x.led_code IS NOT NULL AND x.led_gkey IS DISTINCT FROM x.gkey THEN
                    format('"%s" is already a %s ledger in Hisho: choose that head, or map it to another ledger', x.led_name,
                           (SELECT g.name FROM account_groups g WHERE g.society_id = x.society_id AND g.system_key = x.led_gkey))
                -- the approval posts straight to the ledger, and an inactive one takes no entries
                WHEN x.led_code IS NOT NULL AND NOT x.led_active THEN
                    format('"%s" is inactive in Hisho: activate it or map it to another ledger', x.led_name)
                WHEN x.head = 'fixed_asset' AND x.asset_code IS NULL THEN 'Choose an asset type from the list'
                WHEN x.head = 'fixed_asset' AND (x.opening < 0 OR x.opening < x.acc_dep) THEN
                    'A fixed asset''s opening is its cost, a debit at least its accumulated depreciation'
                WHEN x.head = 'fixed_asset' AND x.opening <> 0 AND (x.put_to_use IS NULL OR x.put_to_use >= x.fy_start) THEN
                    format('Enter the put-to-use date (on or before %s)', to_char(x.fy_start - 1, 'DD-Mon-YYYY'))
                WHEN x.head IN ('income', 'expense') AND x.opening <> 0 THEN 'Income and expense ledgers have no opening balance'
            END AS problem,
            CASE
                WHEN x.gkey IS NOT NULL THEN coalesce('L:' || x.led_code, 'N:' || x.norm)
                WHEN x.head = 'member' THEN 'F:' || x.unit
                WHEN x.head = 'vendor' THEN CASE WHEN x.ven_n = 1 THEN 'V:' || x.ven_id ELSE 'W:' || x.norm END
                WHEN x.head = 'fixed_asset' THEN 'A:' || x.asset_code
                ELSE 'L:1590'
            END AS target
        FROM resolved x
    )
    SELECT j.row_no, j.name, j.head::text, j.target,
           CASE WHEN j.gkey IS NOT NULL THEN j.led_code WHEN j.head = 'fixed_asset' THEN j.asset_code WHEN j.head = 'acc_dep' THEN '1590' END,
           j.unit,
           CASE WHEN j.ven_n = 1 THEN j.ven_id END,
           CASE WHEN j.problem IS NOT NULL THEN 'problem' WHEN j.target ~ '^[NW]:' THEN 'create' ELSE 'match' END,
           j.problem
    FROM judged j
    ORDER BY j.row_no
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql
CREATE OR REPLACE FUNCTION public.book_import_problem_list(p_import_id UUID, p_targets JSONB)
RETURNS TABLE (sheet TEXT, row_no INT, message TEXT, ord BIGINT) AS $$
    WITH imp AS (
        SELECT b.* FROM book_imports b WHERE b.id = p_import_id
    ),
    led AS (
        SELECT l.* FROM book_import_ledgers l WHERE l.import_id = p_import_id
    ),
    heads AS (  -- the head of each ledger name (its first row)
        SELECT DISTINCT ON (l.norm) l.norm, l.head FROM led l ORDER BY l.norm, l.row_no
    ),
    lines AS (
        SELECT li.*, h.head FROM book_import_lines li LEFT JOIN heads h ON h.norm = li.norm WHERE li.import_id = p_import_id
    ),
    found AS (
        -- File
        SELECT 0 AS sheet_no, NULL::int AS row_no, 1 AS seq, 'Opening balances are already in the books for this society' AS message
        FROM imp
        WHERE EXISTS (SELECT 1 FROM opening_balances ob WHERE ob.society_id = imp.society_id AND ob.status IN ('submitted', 'approved'))
           OR EXISTS (SELECT 1 FROM journal_entries j WHERE j.society_id = imp.society_id AND j.reference_event_type LIKE 'opening.%')
        UNION ALL
        SELECT 0, NULL, 2, format('Hisho already has entries dated on or before %s: choose an earlier cut-off date', to_char(imp.as_of, 'DD-Mon-YYYY'))
        FROM imp
        WHERE EXISTS (SELECT 1 FROM journal_entries j WHERE j.society_id = imp.society_id AND j.entry_date <= imp.as_of
                      AND coalesce(j.reference_event_type, '') NOT LIKE 'import.%')
        UNION ALL
        -- the openings are dated the 31 March before the year starts, so a lock on that day blocks them too
        SELECT 0, NULL, 3, format('The books up to %s are locked', to_char(books_locked_until(imp.society_id), 'DD-Mon-YYYY'))
        FROM imp
        WHERE books_locked_until(imp.society_id) >= imp.fy_start - 1
        UNION ALL
        -- the opening dues go on a one-day cycle on go-live, and a society has one cycle per period: a one-day charge
        -- (042 charge_flat) billed on that day holds it (an undone import's cycle, or one whose bills are all
        -- cancelled, is taken over: import_dues_cycle)
        SELECT 0, NULL, 4, format('A one-day bill already exists on %s (the day after the cut-off): choose another cut-off date or cancel that bill',
                                  to_char(imp.as_of + 1, 'DD-Mon-YYYY'))
        FROM imp
        WHERE EXISTS (SELECT 1 FROM billing_cycles c
                      JOIN bills bl ON bl.society_id = c.society_id AND bl.cycle_id = c.id AND bl.status <> 'cancelled'
                      WHERE c.society_id = imp.society_id AND c.period_start = imp.as_of + 1 AND c.period_end = imp.as_of + 1
                        AND c.book_import_id IS DISTINCT FROM imp.id
                        AND NOT EXISTS (SELECT 1 FROM book_imports u WHERE u.id = c.book_import_id AND u.status = 'undone'))
        UNION ALL
        SELECT 0, NULL, 5, 'The opening balances do not balance: debits and credits differ by ' || money_text(sum(l.opening))
        FROM led l
        HAVING sum(l.opening) <> 0
        UNION ALL
        SELECT 0, NULL, 6, format('Accumulated depreciation openings (%s) do not equal the Accumulated depreciation column (%s)',
                                  money_text(-sum(l.opening) FILTER (WHERE l.head = 'acc_dep')),
                                  money_text(sum(l.acc_dep) FILTER (WHERE l.head = 'fixed_asset')))
        FROM led l
        HAVING coalesce(-sum(l.opening) FILTER (WHERE l.head = 'acc_dep'), 0) <> coalesce(sum(l.acc_dep) FILTER (WHERE l.head = 'fixed_asset'), 0)
        UNION ALL
        -- Ledgers
        SELECT 1, t.row_no, 1, t.problem
        FROM jsonb_to_recordset(coalesce(p_targets, '[]'::jsonb)) AS t(row_no INT, problem TEXT)
        WHERE t.problem IS NOT NULL
        UNION ALL
        -- Transactions
        SELECT 2, li.row_no, 1, format('Ledger "%s" is not in the Ledgers sheet', li.ledger_name)
        FROM lines li WHERE li.head IS NULL
        UNION ALL
        SELECT 2, li.row_no, 2, format('Date must be between %s and %s', to_char(imp.fy_start, 'DD-Mon-YYYY'), to_char(imp.as_of, 'DD-Mon-YYYY'))
        FROM lines li CROSS JOIN imp WHERE li.entry_date < imp.fy_start OR li.entry_date > imp.as_of
        UNION ALL
        SELECT 2, min(li.row_no), 3,
               format('Voucher %s does not balance: debits and credits differ by %s',
                      concat_ws(' ', (array_agg(li.voucher_type ORDER BY li.row_no))[1], li.voucher_no) || ' of ' || to_char(li.entry_date, 'DD-Mon-YYYY'),
                      money_text(sum(li.amount)))
        FROM lines li
        GROUP BY li.entry_date, lower(coalesce(li.voucher_type, '')), li.voucher_no
        HAVING sum(li.amount) <> 0
        UNION ALL
        -- the register keeps depreciation and sales; only purchases come in
        SELECT 2, li.row_no, 4, 'Record depreciation or a sale in the asset register after go-live'
        FROM lines li WHERE (li.head = 'fixed_asset' AND li.amount < 0) OR (li.head = 'acc_dep' AND li.amount <> 0)
    )
    SELECT CASE f.sheet_no WHEN 0 THEN 'File' WHEN 1 THEN 'Ledgers' ELSE 'Transactions' END, f.row_no, f.message,
           row_number() OVER (ORDER BY f.sheet_no, f.row_no NULLS FIRST, f.seq)
    FROM found f
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql
CREATE OR REPLACE FUNCTION public.book_import_match_of(p_import_id UUID, p_targets JSONB, p_problem_count BIGINT)
RETURNS JSONB AS $$
    WITH imp AS (
        SELECT b.society_id, b.as_of FROM book_imports b WHERE b.id = p_import_id
    ),
    led AS (    -- each Ledgers row with its target
        SELECT l.row_no, l.name, l.norm, l.head, l.opening, t.target
        FROM book_import_ledgers l
        JOIN jsonb_to_recordset(coalesce(p_targets, '[]'::jsonb)) AS t(row_no INT, target TEXT) ON t.row_no = l.row_no
        WHERE l.import_id = p_import_id
    ),
    names AS (  -- a ledger name's target: its first row's
        SELECT DISTINCT ON (l.norm) l.norm, l.target FROM led l ORDER BY l.norm, l.row_no
    ),
    lines AS (
        SELECT n.target, li.row_no, li.entry_date, li.voucher_type, li.voucher_no, li.amount
        FROM book_import_lines li JOIN names n ON n.norm = li.norm
        WHERE li.import_id = p_import_id AND li.entry_date <= (SELECT imp.as_of FROM imp)
    ),
    moved AS (
        SELECT li.target, sum(li.amount) AS amount FROM lines li GROUP BY li.target
    ),
    ours AS (
        SELECT l.target, min(l.row_no) AS first_row, array_agg(l.name ORDER BY l.row_no) AS old_names, sum(l.opening) AS opening
        FROM led l GROUP BY l.target
    ),
    theirs AS (
        SELECT x.target, min(x.row_no) AS first_row, array_agg(x.name ORDER BY x.row_no) AS old_names, sum(x.amount) AS amount
        FROM (
            SELECT CASE WHEN n.norm IS NULL THEN 'X:' || tb.norm ELSE n.target END AS target, tb.row_no, tb.name, tb.amount
            FROM book_import_tb tb LEFT JOIN names n ON n.norm = tb.norm
            WHERE tb.import_id = p_import_id
        ) x
        GROUP BY x.target
    ),
    joined AS (
        SELECT coalesce(o.target, th.target) AS key, o.first_row, th.first_row AS tb_row,
               coalesce(o.old_names, th.old_names) AS old_names, th.amount AS theirs,
               CASE WHEN o.target IS NOT NULL THEN o.opening + coalesce(mv.amount, 0) END AS ours
        FROM ours o
        FULL JOIN theirs th ON th.target = o.target
        LEFT JOIN moved mv ON mv.target = o.target
    ),
    rated AS (
        SELECT d.*,
               CASE WHEN d.difference = 0 THEN 'match' WHEN d.ours IS NULL THEN 'only_theirs'
                    WHEN d.theirs IS NULL THEN 'only_ours' ELSE 'mismatch' END AS status
        FROM (SELECT j.*, coalesce(j.theirs, 0) - coalesce(j.ours, 0) AS difference FROM joined j) d
    ),
    -- every mismatch's difference by key, in one value worked out once, so the lines are read once
    -- (a join of the mismatches to the lines can read every line once per mismatch)
    wanted AS (
        SELECT jsonb_object_agg(r.key, abs(r.difference)) AS diff FROM rated r WHERE r.status = 'mismatch'
    ),
    -- a mismatch's earliest line whose amount is the difference (missing or twice), else half of it (swapped)
    explained AS (
        SELECT DISTINCT ON (c.target) c.target AS key, abs(c.amount) = c.want AS once, c.amount,
               concat_ws(' ', c.voucher_type, c.voucher_no) || ' of ' || to_char(c.entry_date, 'DD-Mon-YYYY') AS voucher
        FROM (SELECT li.*, ((SELECT w.diff FROM wanted w) ->> li.target)::numeric AS want FROM lines li) c
        WHERE c.want IN (abs(c.amount), 2 * abs(c.amount))
        ORDER BY c.target, abs(c.amount) = c.want DESC, c.entry_date, c.row_no
    ),
    -- what Hisho calls each flat, by party_name's rule ('Flat 101'; 'Flat A-101' when another wing has a 101),
    -- worked out once for the society rather than once per flat
    flat_names AS (
        SELECT 'F:' || u.id AS key,
               'Flat ' || CASE WHEN count(*) OVER (PARTITION BY u.unit_number) > 1 THEN w.name || '-' ELSE '' END || u.unit_number AS name
        FROM units u JOIN wings w ON w.id = u.wing_id
        WHERE u.society_id = (SELECT imp.society_id FROM imp)
    ),
    shown AS (
        SELECT r.*,
            CASE
                WHEN r.key ~ '^[LA]:' THEN (SELECT a.name FROM accounts a WHERE a.society_id = imp.society_id AND a.code = substr(r.key, 3))
                WHEN r.key LIKE 'F:%' THEN f.name
                WHEN r.key LIKE 'V:%' THEN party_name(imp.society_id, 'vendor', substr(r.key, 3))
                ELSE r.old_names[1]
            END AS name,
            CASE r.status
                WHEN 'only_theirs' THEN format('"%s" is not in the Ledgers sheet', r.old_names[1])
                WHEN 'only_ours' THEN 'The old trial balance does not list this'
                WHEN 'mismatch' THEN CASE
                    WHEN e.once THEN format('Voucher %s (%s) may be missing here or entered twice', e.voucher, money_text(e.amount))
                    WHEN e.key IS NOT NULL THEN format('Debit and credit may be swapped on voucher %s', e.voucher)
                    ELSE 'Compare this ledger''s statement with the old software'
                END
            END AS hint
        FROM rated r
        CROSS JOIN imp
        LEFT JOIN explained e ON e.key = r.key
        LEFT JOIN flat_names f ON f.key = r.key
    ),
    summed AS (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'key', s.key, 'name', s.name, 'old_names', to_jsonb(s.old_names), 'theirs', s.theirs, 'ours', s.ours,
                   'difference', s.difference, 'status', s.status, 'hint', s.hint
               ) ORDER BY s.status = 'match', s.first_row NULLS LAST, s.tb_row), '[]'::jsonb) AS rows,
               coalesce(sum(s.ours) FILTER (WHERE s.ours > 0), 0) AS our_debit,
               coalesce(-sum(s.ours) FILTER (WHERE s.ours < 0), 0) AS our_credit,
               coalesce(sum(abs(s.difference)), 0) AS total_difference,
               -- a round-off cannot change the asset register
               coalesce(bool_or(s.difference <> 0 AND (s.key LIKE 'A:%' OR s.key = 'L:1590')), false) AS asset_differs,
               -- the Round Off line approval would post: what balances the targets' moves to the old figures
               coalesce(-sum(s.difference) FILTER (WHERE s.key NOT LIKE 'X:%'), 0) AS round_off
        FROM shown s
    ),
    their_tb AS (  -- the old trial balance's own totals, row by row
        SELECT coalesce(sum(tb.amount) FILTER (WHERE tb.amount > 0), 0) AS debit,
               coalesce(-sum(tb.amount) FILTER (WHERE tb.amount < 0), 0) AS credit
        FROM book_import_tb tb WHERE tb.import_id = p_import_id
    ),
    -- a round-off goes to an active income or expense ledger named Round Off (any spelling), already in Hisho
    -- or made from a Ledgers row; else to a new 'Round Off' in Expenses, which another ledger of that name stops
    -- (ledger names are unique)
    round_off_home AS (
        SELECT CASE
            WHEN EXISTS (SELECT 1 FROM accounts a WHERE a.society_id = imp.society_id AND a.is_active
                         AND a.type IN ('income', 'expense') AND import_norm(a.name) = 'roundoff')
              OR EXISTS (SELECT 1 FROM led l WHERE l.target = 'N:roundoff' AND l.head IN ('income', 'expense')) THEN NULL
            WHEN EXISTS (SELECT 1 FROM accounts a WHERE a.society_id = imp.society_id AND lower(a.name) = 'round off'
                         AND a.type NOT IN ('income', 'expense'))
              OR EXISTS (SELECT 1 FROM led l WHERE l.target = 'N:roundoff' AND lower(l.name) = 'round off') THEN
                'A ledger named "Round Off" already exists outside Income and Expenses: rename it before importing'
            WHEN EXISTS (SELECT 1 FROM accounts a WHERE a.society_id = imp.society_id AND lower(a.name) = 'round off') THEN
                '"Round Off" is inactive in Hisho: activate it before importing'
        END AS blocker
        FROM imp
    )
    SELECT jsonb_build_object(
        'rows', s.rows,
        'their_debit', t.debit, 'their_credit', t.credit, 'our_debit', s.our_debit, 'our_credit', s.our_credit,
        'total_difference', s.total_difference,
        'can_submit', p_problem_count IS NOT DISTINCT FROM 0 AND s.total_difference <= 1 AND NOT s.asset_differs
                      AND (s.round_off = 0 OR h.blocker IS NULL),
        'blocker', CASE
            WHEN p_problem_count IS DISTINCT FROM 0 THEN 'Fix the problems first'
            WHEN s.total_difference > 1 THEN format('The trial balance does not match: differences add up to %s', money_text(s.total_difference))
            WHEN s.asset_differs THEN 'Fixed assets must match the old trial balance exactly'
            WHEN s.round_off <> 0 THEN h.blocker
        END)
    FROM summed s CROSS JOIN their_tb t CROSS JOIN round_off_home h
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- from 046_books_import.sql
CREATE OR REPLACE FUNCTION public.import_add_ledger(p_society_id UUID, p_group_key TEXT, p_name TEXT)
RETURNS TEXT AS $$
DECLARE
    v_group account_groups%ROWTYPE;
    v_name TEXT;
    v_digit TEXT;
    v_next INT;
    v_code TEXT;
BEGIN
    v_name := chart_name(p_name);
    SELECT * INTO v_group FROM account_groups WHERE society_id = p_society_id AND system_key = p_group_key;
    IF v_group.id IS NULL THEN
        RAISE EXCEPTION 'Choose a group of this society';
    END IF;
    IF NOT group_allows_ledgers(v_group.id) THEN
        RAISE EXCEPTION 'Ledgers in % are created by Hisho automatically', v_group.name;
    END IF;

    v_digit := CASE v_group.nature
        WHEN 'asset' THEN '1' WHEN 'liability' THEN '2' WHEN 'equity' THEN '3'
        WHEN 'income' THEN '4' ELSE '5' END;

    -- Serialize code generation per society
    PERFORM 1 FROM societies WHERE id = p_society_id FOR UPDATE;
    SELECT coalesce(max(substr(code, 3)::int), 0) + 1 INTO v_next
    FROM accounts WHERE society_id = p_society_id AND code ~ ('^' || v_digit || 'C[0-9]{3}$');
    IF v_next > 999 THEN
        RAISE EXCEPTION 'This society has reached 999 ledgers of this nature';
    END IF;
    v_code := v_digit || 'C' || lpad(v_next::text, 3, '0');

    BEGIN
        INSERT INTO accounts (society_id, code, name, type, group_id, is_system)
        VALUES (p_society_id, v_code, v_name, v_group.nature, v_group.id, false);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'A ledger named % already exists', v_name;
    END;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'chart.ledger_created', 'ledger', v_code,
            jsonb_build_object('code', v_code, 'name', v_name, 'group', v_group.name, 'source', 'import'));
    RETURN v_code;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 053_year_close.sql
CREATE OR REPLACE FUNCTION public.ensure_prior_period_ledger(p_society_id UUID)
RETURNS VOID AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND code = '5950') THEN
        RETURN;
    END IF;
    INSERT INTO accounts (society_id, code, name, type, group_id, is_system)
    VALUES (p_society_id, '5950',
            CASE WHEN EXISTS (SELECT 1 FROM accounts WHERE society_id = p_society_id AND lower(name) = 'prior period items')
                 THEN 'Prior Period Items (Hisho)' ELSE 'Prior Period Items' END,
            'expense', default_account_group(p_society_id, '5950', 'expense'), true)
    ON CONFLICT DO NOTHING;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 054_no_free_plan.sql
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
        RAISE EXCEPTION 'This society''s Hisho plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- from 054_no_free_plan.sql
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
        RAISE EXCEPTION 'This society''s Hisho plan has ended. The committee can choose a plan in Plan & billing.';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- privileges, as they were
REVOKE ALL ON FUNCTION public.unlock_financial_year(UUID, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unlock_financial_year(UUID, DATE, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.subscription_quote(UUID, TEXT, TEXT, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.subscription_quote(UUID, TEXT, TEXT, NUMERIC) TO authenticated;
REVOKE ALL ON FUNCTION public.choose_plan(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.choose_plan(UUID, TEXT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.apply_platform_invoice_payment(UUID, TEXT, TEXT, DATE, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.society_plan(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.society_plan(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.attach_gateway_order(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attach_gateway_order(UUID, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.update_account_group(UUID, TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_ledger(UUID, UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_ledger(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_account_group(UUID, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_ledger(UUID, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_ledger(UUID, TEXT, TEXT, UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.set_bill_type_active(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_bill_type_active(UUID, TEXT, BOOLEAN) TO authenticated;
REVOKE ALL ON FUNCTION public.otp_claim(TEXT) FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.otp_claim(TEXT) TO service_role';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.start_support_view(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_support_view(UUID, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.render_noc(UUID, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_committee_role(UUID, UUID, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.book_import_targets(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_problem_list(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_match_of(UUID, JSONB, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_add_ledger(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ensure_prior_period_ledger(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_plan_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_plan_guard_via() FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- B. STORED TEXT
-- ============================================================================
-- The seller on new plan invoices, unless the platform admin already set a real name
UPDATE platform_settings SET value = jsonb_set(value, '{seller_name}', to_jsonb('Hisho'::text))
WHERE key = 'billing' AND value ->> 'seller_name' = 'Sahvaas';

-- Unpaid plan invoices: paying one books the bill to the vendor of the invoice's seller name (below)
UPDATE platform_invoices SET seller = jsonb_set(seller, '{name}', to_jsonb('Hisho'::text))
WHERE status = 'issued' AND seller ->> 'name' = 'Sahvaas';

-- A society's vendor made by an earlier plan payment (names are matched case-insensitively there)
UPDATE vendors v SET name = 'Hisho'
WHERE v.name = 'Sahvaas'
  AND NOT EXISTS (SELECT 1 FROM vendors o WHERE o.society_id = v.society_id AND lower(o.name) = 'hisho');

-- 5950 made beside a society's own 'Prior Period Items' ledger (names are unique per society, any case)
UPDATE accounts a SET name = 'Prior Period Items (Hisho)'
WHERE a.code = '5950' AND a.name = 'Prior Period Items (Sahvaas)'
  AND NOT EXISTS (SELECT 1 FROM accounts o WHERE o.society_id = a.society_id AND lower(o.name) = 'prior period items (hisho)');

-- Notices still in people's inboxes
UPDATE notifications SET title = replace(title, 'Sahvaas support viewed', 'Hisho support viewed')
WHERE kind = 'support_view' AND title LIKE 'Sahvaas support viewed %';
UPDATE notifications SET body = 'Open Hisho to see what your role can do.'
WHERE kind = 'committee_role' AND body = 'Open Sahvaas to see what your role can do.';

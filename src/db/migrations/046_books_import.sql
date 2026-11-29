-- ============================================================================
-- 046 BOOKS IMPORT: a society's year so far, voucher by voucher, from Excel
--   The CA or the society's Accountant uploads the Sahvaas import template
--   (Ledgers with their 31 March openings, every voucher up to the cut-off date
--   D, and the old trial balance on D). The rows wait in a draft; Sahvaas names
--   what each ledger row becomes and lists every problem by sheet and row.
--   Amounts: debit positive, credit negative.
--   1. Draft tables (written only through the functions below)
--   2. Helpers: names, flats, heads
--   3. Name resolution: what each Ledgers row becomes
--   4. Problems
--   5. Template data, upload and mapping
--   6. Read: books_import()
--   7. Trial balance match
--   8. Submit and withdraw
--   9. Approval: the vouchers posted, go-live and the committee's decision
--  10. The summary opening (026) and year locks know the import
--  11. Corrections: an imported voucher reversed and posted again, dues kept in step
--  12. Undo: the import taken back while nothing in the app depends on it
-- ============================================================================

-- ============================================================================
-- 1. DRAFT TABLES
-- ============================================================================
CREATE TABLE IF NOT EXISTS book_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    society_id UUID NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
    status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'undone')),
    as_of DATE NOT NULL,
    fy_start DATE NOT NULL,
    file_name TEXT,
    ledger_map JSONB NOT NULL DEFAULT '{}'::jsonb, -- the CA's choices: normalised ledger name -> ledger code
    prepared_by UUID REFERENCES profiles(id),
    submitted_by UUID REFERENCES profiles(id),
    submitted_at TIMESTAMPTZ,
    decided_by UUID REFERENCES profiles(id),
    decided_at TIMESTAMPTZ,
    decision_note TEXT,
    undone_by UUID REFERENCES profiles(id),
    undone_at TIMESTAMPTZ,
    undo_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);
-- One import at a time; an undone one makes way for the next
CREATE UNIQUE INDEX IF NOT EXISTS uq_book_import_society ON book_imports (society_id) WHERE status <> 'undone';

-- What an approved import made in the app's own registers: the opening dues cycle, held advances, opening payables,
-- assets (here, before the checks below read the cycle's)
ALTER TABLE billing_cycles ADD COLUMN IF NOT EXISTS book_import_id UUID REFERENCES book_imports(id);
ALTER TABLE opening_advances ADD COLUMN IF NOT EXISTS book_import_id UUID REFERENCES book_imports(id);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS book_import_id UUID REFERENCES book_imports(id);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS book_import_id UUID REFERENCES book_imports(id);

CREATE TABLE IF NOT EXISTS book_import_ledgers (
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    row_no INT NOT NULL,
    name TEXT NOT NULL,
    norm TEXT NOT NULL,
    head VARCHAR(16) NOT NULL CHECK (head IN ('income', 'expense', 'bank', 'cash', 'fund', 'duties_taxes', 'other_liability',
                                              'investment', 'loans_advances', 'other_asset', 'member', 'vendor', 'fixed_asset', 'acc_dep')),
    flat_label TEXT,
    asset_type TEXT,
    put_to_use DATE,
    acc_dep NUMERIC(14,2) NOT NULL DEFAULT 0,
    opening NUMERIC(14,2) NOT NULL DEFAULT 0,
    PRIMARY KEY (import_id, row_no)
);

CREATE TABLE IF NOT EXISTS book_import_lines (
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    row_no INT NOT NULL,
    entry_date DATE NOT NULL,
    voucher_type TEXT,
    voucher_no TEXT NOT NULL,
    ledger_name TEXT NOT NULL,
    norm TEXT NOT NULL,
    amount NUMERIC(14,2) NOT NULL,
    narration TEXT,
    reference TEXT,
    PRIMARY KEY (import_id, row_no)
);

CREATE TABLE IF NOT EXISTS book_import_tb (
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    row_no INT NOT NULL,
    name TEXT NOT NULL,
    norm TEXT NOT NULL,
    amount NUMERIC(14,2) NOT NULL,
    PRIMARY KEY (import_id, row_no)
);

ALTER TABLE book_imports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_imports_select ON book_imports;
CREATE POLICY book_imports_select ON book_imports
    FOR SELECT USING (can_view_financials(society_id) OR can_manage_accounts(society_id));

ALTER TABLE book_import_ledgers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_ledgers_select ON book_import_ledgers;
CREATE POLICY book_import_ledgers_select ON book_import_ledgers
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));

ALTER TABLE book_import_lines ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_lines_select ON book_import_lines;
CREATE POLICY book_import_lines_select ON book_import_lines
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));

ALTER TABLE book_import_tb ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_tb_select ON book_import_tb;
CREATE POLICY book_import_tb_select ON book_import_tb
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));

REVOKE INSERT, UPDATE, DELETE ON book_imports, book_import_ledgers, book_import_lines, book_import_tb FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 2. HELPERS
-- ============================================================================
-- Names match ignoring case, spaces and punctuation: letters and digits of any script are kept (a Devanagari
-- name is not stripped to nothing)
CREATE OR REPLACE FUNCTION public.import_norm(p TEXT)
RETURNS TEXT AS $$
    SELECT lower(regexp_replace(coalesce(p, ''), '[^[:alnum:]]', '', 'g'))
$$ LANGUAGE sql IMMUTABLE;

-- What Sahvaas calls a flat, without "Flat ": '101', or 'A-101' when another wing has a 101
CREATE OR REPLACE FUNCTION public.import_flat_label(p_unit_id UUID)
RETURNS TEXT AS $$
    SELECT regexp_replace(party_name(u.society_id, 'flat', u.id::text), '^Flat ', '')
    FROM units u WHERE u.id = p_unit_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- Every normalised name a Flat cell may give a flat, once each: its number or its wing and number, with or
-- without "Flat" (so its label, '101' or 'A-101', and what Sahvaas shows, 'Flat 101', all match).
-- unit_id is NULL when the name fits several flats (101 in two wings).
CREATE OR REPLACE FUNCTION public.import_flat_index(p_society_id UUID)
RETURNS TABLE (k TEXT, unit_id UUID) AS $$
    SELECT x.k, CASE WHEN count(DISTINCT u.id) = 1 THEN (array_agg(u.id))[1] END
    FROM units u
    JOIN wings w ON w.id = u.wing_id
    CROSS JOIN LATERAL unnest(ARRAY[import_norm(u.unit_number), import_norm(w.name || u.unit_number)]) AS n(k)
    CROSS JOIN LATERAL (VALUES (n.k), ('flat' || n.k)) AS x(k)
    WHERE u.society_id = p_society_id AND n.k <> ''
    GROUP BY x.k
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The flat a Flat cell names: by its label, by its number when unique, or by wing and number. NULL when none or several.
CREATE OR REPLACE FUNCTION public.import_flat_unit(p_society_id UUID, p_label TEXT)
RETURNS UUID AS $$
    SELECT f.unit_id FROM import_flat_index(p_society_id) f WHERE f.k = import_norm(p_label)
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The group (system_key) a ledger head's ledgers sit under; NULL for members, vendors and fixed assets
CREATE OR REPLACE FUNCTION public.import_head_group(p_head TEXT)
RETURNS TEXT AS $$
    SELECT CASE p_head
        WHEN 'income' THEN 'income'
        WHEN 'expense' THEN 'expenses'
        WHEN 'bank' THEN 'bank_accounts'
        WHEN 'cash' THEN 'cash_in_hand'
        WHEN 'fund' THEN 'capital_funds'
        WHEN 'duties_taxes' THEN 'duties_taxes'
        WHEN 'other_liability' THEN 'current_liabilities'
        WHEN 'investment' THEN 'investments'
        WHEN 'loans_advances' THEN 'loans_advances'
        WHEN 'other_asset' THEN 'current_assets'
    END
$$ LANGUAGE sql IMMUTABLE;

-- The import the preparer may change: locked, and still a draft
CREATE OR REPLACE FUNCTION public.book_import_draft(p_import_id UUID)
RETURNS book_imports AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
BEGIN
    SELECT * INTO v_imp FROM book_imports WHERE id = p_import_id AND status <> 'undone' FOR UPDATE;
    IF v_imp.id IS NULL OR NOT can_manage_accounts(v_imp.society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can prepare the import';
    END IF;
    IF v_imp.status = 'submitted' THEN
        RAISE EXCEPTION 'The import is waiting for the committee: withdraw it to make changes';
    ELSIF v_imp.status = 'approved' THEN
        RAISE EXCEPTION 'The import is already approved: correct a voucher instead';
    END IF;
    RETURN v_imp;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 3. NAME RESOLUTION: what each Ledgers row becomes
--   target: L:<code> an existing ledger · N:<norm> a ledger to create · F:<unit_id> a flat
--           V:<vendor_id> a vendor · W:<norm> a vendor to create · A:<code> an asset-type ledger · L:1590
--   action: match, create or problem (the row's first problem)
-- ============================================================================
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
                WHEN x.head = 'member' AND x.unit IS NULL THEN format('Flat "%s" is not in Sahvaas', coalesce(x.flat_label, x.name))
                WHEN x.head = 'vendor' AND x.ven_n > 1 THEN format('Two vendors in Sahvaas are named "%s"', x.name)
                WHEN x.led_code IS NOT NULL AND x.led_gkey IS DISTINCT FROM x.gkey THEN
                    format('"%s" is already a %s ledger in Sahvaas: choose that head, or map it to another ledger', x.led_name,
                           (SELECT g.name FROM account_groups g WHERE g.society_id = x.society_id AND g.system_key = x.led_gkey))
                -- the approval posts straight to the ledger, and an inactive one takes no entries
                WHEN x.led_code IS NOT NULL AND NOT x.led_active THEN
                    format('"%s" is inactive in Sahvaas: activate it or map it to another ledger', x.led_name)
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

-- ============================================================================
-- 4. PROBLEMS: File, Ledgers, Transactions; in sheet then row order
--    A voucher is the lines with the same date, voucher type (any case) and voucher no.
--    p_targets: book_import_targets(p_import_id) as a JSON array, so a caller works the targets out once.
-- ============================================================================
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
        SELECT 0, NULL, 2, format('Sahvaas already has entries dated on or before %s: choose an earlier cut-off date', to_char(imp.as_of, 'DD-Mon-YYYY'))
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

-- [{sheet, row, message}], at most 200
CREATE OR REPLACE FUNCTION public.book_import_problems(p_import_id UUID)
RETURNS JSONB AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('sheet', p.sheet, 'row', p.row_no, 'message', p.message) ORDER BY p.ord), '[]'::jsonb)
    FROM book_import_problem_list(p_import_id, (SELECT jsonb_agg(to_jsonb(t)) FROM book_import_targets(p_import_id) t)) p
    WHERE p.ord <= 200
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 5. TEMPLATE DATA, UPLOAD AND MAPPING (the CA or the society's Accountant)
-- ============================================================================
-- The TemplateData the browser fills the template with: every active ledger a row can use (members, vendors
-- and asset types have their own rows and lists), the flats, the vendors and the asset types.
CREATE OR REPLACE FUNCTION public.books_import_template_data(p_society_id UUID)
RETURNS JSONB AS $$
BEGIN
    IF NOT can_manage_accounts(p_society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can prepare the import';
    END IF;
    RETURN jsonb_build_object(
        'society_name', (SELECT name FROM societies WHERE id = p_society_id),
        'ledgers', coalesce((
            SELECT jsonb_agg(jsonb_build_object('name', a.name, 'head', h.head) ORDER BY a.code)
            FROM accounts a
            CROSS JOIN LATERAL (
                SELECT CASE WHEN a.code = '1590' THEN 'acc_dep' ELSE (
                    SELECT k FROM unnest(ARRAY['income', 'expense', 'bank', 'cash', 'fund', 'duties_taxes', 'other_liability',
                                               'investment', 'loans_advances', 'other_asset']) k
                    WHERE import_head_group(k) = account_group_key(a.group_id)) END AS head
            ) h
            WHERE a.society_id = p_society_id AND a.is_active AND h.head IS NOT NULL), '[]'::jsonb),
        'flats', coalesce((
            SELECT jsonb_agg(import_flat_label(u.id) ORDER BY w.name, u.unit_number)
            FROM units u JOIN wings w ON w.id = u.wing_id
            WHERE u.society_id = p_society_id), '[]'::jsonb),
        'vendors', coalesce((
            SELECT jsonb_agg(DISTINCT v.name ORDER BY v.name) FROM vendors v WHERE v.society_id = p_society_id), '[]'::jsonb),
        'asset_types', coalesce((
            SELECT jsonb_agg(a.name ORDER BY a.code) FROM accounts a
            WHERE a.society_id = p_society_id AND is_asset_ledger(p_society_id, a.code)), '[]'::jsonb)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- Starts the draft, or resets it to a draft: the ledgers and trial balance are replaced, the lines are
-- removed (add_books_import_lines sends them again) and the CA's mapping choices stay.
--   p_ledgers [{row, name, head, flat, asset_type, put_to_use, acc_dep, opening}]   p_tb [{row, name, amount}]
CREATE OR REPLACE FUNCTION public.save_books_import(p_society_id UUID, p_as_of DATE, p_file_name TEXT, p_ledgers JSONB, p_tb JSONB)
RETURNS UUID AS $$
DECLARE
    v_id UUID;
BEGIN
    IF NOT can_manage_accounts(p_society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can prepare the import';
    END IF;
    SELECT id INTO v_id FROM book_imports WHERE society_id = p_society_id AND status <> 'undone';
    IF v_id IS NOT NULL THEN
        PERFORM book_import_draft(v_id);
    END IF;
    IF p_as_of IS NULL OR p_as_of >= current_date THEN
        RAISE EXCEPTION 'The cut-off date must be before today';
    END IF;

    IF v_id IS NULL THEN
        INSERT INTO book_imports (society_id, status, as_of, fy_start, file_name, prepared_by)
        VALUES (p_society_id, 'draft', p_as_of, fy_start_of(p_as_of), nullif(btrim(p_file_name), ''), auth.uid())
        RETURNING id INTO v_id;
    ELSE
        UPDATE book_imports
        SET status = 'draft', as_of = p_as_of, fy_start = fy_start_of(p_as_of), file_name = nullif(btrim(p_file_name), ''),
            prepared_by = auth.uid(), updated_at = timezone('utc'::text, now())
        WHERE id = v_id;
        DELETE FROM book_import_ledgers WHERE import_id = v_id;
        DELETE FROM book_import_lines WHERE import_id = v_id;
        DELETE FROM book_import_tb WHERE import_id = v_id;
    END IF;

    INSERT INTO book_import_ledgers (import_id, row_no, name, norm, head, flat_label, asset_type, put_to_use, acc_dep, opening)
    SELECT v_id, (x ->> 'row')::int, btrim(x ->> 'name'), import_norm(x ->> 'name'), x ->> 'head',
           nullif(btrim(x ->> 'flat'), ''), nullif(btrim(x ->> 'asset_type'), ''), (x ->> 'put_to_use')::date,
           round(coalesce((x ->> 'acc_dep')::numeric, 0), 2), round(coalesce((x ->> 'opening')::numeric, 0), 2)
    FROM jsonb_array_elements(coalesce(p_ledgers, '[]'::jsonb)) x;

    INSERT INTO book_import_tb (import_id, row_no, name, norm, amount)
    SELECT v_id, (x ->> 'row')::int, btrim(x ->> 'name'), import_norm(x ->> 'name'), round(coalesce((x ->> 'amount')::numeric, 0), 2)
    FROM jsonb_array_elements(coalesce(p_tb, '[]'::jsonb)) x;

    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'books_import.saved', 'books_import', v_id::text,
            jsonb_build_object('as_of', p_as_of, 'file_name', p_file_name,
                               'ledgers', jsonb_array_length(coalesce(p_ledgers, '[]'::jsonb)), 'tb', jsonb_array_length(coalesce(p_tb, '[]'::jsonb))));
    RETURN v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Adds a chunk of Transactions rows; returns the lines now in the draft.
--   p_lines [{row, date, voucher_type, voucher_no, ledger, amount, narration, reference}]
CREATE OR REPLACE FUNCTION public.add_books_import_lines(p_import_id UUID, p_lines JSONB)
RETURNS INT AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_count INT;
BEGIN
    v_imp := book_import_draft(p_import_id);
    IF jsonb_array_length(coalesce(p_lines, '[]'::jsonb)) > 5000 THEN
        RAISE EXCEPTION 'Send at most 5,000 lines at a time';
    END IF;

    -- a chunk sent twice (a retry) replaces its rows
    INSERT INTO book_import_lines (import_id, row_no, entry_date, voucher_type, voucher_no, ledger_name, norm, amount, narration, reference)
    SELECT v_imp.id, (x ->> 'row')::int, (x ->> 'date')::date, nullif(btrim(x ->> 'voucher_type'), ''), btrim(x ->> 'voucher_no'),
           btrim(x ->> 'ledger'), import_norm(x ->> 'ledger'), round(coalesce((x ->> 'amount')::numeric, 0), 2),
           nullif(btrim(x ->> 'narration'), ''), nullif(btrim(x ->> 'reference'), '')
    FROM jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) x
    ON CONFLICT (import_id, row_no) DO UPDATE
    SET entry_date = EXCLUDED.entry_date, voucher_type = EXCLUDED.voucher_type, voucher_no = EXCLUDED.voucher_no,
        ledger_name = EXCLUDED.ledger_name, norm = EXCLUDED.norm, amount = EXCLUDED.amount,
        narration = EXCLUDED.narration, reference = EXCLUDED.reference;

    SELECT count(*) INTO v_count FROM book_import_lines WHERE import_id = v_imp.id;
    IF v_count > 50000 THEN
        RAISE EXCEPTION 'An import holds at most 50,000 lines';
    END IF;
    UPDATE book_imports SET updated_at = timezone('utc'::text, now()) WHERE id = v_imp.id;
    RETURN v_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Points a Ledgers row (by its normalised name) at an existing ledger instead of the one Sahvaas chose;
-- a NULL code clears the choice. Kept across re-uploads.
CREATE OR REPLACE FUNCTION public.map_books_import_ledger(p_import_id UUID, p_norm TEXT, p_code TEXT)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_norm TEXT := import_norm(p_norm);
BEGIN
    v_imp := book_import_draft(p_import_id);
    IF p_code IS NULL THEN
        UPDATE book_imports SET ledger_map = ledger_map - v_norm, updated_at = timezone('utc'::text, now()) WHERE id = v_imp.id;
    ELSE
        IF NOT EXISTS (SELECT 1 FROM accounts WHERE society_id = v_imp.society_id AND code = p_code) THEN
            RAISE EXCEPTION 'Unknown ledger %', p_code;
        END IF;
        UPDATE book_imports SET ledger_map = ledger_map || jsonb_build_object(v_norm, p_code), updated_at = timezone('utc'::text, now())
        WHERE id = v_imp.id;
    END IF;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_imp.society_id, auth.uid(), 'books_import.saved', 'books_import', v_imp.id::text,
            jsonb_build_object('mapped', v_norm, 'code', p_code));
    RETURN books_import(v_imp.society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 6. READ: the import that is not undone, its counts, problems and ledger rows
-- ============================================================================
CREATE OR REPLACE FUNCTION public.books_import(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_targets JSONB;
    v_ledgers JSONB := '[]'::jsonb;
    v_counts JSONB;
    v_problem_count INT := 0;
    v_problems JSONB := '[]'::jsonb;
    v_match JSONB;
    v_totals JSONB;
    v_undo_blocker TEXT;
BEGIN
    IF NOT (can_view_financials(p_society_id) OR can_manage_accounts(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s accounts';
    END IF;
    SELECT * INTO v_imp FROM book_imports WHERE society_id = p_society_id AND status <> 'undone';
    IF v_imp.status = 'approved' THEN
        v_undo_blocker := book_import_undo_blocker(v_imp.id);
    END IF;

    IF v_imp.id IS NOT NULL THEN
        -- the targets once, for the ledger rows, the counts, the problems and the match
        SELECT coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) INTO v_targets FROM book_import_targets(v_imp.id) t;

        WITH t AS (
            SELECT * FROM jsonb_to_recordset(v_targets)
                AS x(row_no INT, name TEXT, head TEXT, target TEXT, code TEXT, unit_id UUID, vendor_id UUID, action TEXT)
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'row', t.row_no, 'name', t.name, 'head', t.head, 'action', t.action, 'code', t.code,
                   'sahvaas_name', CASE
                       WHEN t.action = 'problem' THEN NULL
                       WHEN t.code IS NOT NULL THEN (SELECT a.name FROM accounts a WHERE a.society_id = p_society_id AND a.code = t.code)
                       WHEN t.unit_id IS NOT NULL THEN party_name(p_society_id, 'flat', t.unit_id::text)
                       WHEN t.vendor_id IS NOT NULL THEN party_name(p_society_id, 'vendor', t.vendor_id::text)
                       ELSE t.name END
               ) ORDER BY t.row_no), '[]'::jsonb),
               jsonb_build_object(
                   'ledgers', count(*),
                   'new_ledgers', count(DISTINCT t.target) FILTER (WHERE t.action = 'create' AND t.target LIKE 'N:%'),
                   'new_vendors', count(DISTINCT t.target) FILTER (WHERE t.action = 'create' AND t.target LIKE 'W:%'))
        INTO v_ledgers, v_counts
        FROM t;

        v_counts := v_counts || jsonb_build_object(
            -- one register asset per fixed-asset opening and per purchase in the period
            'assets', (SELECT count(*) FROM book_import_ledgers WHERE import_id = v_imp.id AND head = 'fixed_asset' AND opening > 0)
                    + (SELECT count(*) FROM book_import_lines li
                       JOIN (SELECT DISTINCT ON (l.norm) l.norm, l.head FROM book_import_ledgers l
                             WHERE l.import_id = v_imp.id ORDER BY l.norm, l.row_no) h ON h.norm = li.norm
                       WHERE li.import_id = v_imp.id AND li.amount > 0 AND h.head = 'fixed_asset'),
            'vouchers', (SELECT count(*) FROM (SELECT DISTINCT entry_date, lower(coalesce(voucher_type, '')), voucher_no
                                               FROM book_import_lines WHERE import_id = v_imp.id) v),
            'lines', (SELECT count(*) FROM book_import_lines WHERE import_id = v_imp.id));

        IF v_imp.status IN ('draft', 'submitted') THEN
            SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('sheet', p.sheet, 'row', p.row_no, 'message', p.message)
                                                ORDER BY p.ord) FILTER (WHERE p.ord <= 200), '[]'::jsonb)
            INTO v_problem_count, v_problems
            FROM book_import_problem_list(v_imp.id, v_targets) p;
            IF v_problem_count = 0 THEN
                v_match := book_import_match_of(v_imp.id, v_targets, 0);
                -- what approval would make of it, once it can be approved
                IF (v_match ->> 'can_submit')::boolean THEN
                    v_totals := book_import_totals(v_match);
                END IF;
            END IF;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'status', coalesce(v_imp.status, 'none'),
        'id', v_imp.id,
        'as_of', v_imp.as_of,
        'fy_start', v_imp.fy_start,
        'file_name', v_imp.file_name,
        'counts', v_counts,
        'problem_count', v_problem_count,
        'problems', v_problems,
        'ledgers', v_ledgers,
        'match', v_match,       -- the trial balance match, once there are no problems
        'prepared_by_name', (SELECT full_name FROM profiles WHERE id = v_imp.prepared_by),
        'submitted_by_name', (SELECT full_name FROM profiles WHERE id = v_imp.submitted_by),
        'submitted_at', v_imp.submitted_at,
        'decision_note', v_imp.decision_note,
        'decided_at', v_imp.decided_at,
        'totals', v_totals,     -- {flat_dues, flat_advances, vendor_payables, round_off} go-live will make
        -- an approved import can be undone while nothing depends on it; undo_blocker says what does
        'can_undo', coalesce(v_imp.status = 'approved' AND v_undo_blocker IS NULL, false),
        'undo_blocker', v_undo_blocker,
        -- an import of this society was undone: the summary opening (026) is refused then (R16), so it is not offered
        'has_undone', EXISTS (SELECT 1 FROM book_imports u WHERE u.society_id = p_society_id AND u.status = 'undone'),
        -- the corrections waiting for the committee, oldest first, each with the voucher's lines now and as corrected
        'corrections', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', c.id, 'voucher_id', c.voucher_id, 'label', import_voucher_label(v.voucher_key, v.voucher_type, v.voucher_no),
                       'date', v.entry_date, 'reason', c.reason, 'prepared_by', c.prepared_by, 'prepared_by_name', p.full_name,
                       'created_at', c.created_at,
                       'old_lines', import_lines_view(p_society_id, import_journal_lines(v.journal_entry_id)),
                       'lines', import_lines_view(p_society_id, c.lines)
                   ) ORDER BY c.created_at)
            FROM book_import_corrections c
            JOIN book_import_vouchers v ON v.id = c.voucher_id
            LEFT JOIN profiles p ON p.id = c.prepared_by
            WHERE c.import_id = v_imp.id AND c.status = 'submitted'), '[]'::jsonb)
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 7. TRIAL BALANCE MATCH
--    Ours: each target's openings plus its lines on or before D. Theirs: the Trial Balance rows, through their
--    name to a Ledgers row's target (X:<norm> when the name is not in Ledgers). Old rows on one target are added.
--    A row is a match when equal to the paisa; otherwise only_theirs (X:), only_ours (no Trial Balance row) or a
--    mismatch, with a hint. Rows that are not a match come first, then in sheet order.
--    p_targets: as for book_import_problem_list; p_problem_count: the import's problems (only 0 may be submitted).
-- ============================================================================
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
    -- what Sahvaas calls each flat, by party_name's rule ('Flat 101'; 'Flat A-101' when another wing has a 101),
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
    -- a round-off goes to an active income or expense ledger named Round Off (any spelling), already in Sahvaas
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
                '"Round Off" is inactive in Sahvaas: activate it before importing'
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

-- The match on its own (submit and approval): the targets once, and the problems counted from them
CREATE OR REPLACE FUNCTION public.book_import_match(p_import_id UUID)
RETURNS JSONB AS $$
    WITH t AS (
        SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) AS j FROM book_import_targets(p_import_id) x
    )
    SELECT book_import_match_of(p_import_id, t.j, (SELECT count(*) FROM book_import_problem_list(p_import_id, t.j)))
    FROM t
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 8. SUBMIT AND WITHDRAW (the CA or the society's Accountant)
--    A draft goes to the committee only with no problems and a matching trial balance.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.submit_books_import(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_match JSONB;
BEGIN
    IF NOT can_manage_accounts(p_society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can prepare the import';
    END IF;
    SELECT * INTO v_imp FROM book_imports WHERE society_id = p_society_id AND status <> 'undone' FOR UPDATE;
    IF v_imp.status IS DISTINCT FROM 'draft' THEN
        RAISE EXCEPTION 'Only a draft can be submitted';
    END IF;
    v_match := book_import_match(v_imp.id);
    IF NOT (v_match ->> 'can_submit')::boolean THEN
        RAISE EXCEPTION '%', v_match ->> 'blocker';
    END IF;

    UPDATE book_imports
    SET status = 'submitted', submitted_by = auth.uid(), submitted_at = timezone('utc'::text, now()),
        updated_at = timezone('utc'::text, now())
    WHERE id = v_imp.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'books_import.submitted', 'books_import', v_imp.id::text,
            jsonb_build_object('total_difference', v_match -> 'total_difference'));
    RETURN books_import(p_society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.withdraw_books_import(p_society_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
BEGIN
    IF NOT can_manage_accounts(p_society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can prepare the import';
    END IF;
    SELECT * INTO v_imp FROM book_imports WHERE society_id = p_society_id AND status <> 'undone' FOR UPDATE;
    IF v_imp.status IS DISTINCT FROM 'submitted' THEN
        RAISE EXCEPTION 'Only a submitted import can be withdrawn';
    END IF;

    UPDATE book_imports
    SET status = 'draft', submitted_by = NULL, submitted_at = NULL, updated_at = timezone('utc'::text, now())
    WHERE id = v_imp.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (p_society_id, auth.uid(), 'books_import.withdrawn', 'books_import', v_imp.id::text, '{}'::jsonb);
    RETURN books_import(p_society_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 9. APPROVAL: THE VOUCHERS POSTED, GO-LIVE AND THE COMMITTEE'S DECISION
--    One journal per voucher: import.opening on the 31 March before the year (each target's openings added:
--    members on 1200 and vendors on 2000 as party lines, asset types at cost, 1590 at the accumulated
--    depreciation), import.voucher on each voucher's date, and import.round_off on D. Go-live (D + 1) then
--    holds the opening assets at their written-down value (import.asset_netting) and turns each flat's and vendor's
--    balance on D into the app's own items, as 026 does.
-- ============================================================================
-- Each voucher of an approved import and the journal that holds it; the opening is one too
CREATE TABLE IF NOT EXISTS book_import_vouchers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    voucher_key TEXT NOT NULL,     -- 'opening', or book_import_voucher_key() of its lines
    entry_date DATE NOT NULL,
    voucher_type TEXT,
    voucher_no TEXT,
    journal_entry_id UUID REFERENCES journal_entries(id),  -- NULL when every line is nil
    status VARCHAR(16) NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'corrected', 'removed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (import_id, voucher_key)
);
ALTER TABLE book_import_vouchers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_vouchers_select ON book_import_vouchers;
CREATE POLICY book_import_vouchers_select ON book_import_vouchers
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));
REVOKE INSERT, UPDATE, DELETE ON book_import_vouchers FROM PUBLIC, anon, authenticated;

-- Whether the approval filled last year's balance sheet column (an undo then removes it)
ALTER TABLE book_imports ADD COLUMN IF NOT EXISTS prior_year_filled BOOLEAN NOT NULL DEFAULT false;

-- The committee writes expenses directly (011's policies): the imported mark is the import's alone, set by
-- import_set_vendor_payable under the sahvaas.books_import setting (as 026 guards is_opening_balance). Without it a
-- payable could be taken out of the undo's reach, or a bill put into it.
CREATE OR REPLACE FUNCTION public.trg_expense_import_mark()
RETURNS TRIGGER AS $$
BEGIN
    IF coalesce(current_setting('sahvaas.books_import', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    IF (TG_OP = 'INSERT' AND NEW.book_import_id IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND NEW.book_import_id IS DISTINCT FROM OLD.book_import_id) THEN
        RAISE EXCEPTION 'The imported mark is set only by the books import';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
DROP TRIGGER IF EXISTS trg_expense_import_mark ON expenses;
CREATE TRIGGER trg_expense_import_mark
    BEFORE INSERT OR UPDATE OF book_import_id ON expenses
    FOR EACH ROW EXECUTE FUNCTION public.trg_expense_import_mark();

-- Each use the import itself made of an advance it held (import_sync_flat, at go-live or for a correction): the bill
-- and the amount. The undo checks tell the import's own doing from the app's by it (Ruling R19): a use on the
-- import's own opening dues bill is undone with it; any other use of its advances depends on the app.
CREATE TABLE IF NOT EXISTS book_import_advance_uses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    advance_id UUID NOT NULL REFERENCES opening_advances(id) ON DELETE CASCADE,
    bill_id UUID NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
    amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);
CREATE INDEX IF NOT EXISTS idx_book_import_advance_uses_import ON book_import_advance_uses (import_id);
ALTER TABLE book_import_advance_uses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_advance_uses_select ON book_import_advance_uses;
CREATE POLICY book_import_advance_uses_select ON book_import_advance_uses
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));
REVOKE INSERT, UPDATE, DELETE ON book_import_advance_uses FROM PUBLIC, anon, authenticated;

-- A voucher's key: its date, voucher type (any case) and voucher no, the grouping the checks use
CREATE OR REPLACE FUNCTION public.book_import_voucher_key(p_date DATE, p_type TEXT, p_no TEXT)
RETURNS TEXT AS $$
    SELECT jsonb_build_array(to_char(p_date, 'YYYY-MM-DD'), lower(coalesce(p_type, '')), p_no)::text
$$ LANGUAGE sql STABLE;

-- What go-live makes of a match that can be approved: every target ends on the old figure (ours + difference).
--   flat_dues / flat_advances: flats ending in debit / in credit; vendor_payables: vendors ending in credit;
--   round_off: the Round Off line (debit positive) that balances the targets' moves to the old figures
CREATE OR REPLACE FUNCTION public.book_import_totals(p_match JSONB)
RETURNS JSONB AS $$
    SELECT jsonb_build_object(
        'flat_dues', coalesce(sum(x.ends) FILTER (WHERE x.key LIKE 'F:%' AND x.ends > 0), 0),
        'flat_advances', coalesce(-sum(x.ends) FILTER (WHERE x.key LIKE 'F:%' AND x.ends < 0), 0),
        'vendor_payables', coalesce(-sum(x.ends) FILTER (WHERE x.key ~ '^[VW]:' AND x.ends < 0), 0),
        'round_off', coalesce(-sum(x.difference) FILTER (WHERE x.key NOT LIKE 'X:%'), 0))
    FROM (
        SELECT r ->> 'key' AS key, (r ->> 'difference')::numeric AS difference,
               (r ->> 'ours')::numeric + (r ->> 'difference')::numeric AS ends
        FROM jsonb_array_elements(p_match -> 'rows') r
    ) x
$$ LANGUAGE sql IMMUTABLE;

-- from 020_ledger_management.sql create_ledger: its code allocation, without the permission check (the
-- approval creates the ledgers the preparer's rows name). p_group_key: the group's system_key.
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
        RAISE EXCEPTION 'Ledgers in % are created by Sahvaas automatically', v_group.name;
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

-- The import's opening dues cycle, a one-day cycle on go-live (D + 1), found by its period (uq_society_billing_cycle):
-- its own; else the day's cycle taken over, as a society has one cycle per period: an undone import's (its bills
-- are cancelled) or a one-day charge's (042 charge_flat) whose bills are all cancelled (one with a live bill is a
-- File problem); else a new one. A bill of the app in it is never one of the import's (import_opening_bills).
CREATE OR REPLACE FUNCTION public.import_dues_cycle(p_import_id UUID)
RETURNS UUID AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_live DATE;
    v_cycle UUID;
BEGIN
    SELECT * INTO v_imp FROM book_imports WHERE id = p_import_id;
    v_live := v_imp.as_of + 1;
    SELECT id INTO v_cycle FROM billing_cycles
    WHERE society_id = v_imp.society_id AND period_start = v_live AND period_end = v_live AND book_import_id = p_import_id;
    IF v_cycle IS NULL THEN
        UPDATE billing_cycles SET book_import_id = p_import_id
        WHERE society_id = v_imp.society_id AND period_start = v_live AND period_end = v_live
          AND (book_import_id IS NULL
               OR book_import_id IN (SELECT b.id FROM book_imports b WHERE b.society_id = v_imp.society_id AND b.status = 'undone'))
        RETURNING id INTO v_cycle;
    END IF;
    IF v_cycle IS NULL THEN
        INSERT INTO billing_cycles (society_id, cycle_name, period_start, period_end, due_date, status, book_import_id)
        VALUES (v_imp.society_id, 'Opening balance (dues)', v_live, v_live, v_live, 'published', p_import_id)
        RETURNING id INTO v_cycle;
    END IF;
    RETURN v_cycle;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A flat's balance on D, or a change to it, becomes the app's own items. p_delta: debit positive, credit negative.
--   more dues: an opening dues bill in p_cycle (import_dues_cycle) numbered OB-<p_bill_no>, posting nothing (the
--              import's party lines hold it), then any advance it can use
--   an advance: held for the flat (moved from 1200 to 2300 for it), then used on its open bills oldest first (026 steps 4, 7)
-- The caller works the cycle and the first OB- number out once (the society is locked) and passes them along: returns
-- the number the next opening dues bill takes. NULLs are worked out here.
DROP FUNCTION IF EXISTS public.import_sync_flat(UUID, UUID, NUMERIC);
CREATE OR REPLACE FUNCTION public.import_sync_flat(p_import_id UUID, p_unit_id UUID, p_delta NUMERIC, p_cycle UUID, p_bill_no INT)
RETURNS INT AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_live DATE;
    v_amount NUMERIC := abs(round(coalesce(p_delta, 0), 2));
    v_bill_no INT := p_bill_no;
    v_bill UUID;
    v_held JSONB;
    v_adv UUID;
    v_flat TEXT;
    v_open RECORD;
    v_used NUMERIC := 0;
    v_alloc NUMERIC;
BEGIN
    IF v_amount = 0 THEN
        RETURN p_bill_no;
    END IF;
    SELECT * INTO v_imp FROM book_imports WHERE id = p_import_id;
    v_live := v_imp.as_of + 1;

    IF p_delta > 0 THEN
        IF v_bill_no IS NULL THEN
            v_bill_no := next_society_number(v_imp.society_id, 'bills', 'bill_number', 'OB-');
        END IF;
        -- the payer is set after the insert, so the new-bill notification (030) stays quiet: imported dues are not news
        INSERT INTO bills (society_id, cycle_id, unit_id, user_id, bill_number, bill_date, due_date,
                           subtotal_amount, total_amount, amount_paid, balance_due, status, is_opening_balance)
        VALUES (v_imp.society_id, coalesce(p_cycle, import_dues_cycle(p_import_id)), p_unit_id, NULL,
                'OB-' || lpad(v_bill_no::text, 4, '0'), v_live, v_live, v_amount, v_amount, 0, v_amount, 'issued', true)
        RETURNING id INTO v_bill;
        UPDATE bills SET user_id = opening_unit_owner(p_unit_id) WHERE id = v_bill;
        INSERT INTO bill_items (bill_id, description, quantity, unit_rate, amount, total_item_amount)
        VALUES (v_bill, 'Opening balance (dues as on ' || to_char(v_imp.as_of, 'DD-Mon-YYYY') || ')', 1,
                v_amount, v_amount, v_amount);
        -- ledger_apply_advance takes the flat's held advances first: what it takes from the import's is the import's
        -- own use of them (R19), told apart from the app's by book_import_advance_uses
        SELECT coalesce(jsonb_object_agg(a.id, a.remaining), '{}'::jsonb) INTO v_held
        FROM opening_advances a
        WHERE a.unit_id = p_unit_id AND a.society_id = v_imp.society_id AND a.book_import_id = p_import_id AND a.remaining > 0;
        PERFORM ledger_apply_advance(v_bill);
        IF v_held <> '{}'::jsonb THEN
            INSERT INTO book_import_advance_uses (import_id, advance_id, bill_id, amount)
            SELECT p_import_id, a.id, v_bill, (v_held ->> a.id::text)::numeric - a.remaining
            FROM opening_advances a
            WHERE a.unit_id = p_unit_id AND v_held ? a.id::text AND a.remaining < (v_held ->> a.id::text)::numeric;
        END IF;
        RETURN v_bill_no + 1;
    END IF;

    v_flat := party_name(v_imp.society_id, 'flat', p_unit_id::text);
    INSERT INTO opening_advances (society_id, unit_id, amount, remaining, as_of, book_import_id)
    VALUES (v_imp.society_id, p_unit_id, v_amount, v_amount, v_live, p_import_id)
    RETURNING id INTO v_adv;
    PERFORM post_journal(v_imp.society_id, greatest(v_live, books_locked_until(v_imp.society_id) + 1), 'import.advance_moved', v_adv,
        'Imported advance of ' || v_flat || ' held for the flat',
        jsonb_build_array(
            jsonb_build_object('code', '1200', 'amount', v_amount, 'party', p_unit_id::text),
            jsonb_build_object('code', '2300', 'amount', -v_amount, 'party', p_unit_id::text)));

    -- as 026 step 4: the flat's open bills, oldest first
    FOR v_open IN
        SELECT b.id, b.balance_due FROM bills b
        WHERE b.society_id = v_imp.society_id AND b.unit_id = p_unit_id AND b.balance_due > 0
          AND b.status IN ('issued', 'partially_paid', 'overdue')
        ORDER BY b.due_date, b.bill_date, b.bill_number
        FOR UPDATE
    LOOP
        EXIT WHEN v_used >= v_amount;
        v_alloc := least(v_open.balance_due, v_amount - v_used);
        UPDATE bills
        SET amount_paid = amount_paid + v_alloc,
            balance_due = balance_due - v_alloc,
            status = CASE WHEN balance_due - v_alloc <= 0 THEN 'paid' ELSE 'partially_paid' END,
            updated_at = timezone('utc'::text, now())
        WHERE id = v_open.id;
        -- the import's own use of its advance (R19): on its opening dues bill, or on a bill of the app
        INSERT INTO book_import_advance_uses (import_id, advance_id, bill_id, amount) VALUES (p_import_id, v_adv, v_open.id, v_alloc);
        v_used := v_used + v_alloc;
    END LOOP;
    -- as 026 step 7
    IF v_used > 0 THEN
        UPDATE opening_advances SET remaining = remaining - v_used WHERE id = v_adv;
        PERFORM post_journal(v_imp.society_id, current_date, 'opening_advance.applied', v_adv,
            'Opening advance adjusted against bills of ' || v_flat,
            jsonb_build_array(
                jsonb_build_object('code', '2300', 'amount', v_used, 'party', p_unit_id::text),
                jsonb_build_object('code', '1200', 'amount', -v_used, 'party', p_unit_id::text)));
    END IF;
    RETURN p_bill_no;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- A vendor's balance on D, or a change to it, becomes its opening payable. p_balance: debit positive, credit
-- negative (owed to the vendor). The import's earlier payable for the vendor is replaced while it is unpaid.
CREATE OR REPLACE FUNCTION public.import_set_vendor_payable(p_import_id UUID, p_vendor_id UUID, p_balance NUMERIC)
RETURNS VOID AS $$
DECLARE
    v_imp book_imports%ROWTYPE;
    v_old expenses%ROWTYPE;
    v_amount NUMERIC := -round(coalesce(p_balance, 0), 2);
BEGIN
    SELECT * INTO v_imp FROM book_imports WHERE id = p_import_id;
    -- the society's expenses (idx_expenses_society_id), not every society's
    SELECT * INTO v_old FROM expenses
    WHERE society_id = v_imp.society_id AND book_import_id = p_import_id AND vendor_id = p_vendor_id AND is_opening_balance
      AND status <> 'voided'
    FOR UPDATE;
    IF v_old.id IS NOT NULL THEN
        IF v_old.status = 'paid' OR v_old.amount_settled > 0 THEN
            RAISE EXCEPTION 'The opening payable of % is already paid: record the difference in the app',
                party_name(v_imp.society_id, 'vendor', p_vendor_id::text);
        END IF;
        -- it posted nothing (the import's party lines hold it), so voiding it reverses nothing
        PERFORM set_config('sahvaas.expense_workflow', 'on', true);
        UPDATE expenses SET status = 'voided', updated_at = timezone('utc'::text, now()) WHERE id = v_old.id;
        PERFORM set_config('sahvaas.expense_workflow', 'off', true);
    END IF;

    -- as 026 step 5: an approved bill, paid like any other
    IF v_amount > 0 THEN
        PERFORM set_config('sahvaas.expense_workflow', 'on', true);
        PERFORM set_config('sahvaas.opening_payable', 'on', true);
        PERFORM set_config('sahvaas.books_import', 'on', true);
        INSERT INTO expenses (society_id, vendor_id, category, title, subtotal, gst_amount, tds_amount,
                              invoice_number, invoice_date, expense_type, status, approved_by, approved_at, is_opening_balance,
                              book_import_id)
        VALUES (v_imp.society_id, p_vendor_id, 'other',
                'Opening balance (payable as on ' || to_char(v_imp.as_of, 'DD-Mon-YYYY') || ')',
                v_amount, 0, 0, 'OB-' || lpad(next_society_number(v_imp.society_id, 'expenses', 'invoice_number', 'OB-')::text, 4, '0'),
                v_imp.as_of + 1, 'revenue', 'approved', auth.uid(), timezone('utc'::text, now()), true, p_import_id);
        PERFORM set_config('sahvaas.books_import', 'off', true);
        PERFORM set_config('sahvaas.opening_payable', 'off', true);
        PERFORM set_config('sahvaas.expense_workflow', 'off', true);
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The committee approves (the books are posted and go live) or sends the import back with a reason.
-- Approval re-checks the import, then: 1 ledgers, vendors and register assets; 2 import.opening; 3 import.voucher
-- for each voucher in date order; 4 import.round_off; 5 go-live (import.asset_netting, flats, vendors); 6 last year's
-- balance sheet column; 7 approved.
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
    IF NOT (is_platform_admin() OR is_society_admin(p_society_id)) THEN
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

-- ============================================================================
-- 10. THE SUMMARY OPENING (026) AND YEAR LOCKS KNOW THE IMPORT
-- ============================================================================
-- from 026_opening_balance.sql; + the import's entries are manual too: refused in a locked year; + an approved
-- import's cut-off D is a soft lock (Ruling R20). The books up to D came from the import, and its own entries
-- (corrections and undo included) are the only ones dated there: an app entry dated on or before D is posted on
-- D + 1 with its own date in the narration, as for a locked year, or refused when it is a manual one. One exception:
-- the depreciation run for the import's own year, which the register posts (the import refuses depreciation lines,
-- R5), may be dated D when D is that year's 31 March.
CREATE OR REPLACE FUNCTION public.trg_journal_respect_lock()
RETURNS TRIGGER AS $$
DECLARE
    v_lock DATE := books_locked_until(NEW.society_id);
    v_imp RECORD;
    v_moved BOOLEAN := false;
BEGIN
    IF v_lock IS NOT NULL AND NEW.entry_date <= v_lock THEN
        IF NEW.reference_event_type IN ('adjustment.approved', 'opening.balance', 'opening.catchup', 'opening.parties',
                                        'opening_advance.applied', 'depreciation.run',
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
            IF NEW.reference_event_type IN ('adjustment.approved', 'opening.balance', 'opening.catchup', 'opening.parties',
                                            'opening_advance.applied', 'depreciation.run') THEN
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

-- from 033_flat_bills.sql; + a books import that is submitted or approved comes first (Ruling R2: a draft never blocks),
-- and one undone shuts this path (R16: its opening dues cycle and OB- bill numbers would clash with this one's)
CREATE OR REPLACE FUNCTION public.opening_balance_problem(p_society_id UUID)
RETURNS TEXT AS $$
DECLARE
    v_ob opening_balances%ROWTYPE;
    v_both JSONB;
    v_code TEXT;
    v_diff NUMERIC;
    v_expected NUMERIC;
    v_entered NUMERIC;
    v_flat TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM book_imports WHERE society_id = p_society_id AND status IN ('submitted', 'approved')) THEN
        RETURN 'This society is bringing its books in from Excel: finish or undo that import first';
    END IF;
    IF EXISTS (SELECT 1 FROM book_imports WHERE society_id = p_society_id AND status = 'undone') THEN
        RETURN 'A books import was undone for this society: import the corrected file instead';
    END IF;
    SELECT * INTO v_ob FROM opening_balances WHERE society_id = p_society_id;
    IF NOT FOUND OR (jsonb_array_length(v_ob.audited_lines) = 0 AND jsonb_array_length(v_ob.catchup_lines) = 0
                     AND jsonb_array_length(v_ob.flat_lines) = 0) THEN
        RETURN 'Nothing to submit — enter the balance sheet first';
    END IF;
    v_both := v_ob.audited_lines || v_ob.catchup_lines;

    SELECT x ->> 'code' INTO v_code
    FROM jsonb_array_elements(v_both) x
    JOIN accounts a ON a.society_id = p_society_id AND a.code = x ->> 'code'
    WHERE NOT a.is_active
    LIMIT 1;
    IF v_code IS NOT NULL THEN
        RETURN format('Ledger %s is inactive — choose an active ledger', v_code);
    END IF;

    v_diff := opening_lines_sum(v_ob.audited_lines);
    IF v_diff <> 0 THEN
        RETURN 'The balance sheet does not tally — the two sides differ by ' || money_text(v_diff);
    END IF;
    v_diff := opening_lines_sum(v_ob.catchup_lines);
    IF v_diff <> 0 THEN
        RETURN 'The catch-up entry does not tally — debits and credits differ by ' || money_text(v_diff);
    END IF;

    v_expected := opening_lines_sum(v_both, '1200');
    SELECT coalesce(sum((x ->> 'amount')::numeric), 0) INTO v_entered
    FROM jsonb_array_elements(v_ob.flat_lines) x WHERE (x ->> 'amount')::numeric > 0;
    IF v_entered <> v_expected THEN
        RETURN format('Flat-wise dues add up to %s but Members'' dues come to %s', money_text(v_entered), money_text(v_expected));
    END IF;

    v_expected := -opening_lines_sum(v_both, '2300');
    SELECT -coalesce(sum((x ->> 'amount')::numeric), 0) INTO v_entered
    FROM jsonb_array_elements(v_ob.flat_lines) x WHERE (x ->> 'amount')::numeric < 0;
    IF v_entered <> v_expected THEN
        RETURN format('Flat-wise advances add up to %s but Advances from members come to %s', money_text(v_entered), money_text(v_expected));
    END IF;

    v_expected := -opening_lines_sum(v_both, '2000');
    v_entered := opening_lines_sum(v_ob.vendor_lines);
    IF v_entered > v_expected THEN
        RETURN format('Vendor-wise payables add up to %s — more than Sundry Creditors of %s', money_text(v_entered), money_text(v_expected));
    END IF;

    -- 033: opening dues of a flat nobody has joined wait for the owner like any bill
    RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- ============================================================================
-- 11. CORRECTIONS
--    An imported voucher (the opening included) is never edited: the preparer proposes its new lines, or none to
--    remove it, with a reason; a committee member other than the preparer approves. Approval reverses the
--    voucher's current journal (import.voucher_reversed, party lines kept) and posts the new lines
--    (import.voucher_corrected), both on the voucher's date, or the first open day when that year is locked. Each
--    flat whose balance moves gets the change as payable items, and each vendor's opening payable follows its new
--    balance on D (while unpaid). Lines are kept as post_journal takes them: {code, amount, party}, a flat on 1200
--    and a vendor on 2000 with the party.
-- ============================================================================
CREATE TABLE IF NOT EXISTS book_import_corrections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id UUID NOT NULL REFERENCES book_imports(id) ON DELETE CASCADE,
    voucher_id UUID NOT NULL REFERENCES book_import_vouchers(id) ON DELETE CASCADE,
    lines JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [] removes the voucher
    reason TEXT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'rejected', 'withdrawn')),
    prepared_by UUID REFERENCES profiles(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    decided_by UUID REFERENCES profiles(id),  -- who approved, rejected or withdrew it
    decided_at TIMESTAMPTZ,
    decision_note TEXT
);
-- One waiting correction per voucher
CREATE UNIQUE INDEX IF NOT EXISTS uq_book_import_correction_waiting ON book_import_corrections (voucher_id) WHERE status = 'submitted';
-- An import's waiting corrections (books_import() and the undo checks read them), without a scan of every import's
CREATE INDEX IF NOT EXISTS idx_book_import_corrections_import ON book_import_corrections (import_id) WHERE status = 'submitted';
ALTER TABLE book_import_corrections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS book_import_corrections_select ON book_import_corrections;
CREATE POLICY book_import_corrections_select ON book_import_corrections
    FOR SELECT USING (EXISTS (SELECT 1 FROM book_imports b WHERE b.id = import_id
                              AND (can_view_financials(b.society_id) OR can_manage_accounts(b.society_id))));
REVOKE INSERT, UPDATE, DELETE ON book_import_corrections FROM PUBLIC, anon, authenticated;

-- A journal's lines by the journal: a correction reads and reverses a voucher's current journal (and an undo will
-- reverse every import journal); without it each read scans the society's ledger
CREATE INDEX IF NOT EXISTS idx_ledger_entries_journal ON ledger_entries (journal_entry_id);

-- What a voucher is called in narrations and lists, as its imported narration calls it: 'Receipt R-1',
-- 'voucher 7' (no voucher type), 'opening balances'
CREATE OR REPLACE FUNCTION public.import_voucher_label(p_key TEXT, p_type TEXT, p_no TEXT)
RETURNS TEXT AS $$
    SELECT CASE WHEN p_key = 'opening' THEN 'opening balances' ELSE coalesce(p_type, 'voucher') || ' ' || p_no END
$$ LANGUAGE sql IMMUTABLE;

-- A journal's lines as post_journal takes them, {code, amount, party} (party only on party lines): debits first,
-- then by ledger. [] for no journal.
CREATE OR REPLACE FUNCTION public.import_journal_lines(p_journal_entry_id UUID)
RETURNS JSONB AS $$
    SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', a.code, 'amount', l.amount, 'party', l.party_key))
                              ORDER BY l.amount < 0, a.code, l.party_key), '[]'::jsonb)
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.journal_entry_id = p_journal_entry_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- What Sahvaas calls these parties (flats and vendors by their keys; NULL: every one), by 025 party_name's rule
-- ('Flat 101', 'Flat A-101' when another wing has a 101): the flats worked out together in one pass over the
-- society's flats, not one party_name call (a scan of them) each
CREATE OR REPLACE FUNCTION public.import_party_names(p_society_id UUID, p_parties TEXT[])
RETURNS TABLE (party TEXT, name TEXT) AS $$
    SELECT f.party, f.name
    FROM (
        SELECT u.id::text AS party,
               'Flat ' || CASE WHEN count(*) OVER (PARTITION BY u.unit_number) > 1 THEN w.name || '-' ELSE '' END || u.unit_number AS name
        FROM units u JOIN wings w ON w.id = u.wing_id
        WHERE u.society_id = p_society_id AND (p_parties IS NULL OR cardinality(p_parties) > 0)
    ) f
    WHERE p_parties IS NULL OR f.party = ANY (p_parties)
    UNION ALL
    SELECT ve.id::text, party_name(p_society_id, 'vendor', ve.id::text)
    FROM vendors ve
    WHERE ve.society_id = p_society_id AND (p_parties IS NULL OR ve.id::text = ANY (p_parties))
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- {code, amount, party} lines as the screens show them: {code, ledger_name, unit_id, vendor_id, party_name, amount}.
-- p_names: {party: name} when the caller worked the names out already (a page of vouchers), else they are here.
CREATE OR REPLACE FUNCTION public.import_lines_view(p_society_id UUID, p_lines JSONB, p_names JSONB DEFAULT NULL)
RETURNS JSONB AS $$
    WITH x AS (
        SELECT e.line ->> 'code' AS code, e.line ->> 'party' AS party, (e.line ->> 'amount')::numeric AS amount, e.ord
        FROM jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) WITH ORDINALITY AS e(line, ord)
    ),
    names AS (
        SELECT coalesce(p_names, (
            SELECT jsonb_object_agg(n.party, n.name)
            FROM import_party_names(p_society_id, ARRAY(SELECT DISTINCT x.party FROM x WHERE x.party IS NOT NULL)) n), '{}'::jsonb) AS m
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'code', x.code, 'ledger_name', a.name,
               'unit_id', CASE WHEN x.code <> '2000' THEN x.party END,
               'vendor_id', CASE WHEN x.code = '2000' THEN x.party END,
               'party_name', names.m ->> x.party, 'amount', x.amount) ORDER BY x.ord), '[]'::jsonb)
    FROM x
    CROSS JOIN names
    LEFT JOIN accounts a ON a.society_id = p_society_id AND a.code = x.code
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The exact opposite of a journal, each line keeping its party (011's ledger_reverse drops it). NULL when there is
-- no journal or nothing to reverse.
CREATE OR REPLACE FUNCTION public.import_reverse_journal(p_journal_entry_id UUID, p_reversal_type TEXT, p_event_id UUID,
                                                         p_date DATE, p_narration TEXT)
RETURNS UUID AS $$
DECLARE
    v_society UUID;
    v_lines JSONB;
BEGIN
    SELECT society_id INTO v_society FROM journal_entries WHERE id = p_journal_entry_id;
    IF v_society IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT jsonb_agg(jsonb_build_object('code', a.code, 'amount', -l.amount, 'party', l.party_key) ORDER BY l.amount > 0, a.code, l.party_key)
    INTO v_lines
    FROM ledger_entries l JOIN accounts a ON a.id = l.account_id
    WHERE l.journal_entry_id = p_journal_entry_id;
    IF v_lines IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN post_journal(v_society, p_date, p_reversal_type, p_event_id, p_narration, v_lines);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The approved import's vouchers, by date in the order they were imported, at most p_limit (1 to 500). A search
-- matches the voucher no, the imported narration, or a ledger or party name on its current lines, in any case.
--   [{id, date, voucher_type, voucher_no, narration, status, pending_correction_id, lines}]
CREATE OR REPLACE FUNCTION public.books_import_vouchers(p_society_id UUID, p_search TEXT DEFAULT NULL, p_limit INT DEFAULT 100)
RETURNS JSONB AS $$
DECLARE
    v_pat TEXT;
BEGIN
    IF NOT (can_view_financials(p_society_id) OR can_manage_accounts(p_society_id)) THEN
        RAISE EXCEPTION 'You do not have access to this society''s accounts';
    END IF;
    IF btrim(coalesce(p_search, '')) <> '' THEN
        v_pat := '%' || regexp_replace(lower(btrim(p_search)), '([%_\\])', '\\\1', 'g') || '%';
    END IF;

    -- Each step reads by key or against a set worked out once, never a join the planner must judge: it has no
    -- statistics on the vouchers and journals an approval just wrote (as decide_books_import notes)
    RETURN (
        WITH v AS (
            SELECT bv.id, bv.entry_date, bv.voucher_type, bv.voucher_no, bv.status, bv.journal_entry_id,
                   o.narration, o.entry_number
            FROM book_imports b
            JOIN book_import_vouchers bv ON bv.import_id = b.id
            -- the journal the import posted for it holds its imported narration (read by its key, one each)
            LEFT JOIN LATERAL (
                SELECT j.narration, j.entry_number FROM journal_entries j
                WHERE j.society_id = p_society_id
                  AND j.reference_event_type = CASE WHEN bv.voucher_key = 'opening' THEN 'import.opening' ELSE 'import.voucher' END
                  AND j.reference_event_id = bv.id
                LIMIT 1
            ) o ON true
            WHERE b.society_id = p_society_id AND b.status = 'approved'
        ),
        -- for a search: the journals with a line on a ledger or party of that name
        hits AS (
            SELECT DISTINCT l.journal_entry_id
            FROM ledger_entries l
            WHERE l.society_id = p_society_id
              AND (l.account_id IN (SELECT a.id FROM accounts a WHERE a.society_id = p_society_id AND lower(a.name) LIKE v_pat)
                   OR l.party_key IN (SELECT n.party FROM import_party_names(p_society_id, NULL) n WHERE lower(n.name) LIKE v_pat))
        ),
        picked AS (
            SELECT v.* FROM v
            WHERE v_pat IS NULL
               OR lower(coalesce(v.voucher_no, '')) LIKE v_pat
               OR lower(coalesce(v.narration, '')) LIKE v_pat
               OR v.journal_entry_id IN (SELECT h.journal_entry_id FROM hits h)
            ORDER BY v.entry_date, v.entry_number NULLS LAST, v.voucher_no
            LIMIT greatest(1, least(coalesce(p_limit, 100), 500))
        ),
        -- the names of the parties on the page, once for the page
        page_names AS (
            SELECT coalesce(jsonb_object_agg(n.party, n.name), '{}'::jsonb) AS m
            FROM import_party_names(p_society_id, ARRAY(
                SELECT DISTINCT l.party_key FROM ledger_entries l
                WHERE l.journal_entry_id IN (SELECT p.journal_entry_id FROM picked p) AND l.party_key IS NOT NULL)) n
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'id', p.id, 'date', p.entry_date, 'voucher_type', p.voucher_type, 'voucher_no', p.voucher_no,
                   'narration', p.narration, 'status', p.status,
                   'pending_correction_id', (SELECT c.id FROM book_import_corrections c WHERE c.voucher_id = p.id AND c.status = 'submitted'),
                   'lines', import_lines_view(p_society_id, import_journal_lines(p.journal_entry_id), pn.m)
               ) ORDER BY p.entry_date, p.entry_number NULLS LAST, p.voucher_no), '[]'::jsonb)
        FROM picked p CROSS JOIN page_names pn
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- The preparer proposes a voucher's new lines, [{code} | {unit_id} | {vendor_id}, amount], or [] to remove it.
-- Lines on fixed-asset ledgers (the asset types and 1590) are the asset register's: they may only be copied
-- unchanged, so the opening can be corrected but a purchase cannot.
CREATE OR REPLACE FUNCTION public.propose_import_correction(p_voucher_id UUID, p_lines JSONB, p_reason TEXT)
RETURNS UUID AS $$
DECLARE
    v_v book_import_vouchers%ROWTYPE;
    v_imp book_imports%ROWTYPE;
    v_reason TEXT := nullif(btrim(coalesce(p_reason, '')), '');
    v_line JSONB;
    v_code TEXT;
    v_unit TEXT;
    v_vendor TEXT;
    v_party TEXT;
    v_active BOOLEAN;
    v_amount NUMERIC;
    v_sum NUMERIC := 0;
    v_lines JSONB := '[]'::jsonb;
    v_id UUID;
BEGIN
    -- the import first, locked: an undo locks it too, so the two never run together (Ruling R12)
    SELECT b.* INTO v_imp FROM book_imports b
    WHERE b.id = (SELECT v.import_id FROM book_import_vouchers v WHERE v.id = p_voucher_id)
    FOR UPDATE;
    SELECT * INTO v_v FROM book_import_vouchers WHERE id = p_voucher_id FOR UPDATE;
    IF v_v.id IS NULL OR NOT can_manage_accounts(v_imp.society_id) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can correct an imported voucher';
    END IF;
    IF v_imp.status <> 'approved' THEN
        RAISE EXCEPTION 'This import is no longer approved';
    END IF;
    IF v_v.status = 'removed' THEN
        RAISE EXCEPTION 'This voucher was removed';
    END IF;
    IF EXISTS (SELECT 1 FROM book_import_corrections WHERE voucher_id = v_v.id AND status = 'submitted') THEN
        RAISE EXCEPTION 'A correction for this voucher is already waiting';
    END IF;
    IF v_reason IS NULL THEN
        RAISE EXCEPTION 'Give a reason for the correction';
    END IF;
    IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Each line needs one of a ledger, a flat or a vendor';
    END IF;

    FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
        v_code := nullif(btrim(v_line ->> 'code'), '');
        v_unit := nullif(btrim(v_line ->> 'unit_id'), '');
        v_vendor := nullif(btrim(v_line ->> 'vendor_id'), '');
        IF num_nonnulls(v_code, v_unit, v_vendor) <> 1 THEN
            RAISE EXCEPTION 'Each line needs one of a ledger, a flat or a vendor';
        END IF;
        IF v_code IN ('1200', '2000', '2300') THEN
            RAISE EXCEPTION 'Use a flat or vendor for members'' and vendors'' balances';
        END IF;
        v_party := NULL;
        IF v_code IS NOT NULL THEN
            v_active := NULL;
            SELECT is_active INTO v_active FROM accounts WHERE society_id = v_imp.society_id AND code = v_code;
            IF v_active IS NULL THEN
                RAISE EXCEPTION 'Each line needs one of a ledger, a flat or a vendor';
            ELSIF NOT v_active THEN
                RAISE EXCEPTION 'Ledger % is inactive', v_code;
            END IF;
        ELSIF v_unit IS NOT NULL THEN
            SELECT id::text INTO v_party FROM units WHERE society_id = v_imp.society_id AND id::text = v_unit;
            v_code := '1200';
        ELSE
            SELECT id::text INTO v_party FROM vendors WHERE society_id = v_imp.society_id AND id::text = v_vendor;
            v_code := '2000';
        END IF;
        IF v_code IN ('1200', '2000') AND v_party IS NULL THEN
            RAISE EXCEPTION 'Each line needs one of a ledger, a flat or a vendor';
        END IF;
        v_amount := round(coalesce((v_line ->> 'amount')::numeric, 0), 2);
        CONTINUE WHEN v_amount = 0;  -- as post_journal: a nil line posts nothing
        v_lines := v_lines || jsonb_strip_nulls(jsonb_build_object('code', v_code, 'amount', v_amount, 'party', v_party));
        v_sum := v_sum + v_amount;
    END LOOP;
    IF v_sum <> 0 THEN
        RAISE EXCEPTION 'Debits and credits must be equal (difference %)', money_text(v_sum);
    END IF;

    IF EXISTS (
        WITH fixed AS (
            SELECT a.code::text AS code FROM accounts a
            WHERE a.society_id = v_imp.society_id AND account_group_key(a.group_id) = 'fixed_assets'
        ),
        old AS (
            SELECT o ->> 'code' AS code, (o ->> 'amount')::numeric AS amount
            FROM jsonb_array_elements(import_journal_lines(v_v.journal_entry_id)) o WHERE o ->> 'code' IN (SELECT code FROM fixed)
        ),
        new AS (
            SELECT n ->> 'code' AS code, (n ->> 'amount')::numeric AS amount
            FROM jsonb_array_elements(v_lines) n WHERE n ->> 'code' IN (SELECT code FROM fixed)
        )
        (SELECT * FROM old EXCEPT ALL SELECT * FROM new)
        UNION ALL
        (SELECT * FROM new EXCEPT ALL SELECT * FROM old)
    ) THEN
        RAISE EXCEPTION 'This voucher has fixed-asset lines: correct it in the asset register';
    END IF;

    INSERT INTO book_import_corrections (import_id, voucher_id, lines, reason, status, prepared_by)
    VALUES (v_imp.id, v_v.id, v_lines, v_reason, 'submitted', auth.uid())
    RETURNING id INTO v_id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value, reason)
    VALUES (v_imp.society_id, auth.uid(), 'books_import.correction_proposed', 'books_import', v_imp.id::text,
            jsonb_build_object('correction', v_id, 'voucher', v_v.id,
                               'label', import_voucher_label(v_v.voucher_key, v_v.voucher_type, v_v.voucher_no), 'lines', v_lines),
            v_reason);
    RETURN v_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.withdraw_import_correction(p_correction_id UUID)
RETURNS VOID AS $$
DECLARE
    v_c book_import_corrections%ROWTYPE;
    v_society UUID;
BEGIN
    SELECT * INTO v_c FROM book_import_corrections WHERE id = p_correction_id FOR UPDATE;
    SELECT society_id INTO v_society FROM book_imports WHERE id = v_c.import_id;
    IF v_c.id IS NULL OR NOT can_manage_accounts(v_society) THEN
        RAISE EXCEPTION 'Only the society''s CA or accountant can correct an imported voucher';
    END IF;
    IF v_c.status <> 'submitted' THEN
        RAISE EXCEPTION 'Only a waiting correction can be withdrawn';
    END IF;
    UPDATE book_import_corrections
    SET status = 'withdrawn', decided_by = auth.uid(), decided_at = timezone('utc'::text, now())
    WHERE id = v_c.id;
    INSERT INTO audit_logs (society_id, user_id, action, entity_type, entity_id, new_value)
    VALUES (v_society, auth.uid(), 'books_import.correction_withdrawn', 'books_import', v_c.import_id::text,
            jsonb_build_object('correction', v_c.id, 'voucher', v_c.voucher_id));
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- The committee approves a correction (reversal, new lines, dues in step) or rejects it with a reason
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
    IF v_c.id IS NULL OR NOT (is_platform_admin() OR is_society_admin(v_imp.society_id)) THEN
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

-- ============================================================================
-- 12. UNDO: THE IMPORT TAKEN BACK WHILE NOTHING IN THE APP DEPENDS ON IT
--    The committee, with a reason. Every journal of the import (the opening, the vouchers, the round-off, go-live's
--    asset netting and advance moves and uses, and each correction's reversal and new lines) is reversed by an
--    import.undone journal keyed by it, on its own date. The opening dues bills are cancelled, the held advances
--    removed, the opening payables and register assets voided, and last year's balance sheet column removed when the
--    approval filled it. Created ledgers and vendors stay. The import is marked undone, so a new one can start.
-- ============================================================================
-- What the import made is read by society (every lookup on an index the society leads, never a scan of every
-- society's rows): its opening dues bills are the society's opening-balance bills in its cycle (import_dues_cycle;
-- an app bill a one-day charge put in that cycle is not one of them)
CREATE OR REPLACE FUNCTION public.import_opening_bills(p_import_id UUID)
RETURNS SETOF bills AS $$
    SELECT bl.*
    FROM book_imports b
    JOIN billing_cycles c ON c.society_id = b.society_id AND c.period_start = b.as_of + 1 AND c.period_end = b.as_of + 1
                         AND c.book_import_id = b.id
    JOIN bills bl ON bl.society_id = b.society_id AND bl.cycle_id = c.id AND bl.is_opening_balance
    WHERE b.id = p_import_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- What in the app relies on the import, so it cannot be undone (NULL: nothing does), in this order. Only the app's
-- doing counts (Ruling R19): what the import's own go-live and corrections did to its bills and advances (an advance
-- held for a corrected flat paying its opening dues, another opening dues bill) is undone with it.
CREATE OR REPLACE FUNCTION public.book_import_undo_blocker(p_import_id UUID)
RETURNS TEXT AS $$
    WITH own AS (    -- the import's opening dues bills (a bill of an import undone earlier, in a cycle this import took over, is cancelled)
        SELECT bl.* FROM import_opening_bills(p_import_id) bl
    ),
    uses AS (        -- the import's own uses of its advances
        SELECT u.advance_id, u.bill_id, u.amount FROM book_import_advance_uses u WHERE u.import_id = p_import_id
    )
    SELECT CASE
        WHEN EXISTS (SELECT 1 FROM book_import_corrections c WHERE c.import_id = b.id AND c.status = 'submitted') THEN
            'A correction is waiting for the committee'
        -- each bill as the import left it: paid only by the import's advances, nothing allocated, no late fee
        WHEN EXISTS (SELECT 1 FROM own bl
                     WHERE bl.status <> 'cancelled'
                       AND (bl.interest_or_late_fee <> 0 OR bl.balance_due <> bl.total_amount - bl.amount_paid
                            OR bl.amount_paid <> coalesce((SELECT sum(u.amount) FROM uses u WHERE u.bill_id = bl.id), 0)
                            OR EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.bill_id = bl.id))) THEN
            'An opening dues bill has changed since go-live'
        -- each advance used only by the import, and only on its own bills: a use on a bill of the app (by the app, or
        -- by go-live on a bill the app already had) cannot be undone, even once that bill gave it back (043
        -- cancel_flat_charge's advance.returned: the undo would leave its 1200 / 2300 lines behind)
        WHEN EXISTS (SELECT 1 FROM opening_advances a WHERE a.society_id = b.society_id AND a.book_import_id = b.id
                     AND a.amount - a.remaining <> coalesce((SELECT sum(u.amount) FROM uses u WHERE u.advance_id = a.id), 0))
          OR EXISTS (SELECT 1 FROM uses u WHERE NOT EXISTS (SELECT 1 FROM own bl WHERE bl.id = u.bill_id)) THEN
            'An opening advance has been used on a bill'
        WHEN EXISTS (SELECT 1 FROM expenses e WHERE e.society_id = b.society_id AND e.book_import_id = b.id AND e.status <> 'voided'
                     AND (e.status = 'paid' OR e.amount_settled > 0
                          OR EXISTS (SELECT 1 FROM vendor_payments vp WHERE vp.expense_id = e.id AND vp.status = 'recorded'))) THEN
            'An opening payable has been paid'
        -- each journal is reversed on its own date, the earliest being the opening's (the 31 March before the year)
        WHEN books_locked_until(b.society_id) >= b.fy_start - 1 THEN
            'The books are locked for this year'
        -- a run for the import's year or later, or any run since the approval (the register's assets are in it)
        WHEN EXISTS (SELECT 1 FROM depreciation_runs r WHERE r.society_id = b.society_id
                     AND (r.fy_end >= b.fy_start OR r.posted_at >= b.decided_at)) THEN
            'Depreciation has been posted since this import'
        -- its disposal journal takes the asset off the ledgers the undo empties
        WHEN EXISTS (SELECT 1 FROM fixed_assets f WHERE f.society_id = b.society_id AND f.status = 'disposed'
                     AND f.book_import_id = b.id) THEN
            'An imported asset has been disposed of'
    END
    FROM book_imports b
    WHERE b.id = p_import_id
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- The advances an import holds, read by the import: opening_advances has no index the society leads, and this one
-- stays small (a row for each advance an import holds)
CREATE INDEX IF NOT EXISTS idx_opening_advances_import ON opening_advances (book_import_id) WHERE book_import_id IS NOT NULL;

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
    IF NOT (is_platform_admin() OR is_society_admin(p_society_id)) THEN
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

-- ============================================================================
-- GRANTS
-- ============================================================================
REVOKE ALL ON FUNCTION public.import_norm(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_flat_label(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_flat_index(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_flat_unit(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_head_group(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_draft(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_targets(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_problem_list(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_problems(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_match_of(UUID, JSONB, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_match(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_voucher_key(DATE, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_totals(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_add_ledger(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_dues_cycle(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_sync_flat(UUID, UUID, NUMERIC, UUID, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_opening_bills(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_set_vendor_payable(UUID, UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_journal_respect_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_expense_import_mark() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.opening_balance_problem(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_voucher_label(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_journal_lines(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_party_names(UUID, TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_lines_view(UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.import_reverse_journal(UUID, TEXT, UUID, DATE, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.book_import_undo_blocker(UUID) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.books_import_template_data(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.save_books_import(UUID, DATE, TEXT, JSONB, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.add_books_import_lines(UUID, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.map_books_import_ledger(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.books_import(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_books_import(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.withdraw_books_import(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decide_books_import(UUID, BOOLEAN, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.books_import_vouchers(UUID, TEXT, INT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.propose_import_correction(UUID, JSONB, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.withdraw_import_correction(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decide_import_correction(UUID, BOOLEAN, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.undo_books_import(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.books_import_template_data(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_books_import(UUID, DATE, TEXT, JSONB, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.add_books_import_lines(UUID, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.map_books_import_ledger(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.books_import(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_books_import(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_books_import(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decide_books_import(UUID, BOOLEAN, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.books_import_vouchers(UUID, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.propose_import_correction(UUID, JSONB, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_import_correction(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decide_import_correction(UUID, BOOLEAN, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.undo_books_import(UUID, TEXT) TO authenticated;

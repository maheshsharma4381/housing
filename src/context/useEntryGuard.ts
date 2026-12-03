import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { todayIST } from '../lib/payment-details';
import { guardDate } from '../lib/entry-guard';
import type { Locks } from '../lib/period';
import { loadLocks, usePeriodOptional } from './PeriodContext';

const NO_LOCKS: Locks = { lockedUntil: null, importedUntil: null };

/**
 * Pre-save date check for a money form. Inside a PeriodProvider it uses the chosen period;
 * outside one (the committee simple Home) it reads the society's locks itself and defaults to today.
 * Until the locks load nothing is refused here: the database stays the backstop.
 */
export function useEntryGuard(societyId: string, opts?: { startToday?: boolean }): { check(date: string): string | null; defaultDate: string } {
  const period = usePeriodOptional();
  const hasPeriod = !!period;
  const [own, setOwn] = useState<{ societyId: string; locks: Locks } | null>(null);

  useEffect(() => {
    if (hasPeriod || !supabase) return;
    let cancelled = false;
    loadLocks(supabase, societyId)
      .then(r => { if (!cancelled) setOwn({ societyId, locks: r.locks }); })
      .catch(() => { /* locks unknown: the database still enforces them */ });
    return () => { cancelled = true; };
  }, [hasPeriod, societyId]);

  const locks = own && own.societyId === societyId ? own.locks : NO_LOCKS;
  const check = useCallback((date: string) => guardDate(date, locks), [locks]);
  if (period) return { check: period.checkDate, defaultDate: opts?.startToday ? todayIST() : period.defaultDate };
  return { check, defaultDate: todayIST() };
}

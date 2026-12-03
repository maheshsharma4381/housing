import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { todayIST } from '../lib/payment-details';
import { guardDate, invoiceDateNote } from '../lib/entry-guard';
import type { Locks } from '../lib/period';
import { loadLocks, usePeriodOptional } from './PeriodContext';

const NO_LOCKS: Locks = { lockedUntil: null, importedUntil: null };

/**
 * Pre-save date check for a money form. Inside a PeriodProvider it uses the chosen period;
 * outside one (the committee simple Home) it reads the society's locks itself and defaults to today.
 * Until the locks load nothing is refused here: the database stays the backstop.
 */
export function useEntryGuard(societyId: string, opts?: { startToday?: boolean }): {
  check(date: string): string | null;
  /** for a supplier's invoice date only: not refused, but a note when it falls in a locked or imported year */
  invoiceNote(date: string): string | null;
  defaultDate: string;
} {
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

  const ownLocks = own && own.societyId === societyId ? own.locks : NO_LOCKS;
  const locks = period ? period.locks : ownLocks;
  const check = useCallback((date: string) => guardDate(date, ownLocks), [ownLocks]);
  const invoiceNote = useCallback((date: string) => invoiceDateNote(date, locks), [locks]);
  if (period) return { check: period.checkDate, invoiceNote, defaultDate: opts?.startToday ? todayIST() : period.defaultDate };
  return { check, invoiceNote, defaultDate: todayIST() };
}

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { todayIST } from '../lib/payment-details';
import {
  defaultEntryDate, entryDateBlock, locksFrom, isReadOnly, periodStatus, readPeriod, savePeriod, yearOptions,
  type Locks, type Period, type YearOption, type YearStatus,
} from '../lib/period';

export interface PeriodState {
  period: Period;
  setPeriod(p: Period): void;
  years: YearOption[];
  status: YearStatus;
  readOnly: boolean;
  locks: Locks;
  /** false until the society's locks and first entry date have loaded */
  ready: boolean;
  /** the date a new entry should start with, never inside a locked part */
  defaultDate: string;
  /** null when the date can be saved, otherwise the refusal text */
  checkDate(date: string): string | null;
  isLockedDate(date: string | null | undefined): boolean;
}

const PeriodContext = createContext<PeriodState | null>(null);

const NO_LOCKS: Locks = { lockedUntil: null, importedUntil: null };

/** The society's locks and the start of an approved books import, from the database. Shared by the provider and useEntryGuard. */
export async function loadLocks(db: NonNullable<typeof supabase>, societyId: string): Promise<{ locks: Locks; fyStart: string | null }> {
  const [lockRes, impRes] = await Promise.all([
    db.rpc('books_locked_until', { p_society_id: societyId }),
    db.from('book_imports').select('as_of, fy_start').eq('society_id', societyId).eq('status', 'approved').maybeSingle(),
  ]);
  const lockedUntil = (lockRes.data as string | null) ?? null;
  const fyStart = impRes.error ? null : ((impRes.data as { fy_start?: string } | null)?.fy_start ?? null);
  return { locks: locksFrom(lockedUntil, impRes.error ? null : (impRes.data as { as_of: string } | null)), fyStart };
}

interface Loaded { societyId: string; locks: Locks; firstDate: string | null }

/** Always rendered, so the shell below it never remounts; inert (no period state offered) until both ids exist. */
export const PeriodProvider: React.FC<{ societyId: string | null; userId: string | null; children: React.ReactNode }> = ({ societyId, userId, children }) => {
  const today = todayIST();
  const [period, setPeriodState] = useState<Period>(() => readPeriod(userId ?? '', societyId ?? '', today));
  const [keyOf, setKeyOf] = useState(`${userId}:${societyId}`);
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  // the remembered period belongs to this person in this society: re-read it when either changes
  const key = `${userId}:${societyId}`;
  if (key !== keyOf) {
    setKeyOf(key);
    setPeriodState(readPeriod(userId ?? '', societyId ?? '', today));
  }

  useEffect(() => {
    const db = supabase;
    if (!db || !societyId) return;
    let cancelled = false;
    (async () => {
      const [lk, firstRes] = await Promise.all([
        loadLocks(db, societyId),
        db.from('journal_entries').select('entry_date').eq('society_id', societyId).order('entry_date', { ascending: true }).limit(1),
      ]);
      if (cancelled) return;
      const entry = (firstRes.data as { entry_date: string }[] | null)?.[0]?.entry_date ?? null;
      const dates = [lk.fyStart, entry].filter((x): x is string => !!x).sort();
      setLoaded({ societyId, locks: lk.locks, firstDate: dates[0] ?? null });
    })().catch(() => { /* no locks known: the screens still work, the database enforces the lock */ });
    return () => { cancelled = true; };
  }, [societyId]);

  const setPeriod = useCallback((p: Period) => {
    setPeriodState(p);
    if (userId && societyId) savePeriod(userId, societyId, p);
  }, [userId, societyId]);

  const cur = loaded && loaded.societyId === societyId ? loaded : null;
  const ready = !!cur;
  const locks = cur ? cur.locks : NO_LOCKS;
  const firstDate = cur ? cur.firstDate : null;

  const value = useMemo<PeriodState>(() => {
    const edge = [locks.lockedUntil, locks.importedUntil].filter((x): x is string => !!x).sort().pop() ?? null;
    return {
      period, setPeriod, locks, ready,
      years: yearOptions({ firstDate, today, ...locks }),
      status: periodStatus(period, today, locks),
      readOnly: isReadOnly(period, locks),
      defaultDate: defaultEntryDate(period, today, locks),
      checkDate: (date: string) => (date ? entryDateBlock(date, locks) : null),
      isLockedDate: (date) => !!date && !!edge && date <= edge,
    };
  }, [period, setPeriod, locks, ready, firstDate, today]);

  return <PeriodContext.Provider value={userId && societyId ? value : null}>{children}</PeriodContext.Provider>;
};

export function usePeriod(): PeriodState {
  const v = useContext(PeriodContext);
  if (!v) throw new Error('usePeriod must be used inside a PeriodProvider');
  return v;
}

export function usePeriodOptional(): PeriodState | null {
  return useContext(PeriodContext);
}

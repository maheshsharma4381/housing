// Tally-style working period: a financial year (1 Apr – 31 Mar) or custom dates.
// Pure helpers, no React and no supabase. Dates are YYYY-MM-DD strings compared as strings.

export type Period = { from: string; to: string };
export type YearStatus = 'current' | 'open' | 'locked' | 'imported';
export interface YearOption { label: string; from: string; to: string; status: YearStatus }
export interface Locks { lockedUntil: string | null; importedUntil: string | null }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-04-01" -> "1 Apr 2026", from the string parts (no Date, no timezone shifts). */
export function fmt(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** The next calendar day, "2025-03-31" -> "2025-04-01". */
export function dayAfter(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** The latest date up to which books are blocked, or null. */
export function blockDate(locks: Locks): string | null {
  const { lockedUntil: l, importedUntil: i } = locks;
  if (l && i) return l > i ? l : i;
  return l || i || null;
}

/** The locks from what the database says: the year-lock date and the approved books import (its as_of). */
export function locksFrom(lockedUntil: string | null, approvedImport: { as_of: string } | null): Locks {
  return { lockedUntil, importedUntil: approvedImport?.as_of ?? null };
}

export function fyFor(date: string): Period {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

export function fyLabel(p: Period): string {
  const y = Number(p.from.slice(0, 4));
  return `FY ${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

export function isWholeFy(p: Period): boolean {
  const fy = fyFor(p.from);
  return p.from === fy.from && p.to === fy.to;
}

export function periodLabel(p: Period): string {
  return isWholeFy(p) ? fyLabel(p) : periodDates(p);
}

export function periodDates(p: Period): string {
  return `${fmt(p.from)} – ${fmt(p.to)}`;
}

export function inPeriod(date: string | null | undefined, p: Period): boolean {
  return !!date && date >= p.from && date <= p.to;
}

export function periodStatus(p: Period, today: string, locks: Locks): YearStatus {
  if (locks.lockedUntil && p.to <= locks.lockedUntil) return 'locked';
  if (locks.importedUntil && p.to <= locks.importedUntil) return 'imported';
  if (today >= p.from && today <= p.to) return 'current';
  return 'open';
}

export function yearOptions(args: { firstDate: string | null; today: string } & Locks): YearOption[] {
  const cur = fyFor(args.today);
  const startYear = Number((args.firstDate ? fyFor(args.firstDate) : cur).from.slice(0, 4));
  const out: YearOption[] = [];
  for (let y = Number(cur.from.slice(0, 4)); y >= startYear; y--) {
    const p = { from: `${y}-04-01`, to: `${y + 1}-03-31` };
    out.push({ label: fyLabel(p), ...p, status: periodStatus(p, args.today, args) });
  }
  return out;
}

export function isReadOnly(p: Period, locks: Locks): boolean {
  const b = blockDate(locks);
  return !!b && p.to <= b;
}

export function defaultEntryDate(p: Period, today: string, locks: Locks): string {
  let d = today >= p.from && today <= p.to ? today : p.to < today ? p.to : p.from;
  const b = blockDate(locks);
  if (b && d <= b) {
    const next = dayAfter(b);
    d = next <= p.to ? next : p.to;
  }
  return d;
}

export function entryDateBlock(date: string, locks: Locks): string | null {
  const b = blockDate(locks);
  if (!b || date > b) return null;
  const why = locks.lockedUntil && date <= locks.lockedUntil ? 'is locked' : 'is before your imported books';
  return `${fyLabel(fyFor(date))} ${why} — choose a date after ${fmt(b)}`;
}

const key = (userId: string, societyId: string) => `sahvaas.period.${userId}.${societyId}`;

export function readPeriod(userId: string, societyId: string, today: string, storage?: Pick<Storage, 'getItem'>): Period {
  try {
    const s = storage ?? window.localStorage;
    const raw = s.getItem(key(userId, societyId));
    if (raw) {
      const v = JSON.parse(raw) as { from?: unknown; to?: unknown };
      if (typeof v.from === 'string' && typeof v.to === 'string' && ISO.test(v.from) && ISO.test(v.to) && v.from <= v.to) {
        return { from: v.from, to: v.to };
      }
    }
  } catch { /* no storage, or unreadable: fall through */ }
  return fyFor(today);
}

export function savePeriod(userId: string, societyId: string, p: Period, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const s = storage ?? window.localStorage;
    s.setItem(key(userId, societyId), JSON.stringify({ from: p.from, to: p.to }));
  } catch { /* storage unavailable: the period just is not remembered */ }
}

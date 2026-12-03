// Pre-save date check for money forms. Pure: no React, no supabase.
import { blockDate, dayAfter, entryDateBlock, fmt, fyFor, fyLabel, type Locks } from './period.ts';

/** null when the date can be saved (a blank date is left to the form's own required-field check), else the refusal text. */
export function guardDate(date: string, locks: Locks): string | null {
  if (!date || !date.trim()) return null;
  return entryDateBlock(date, locks);
}

/**
 * Invoice dates are the supplier's real date (GST matching), so a date in a locked or imported year is not refused.
 * Instead the form shows this note: the bill reaches the books on the first open day. null when there is nothing to say.
 */
export function invoiceDateNote(date: string, locks: Locks): string | null {
  if (!date || !date.trim()) return null;
  const b = blockDate(locks);
  if (!b || date > b) return null;
  const why = locks.lockedUntil && date <= locks.lockedUntil ? 'is locked' : 'is before your imported books';
  return `${fyLabel(fyFor(date))} ${why} — this bill goes into the books on ${fmt(dayAfter(b))}.`;
}

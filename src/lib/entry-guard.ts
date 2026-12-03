// Pre-save date check for money forms. Pure: no React, no supabase.
import { entryDateBlock, type Locks } from './period.ts';

/** null when the date can be saved (a blank date is left to the form's own required-field check), else the refusal text. */
export function guardDate(date: string, locks: Locks): string | null {
  if (!date || !date.trim()) return null;
  return entryDateBlock(date, locks);
}

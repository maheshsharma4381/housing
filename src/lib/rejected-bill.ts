// Editing a rejected vendor bill: the columns to save, with TDS worked out again for the corrected amount.
import type { TdsSuggestion } from '../types/database.ts';

export interface RejectedBillForm {
  title: string; invoiceNumber: string; invoiceDate: string; subtotal: number; gst: number; tds: number; tdsReason: string;
}

/** What the bill holds now (only the suggested TDS matters when no new suggestion is available). */
export interface RejectedBillNow { subtotal?: number | string | null; invoice_date?: string | null; tds_suggested?: number | string | null }

/** A suggestion with the amount and invoice date it was worked out for. */
export interface KeyedSuggestion { subtotal: number; invoiceDate: string; suggestion: TdsSuggestion }

/** The amount or invoice date differs from what the bill holds, so its stored TDS can no longer be trusted. */
export function taxBasisChanged(bill: RejectedBillNow, form: Pick<RejectedBillForm, 'subtotal' | 'invoiceDate'>): boolean {
  return form.subtotal !== Number(bill.subtotal ?? 0) || form.invoiceDate !== (bill.invoice_date ?? '');
}

/** The suggestion, only if it was worked out for the form's current amount and date. */
export function currentSuggestion(form: Pick<RejectedBillForm, 'subtotal' | 'invoiceDate'>, k: KeyedSuggestion | null): TdsSuggestion | null {
  return k && k.subtotal === form.subtotal && k.invoiceDate === form.invoiceDate ? k.suggestion : null;
}

/** The update for the bill, or the message the form shows. The database refuses a TDS that differs from the suggestion without a reason. */
export function rejectedBillPatch(bill: RejectedBillNow, form: RejectedBillForm, given: KeyedSuggestion | null):
  { patch: Record<string, unknown> } | { error: string } {
  if (form.title.trim().length < 3 || form.subtotal <= 0) return { error: 'Add what the bill is for and the amount.' };
  const suggestion = currentSuggestion(form, given);
  if (!suggestion && taxBasisChanged(bill, form)) return { error: 'TDS is still being worked out for the new amount. Wait a moment and try again.' };
  const suggested = suggestion ? Number(suggestion.amount) : bill.tds_suggested == null ? null : Number(bill.tds_suggested);
  const reason = form.tdsReason.trim();
  const differs = suggested != null && form.tds !== suggested;
  if (differs && !reason) return { error: 'You changed the TDS — add a reason.' };
  const patch: Record<string, unknown> = {
    title: form.title.trim(), invoice_number: form.invoiceNumber.trim() || null, invoice_date: form.invoiceDate || null,
    subtotal: form.subtotal, gst_amount: form.gst, tds_amount: form.tds,
    tds_override_reason: differs ? reason : null,
  };
  if (suggestion) {
    patch.tds_suggested = suggested;
    patch.tds_nature = suggestion.nature ?? null;
    patch.tds_section = suggestion.applies ? suggestion.section ?? null : null;
    patch.tds_rate = suggestion.applies ? suggestion.rate : null;
    patch.tds_rule_id = suggestion.rule_id ?? null;
  }
  return { patch };
}

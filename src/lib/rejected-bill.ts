// Editing a rejected vendor bill: the columns to save, with TDS worked out again for the corrected amount.
import type { TdsSuggestion } from '../types/database.ts';

export interface RejectedBillForm {
  title: string; invoiceNumber: string; invoiceDate: string; subtotal: number; gst: number; tds: number; tdsReason: string;
}

/** What the bill holds now (only the suggested TDS matters when no new suggestion is available). */
export interface RejectedBillNow { tds_suggested?: number | string | null }

/** The update for the bill, or the message the form shows. The database refuses a TDS that differs from the suggestion without a reason. */
export function rejectedBillPatch(bill: RejectedBillNow, form: RejectedBillForm, suggestion: TdsSuggestion | null):
  { patch: Record<string, unknown> } | { error: string } {
  if (form.title.trim().length < 3 || form.subtotal <= 0) return { error: 'Add what the bill is for and the amount.' };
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

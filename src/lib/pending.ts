// Older things that still need action stay on the list when the working period moves past them.
// Pure helpers, no React and no supabase.
import type { BillStatus, ExpenseStatus, PaymentStatus } from '../types/database.ts';
import { fyFor, fyLabel, type Period } from './period.ts';

export function isPendingBill(b: { status: BillStatus }): boolean {
  return b.status === 'issued' || b.status === 'partially_paid' || b.status === 'overdue';
}

/** To verify: awaiting verification, or a cheque that has not cleared (and was not rejected or refunded). */
export function isPendingPayment(p: { status: PaymentStatus; payment_method?: string | null; cleared_at?: string | null }): boolean {
  if (p.status === 'pending_verification') return true;
  return p.payment_method === 'cheque' && !p.cleared_at && p.status !== 'rejected' && p.status !== 'refunded';
}

export function isPendingExpense(e: { status: ExpenseStatus }): boolean {
  return e.status === 'pending_approval' || e.status === 'rejected' || e.status === 'approved';
}

/** The period's rows first, then pending rows dated before the period, once each, tagged with their financial year. */
export function mergePeriodAndPending<T extends { id: string }>(
  inPeriod: T[], pending: T[], dateOf: (t: T) => string | null, p: Period,
): (T & { yearTag?: string })[] {
  const seen = new Set(inPeriod.map(r => r.id));
  const out: (T & { yearTag?: string })[] = [...inPeriod];
  for (const r of pending) {
    const d = dateOf(r);
    if (!d || d >= p.from || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push({ ...r, yearTag: fyLabel(fyFor(d)) });
  }
  return out;
}

const IST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

/** A vendor bill's date: invoice date, else approval, else created, as an India date. */
export function expenseDate(e: { invoice_date?: string | null; approved_at?: string | null; created_at: string }): string {
  if (e.invoice_date) return e.invoice_date.slice(0, 10);
  return IST.format(new Date(e.approved_at || e.created_at));
}

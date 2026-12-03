// Older things that still need action stay on the list when the working period moves past them.
// Pure helpers, no React and no supabase.
import type { BillStatus, ExpenseStatus, PaymentStatus } from '../types/database.ts';
import { dayAfter, fyFor, fyLabel, type Period } from './period.ts';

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

/** The period's rows first, then pending rows dated outside the period (before or after it), once each, tagged with their financial year. */
export function mergePeriodAndPending<T extends { id: string }>(
  inPeriod: T[], pending: T[], dateOf: (t: T) => string | null, p: Period,
): (T & { yearTag?: string })[] {
  const seen = new Set(inPeriod.map(r => r.id));
  const out: (T & { yearTag?: string })[] = [...inPeriod];
  for (const r of pending) {
    const d = dateOf(r);
    if (!d || (d >= p.from && d <= p.to) || seen.has(r.id)) continue;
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

/** Bill cards: billed and collected for the period's own bills; outstanding also counts the pending ones of other years (tagged). Cancelled bills are left out. */
export function periodTotals(rows: { yearTag?: string; status?: BillStatus; total_amount: number | string; amount_paid: number | string; balance_due: number | string }[]):
  { billed: number; collected: number; outstanding: number; otherYearsOutstanding: number } {
  const t = { billed: 0, collected: 0, outstanding: 0, otherYearsOutstanding: 0 };
  for (const r of rows) {
    if (r.status === 'cancelled') continue;
    const due = Number(r.balance_due);
    if (r.yearTag) { t.otherYearsOutstanding += due; t.outstanding += due; continue; }
    t.billed += Number(r.total_amount);
    t.collected += Number(r.amount_paid);
    t.outstanding += due;
  }
  return t;
}

/** PostgREST `or` filter for the vendor bills of a period: by invoice date, else (no invoice date) by approval or creation date, India time.
 *  The end bound is the start of the next day (lt), so the period's last second is inside. */
export function expensePeriodFilter(p: Period): string {
  const a = `${p.from}T00:00:00+05:30`;
  const b = `${dayAfter(p.to)}T00:00:00+05:30`;
  return `and(invoice_date.gte.${p.from},invoice_date.lte.${p.to}),`
    + `and(invoice_date.is.null,approved_at.gte.${a},approved_at.lt.${b}),`
    + `and(invoice_date.is.null,created_at.gte.${a},created_at.lt.${b})`;
}

/** A bank statement line still waiting for a match (the Open tab). */
export function isOpenBankLine(l: { match_kind: string | null }): boolean {
  return !l.match_kind;
}

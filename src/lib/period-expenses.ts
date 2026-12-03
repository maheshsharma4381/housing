// Vendor bills of a period plus ones of other years still waiting (approval, correction, payment), once each, those tagged.
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAll } from './fetch-all';
import { expenseDate, expensePeriodFilter, isPendingExpense, mergePeriodAndPending } from './pending';
import type { Period } from './period';
import type { ExpenseStatus } from '../types/database';

type Row = { id: string; status: ExpenseStatus; invoice_date?: string | null; approved_at?: string | null; created_at: string };

export async function loadPeriodExpenses<T extends Row>(
  db: SupabaseClient, societyId: string, select: string, p: Period,
): Promise<{ data: (T & { yearTag?: string })[]; error: { message: string } | null }> {
  const [inRes, oldRes] = await Promise.all([
    fetchAll<T>(async (a, b) => (await db.from('expenses').select(select).eq('society_id', societyId)
      .or(expensePeriodFilter(p)).order('created_at', { ascending: false }).order('id').range(a, b)) as never),
    fetchAll<T>(async (a, b) => (await db.from('expenses').select(select).eq('society_id', societyId)
      .in('status', ['pending_approval', 'rejected', 'approved']).or(`invoice_date.lt.${p.from},invoice_date.gt.${p.to},invoice_date.is.null`)
      .order('created_at', { ascending: false }).order('id').range(a, b)) as never),
  ]);
  const error = inRes.error ?? oldRes.error;
  // the database filter is wide; the exact period test is the bill's own date
  const inPeriodRows = (inRes.data ?? []).filter(e => { const d = expenseDate(e); return d >= p.from && d <= p.to; });
  const pending = (oldRes.data ?? []).filter(isPendingExpense);
  return { data: mergePeriodAndPending<T>(inPeriodRows, pending, expenseDate, p), error };
}

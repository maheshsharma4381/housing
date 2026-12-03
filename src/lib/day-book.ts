export type VoucherType = 'Bill' | 'Receipt' | 'Purchase' | 'Payment' | 'Depreciation' | 'Opening' | 'Journal';

export const VOUCHER_TYPES: VoucherType[] = ['Bill', 'Receipt', 'Purchase', 'Payment', 'Depreciation', 'Opening', 'Journal'];

export interface JournalRow {
  id: string;
  entry_number: string;
  entry_date: string;
  reference_event_type: string | null;
  narration: string;
  ledger_entries: { id: string; amount: number; accounts: { code: string; name: string } | null }[];
}

export interface DayBookRow {
  id: string;
  date: string;
  particulars: string;
  type: VoucherType;
  number: string;
  debit: number;
  credit: number;
}

/** A correction of an earlier, locked year, posted into this one (shown with a Prior period chip). */
export function isPriorPeriod(eventType: string | null | undefined): boolean {
  return eventType === 'adjustment.prior_period';
}

export function voucherType(eventType: string | null | undefined): VoucherType {
  const e = eventType ?? '';
  if (e.startsWith('bill.')) return 'Bill';
  // opening anything (opening., opening_balance., opening_advance.) is an Opening entry, not a receipt
  if (e.startsWith('opening') || e === 'import.opening') return 'Opening';
  if (e.startsWith('payment.') || e.startsWith('advance.')) return 'Receipt';
  if (e === 'expense.approved' || e === 'expense.self_approved') return 'Purchase';
  if (e === 'expense.paid' || e === 'expense.payment_recorded' || e.startsWith('vendor_payment.') || e === 'tds.deposited') return 'Payment';
  if (e.startsWith('depreciation.')) return 'Depreciation';
  return 'Journal';
}

/** One line per entry: its total once, under Credit for Payment and Purchase, under Debit for the rest. */
export function dayBookRow(j: JournalRow): DayBookRow {
  const type = voucherType(j.reference_event_type);
  const total = j.ledger_entries.reduce((s, l) => s + (Number(l.amount) > 0 ? Number(l.amount) : 0), 0);
  const onCredit = type === 'Payment' || type === 'Purchase';
  return {
    id: j.id, date: j.entry_date, particulars: j.narration?.trim() ? j.narration : '—', type, number: j.entry_number,
    debit: onCredit ? 0 : total, credit: onCredit ? total : 0,
  };
}

export function dayBookTotals(rows: DayBookRow[]): { debit: number; credit: number } {
  return { debit: rows.reduce((s, r) => s + r.debit, 0), credit: rows.reduce((s, r) => s + r.credit, 0) };
}

/** Oldest first: by date, then entry number (numeric-aware, so JV-9 comes before JV-10), then id. */
export function sortDayBook(rows: DayBookRow[]): DayBookRow[] {
  return [...rows].sort((a, b) => a.date.localeCompare(b.date)
    || a.number.localeCompare(b.number, undefined, { numeric: true })
    || a.id.localeCompare(b.id));
}

// Payment details: what a payment form asks for per method, the receipt line and the status labels.
// paymentFormProblem gives the same messages as payment_details_check (047), so the form stops before the server does.
import type { Payment } from '../types/database';
import { formatINR } from './inr.ts';

export type PaymentMethod = 'upi' | 'neft_rtgs' | 'cheque' | 'cash';

export const PAYMENT_METHODS: { key: PaymentMethod; label: string }[] = [
  { key: 'upi', label: 'UPI' },
  { key: 'neft_rtgs', label: 'Net banking (NEFT / RTGS / IMPS)' },
  { key: 'cheque', label: 'Cheque' },
  { key: 'cash', label: 'Cash' },
];

export interface PaymentForm {
  method: PaymentMethod;
  amount: string;
  /** YYYY-MM-DD */
  date: string;
  reference: string;
  chequeNumber: string;
  chequeBank: string;
  /** YYYY-MM-DD */
  chequeDate: string;
  receivedByUserId: string;
  receivedByName: string;
}

const DAY_MS = 86_400_000;
const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const ymd = (s: string) => new Date(`${s}T00:00:00Z`);

/** A date minus whole calendar months, clamped to the month end (31 May - 3 months = 28 Feb), as Postgres does. */
function minusMonths(iso: string, months: number): string {
  const d = ymd(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return isoDate(d);
}

export function paymentFormProblem(f: PaymentForm, today: string): string | null {
  const amount = Number(f.amount);
  if (!f.amount.trim() || !Number.isFinite(amount) || Math.round(amount * 100) <= 0) return 'The amount must be more than 0';
  if (!f.date) return 'Enter the date paid';
  if (f.date > today) return 'The date paid cannot be in the future';
  if (f.date < isoDate(new Date(ymd(today).getTime() - 365 * DAY_MS))) return 'The date paid cannot be more than 365 days ago';

  const ref = f.reference.trim();
  if (f.method === 'upi') {
    return /^[0-9]{12}$/.test(ref) ? null : 'The UTR must be exactly 12 digits';
  }
  if (f.method === 'neft_rtgs') {
    return /^[A-Za-z0-9]{6,22}$/.test(ref) ? null : 'The UTR / reference no. must be 6 to 22 letters or digits';
  }
  if (f.method === 'cheque') {
    if (!/^[0-9]{6}$/.test(f.chequeNumber.trim())) return 'Cheque number must be 6 digits';
    const bank = f.chequeBank.trim();
    if (bank.length < 2 || bank.length > 80) return 'Enter the bank the cheque is drawn on (2 to 80 characters)';
    if (!f.chequeDate.trim()) return 'Enter the cheque date';
    // A cheque is valid for 3 months from its date; a post-dated cheque is allowed
    if (f.chequeDate < minusMonths(f.date, 3)) return 'The cheque date cannot be more than 3 months before the date paid';
    return null;
  }
  const name = f.receivedByName.trim();
  if (!f.receivedByUserId.trim() && !name) return 'Choose who received the cash';
  if (!f.receivedByUserId.trim() && (name.length < 2 || name.length > 120)) {
    return 'Enter the name of the person who received the cash (2 to 120 characters)';
  }
  return null;
}

/** The p_details JSON for the method, with empty keys left out. */
export function paymentDetails(f: PaymentForm): Record<string, string> {
  const raw: Record<string, string> =
    f.method === 'upi' || f.method === 'neft_rtgs' ? { reference: f.reference }
    : f.method === 'cheque' ? { cheque_number: f.chequeNumber, cheque_bank: f.chequeBank, cheque_date: f.chequeDate }
    : { received_by_user_id: f.receivedByUserId, received_by_name: f.receivedByName };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (v.trim()) out[k] = v.trim();
  return out;
}

const ddmmyyyy = (iso: string) => iso.split('-').reverse().join('-');

export function methodLine(
  p: Pick<Payment, 'payment_method' | 'transaction_reference_utr' | 'cheque_number' | 'cheque_bank' | 'cheque_date' | 'received_by_name'>
    & { receivedBy?: string | null },
): string {
  switch (p.payment_method) {
    case 'upi': return `UPI · UTR ${p.transaction_reference_utr}`;
    case 'neft_rtgs': return `Net banking · UTR ${p.transaction_reference_utr}`;
    case 'cheque': return `Cheque no. ${p.cheque_number} · ${p.cheque_bank} · dated ${p.cheque_date ? ddmmyyyy(p.cheque_date) : ''}`;
    default: {
      const by = p.received_by_name || p.receivedBy;
      return by ? `Cash · received by ${by}` : 'Cash';
    }
  }
}

export function paymentStatusLabel(p: Pick<Payment, 'status' | 'payment_method' | 'verification_notes'>): string {
  if (p.status === 'pending_verification') return p.payment_method === 'cheque' ? 'Waiting to clear' : 'Waiting for verification';
  if (p.status === 'verified') return 'Verified';
  const notes = p.verification_notes ?? '';
  if (notes.startsWith('Cheque bounced')) return 'Cheque bounced';
  if (notes === 'Withdrawn by member') return 'Withdrawn';
  return 'Rejected';
}

export function extraNote(amount: number, outstanding: number): string | null {
  const extra = Math.round((amount - outstanding) * 100) / 100;
  return extra > 0 ? `${formatINR(extra)} more than due will be kept as an advance for future bills` : null;
}

/**
 * Record payment's "Verify this one": cash, UPI and net banking can be verified there. A cheque is not verified until
 * it clears (Cleared in To verify, or the bank statement), so it shows "Already entered — waits to clear".
 */
export function verifiableFromRecord(method: PaymentMethod): boolean {
  return method !== 'cheque';
}

/** Money that can show up on a bank statement: everything but cash. */
export function comesThroughBank(method: PaymentMethod): boolean {
  return method !== 'cash';
}

/** What committee cash says after it was recorded, when its verification removed a late fee. */
export function lateFeeRemovedNote(waived: number | string | null | undefined): string | null {
  const amount = Number(waived ?? 0);
  return Number.isFinite(amount) && amount > 0 ? `Late fee of ${formatINR(amount)} removed` : null;
}

/** Today's date in India (YYYY-MM-DD): the payment date checks use India's date wherever the phone is. */
export function todayIST(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
}

/** An empty form for a method, dated today. */
export function emptyPaymentForm(method: PaymentMethod, amount: string, today: string): PaymentForm {
  return { method, amount, date: today, reference: '', chequeNumber: '', chequeBank: '', chequeDate: today, receivedByUserId: '', receivedByName: '' };
}

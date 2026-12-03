'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../../../lib/supabase/client';
import { formatINR } from '../../../lib/inr';
import { contactLine } from '../../../lib/mobile';
import { Link } from '../../../router/RouterContext';
import { EmptyState } from '../../../components/EmptyState';
import { Payment, Unit } from '../../../types/database';
import { receiptText, whatsappLink } from '../../../lib/messages';
import { describeNotify, notify } from '../../../lib/notify';
import { type BankLedger, defaultBankId, fetchBankLedgers } from '../../../lib/banks';
import { QrCode, CheckCircle2, XCircle, ReceiptIndianRupee as Receipt, MessageCircle, Plus, X } from 'lucide-react';
import { useAuth, COMMITTEE_ROLES } from '../../../context/AuthContext';
import { useEntryGuard } from '../../../context/useEntryGuard';
import { usePeriodOptional } from '../../../context/PeriodContext';
import { fetchAll } from '../../../lib/fetch-all';
import { isPendingPayment, mergePeriodAndPending } from '../../../lib/pending';
import { PaymentDetailsForm } from '../../../components/PaymentDetailsForm';
import {
  emptyPaymentForm, lateFeeRemovedNote, methodLine, paymentDetails, paymentFormProblem, paymentStatusLabel, todayIST, verifiableFromRecord,
  type PaymentForm,
} from '../../../lib/payment-details';
import { Banner } from '../../../components/Banner';
import { PageHeader } from '../../../components/ui/PageHeader';
import { Card, CardHeader } from '../../../components/ui/Card';
import { Button } from '../../../components/ui/Button';
import { Badge, statusTone } from '../../../components/ui/Badge';
import { Field, fieldClass } from '../../../components/ui/Field';
import { cn } from '../../../components/ui/cn';
import { promptDialog, toast } from '../../../components/ui/feedback';

type PaymentRow = Payment & { profiles: { full_name: string; email: string; phone?: string | null } | null; yearTag?: string };

interface PaymentsTabProps {
  societyId: string;
  societyName?: string;
  units: Unit[];
  onChanged: () => void;
  /** the committee, the Accountant and a CA with manage_accounts may verify and record */
  canVerify: boolean;
}

export const PaymentsTab: React.FC<PaymentsTabProps> = ({ societyId, societyName, units, onChanged, canVerify }) => {
  const { user, societyMemberships } = useAuth();
  // Cash is recorded only by a committee member (a CA or platform admin records cheques)
  const isCommittee = societyMemberships.some(m => m.society_id === societyId && COMMITTEE_ROLES.includes(m.role));
  const periodState = usePeriodOptional();
  const from = periodState?.period.from ?? null;
  const to = periodState?.period.to ?? null;
  // read-only period: Record payment is hidden (an old unpaid bill is paid from the current year)
  const readOnly = !!periodState?.readOnly;
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inBank, setInBank] = useState<Map<string, string>>(new Map());
  const [banks, setBanks] = useState<BankLedger[]>([]);
  const [bankFor, setBankFor] = useState<Record<string, string>>({});
  // late fee waiver step before approving
  const [waiver, setWaiver] = useState<{ p: PaymentRow; bills: { bill_number: string; amount: number }[]; waive: boolean } | null>(null);
  // Record payment dialog
  const [recording, setRecording] = useState(false);
  const [recUnit, setRecUnit] = useState('');
  const guard = useEntryGuard(societyId);
  const [recForm, setRecForm] = useState<PaymentForm>(() => emptyPaymentForm(isCommittee ? 'cash' : 'cheque', '', guard.defaultDate));
  const [recError, setRecError] = useState<string | null>(null);
  const [recSaving, setRecSaving] = useState(false);
  const [recDone, setRecDone] = useState<{ paymentId: string; receipt: string; lateFeeWaived: number } | null>(null);
  const today = todayIST();

  const unitNumber = (id: string) => units.find(u => u.id === id)?.unit_number ?? '—';

  // only the latest load may write state: a slower, older period must not overwrite a newer one
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!supabase) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    const select = '*, profiles:user_id (full_name, email, phone)';
    let rows: PaymentRow[];
    let loadErr: { message: string } | null;
    if (from && to) {
      // the period's payments, then waiting ones (to verify, or a cheque not cleared) of any other date, before or after the period;
      // the waiting query has no date filter, the merge keeps only the ones outside the period
      const db = supabase;
      const [inRes, oldRes] = await Promise.all([
        fetchAll<PaymentRow>(async (a, b) => (await db.from('payments').select(select).eq('society_id', societyId)
          .gte('payment_date', from).lte('payment_date', to).order('created_at', { ascending: false }).order('id').range(a, b)) as never),
        fetchAll<PaymentRow>(async (a, b) => (await db.from('payments').select(select).eq('society_id', societyId)
          .or('status.eq.pending_verification,and(payment_method.eq.cheque,cleared_at.is.null,status.not.in.(rejected,refunded))')
          .order('created_at', { ascending: false }).order('id').range(a, b)) as never),
      ]);
      loadErr = inRes.error ?? oldRes.error;
      rows = mergePeriodAndPending(inRes.data ?? [], (oldRes.data ?? []).filter(isPendingPayment), p => p.payment_date, { from, to });
    } else {
      const { data, error: e } = await supabase.from('payments').select(select).eq('society_id', societyId)
        .order('created_at', { ascending: false }).limit(200);
      loadErr = e;
      rows = ((data ?? []) as unknown) as PaymentRow[];
    }
    if (seq !== loadSeq.current) return;
    setError(loadErr ? loadErr.message : null);
    setPayments(rows);
    setLoading(false);
    // Lines matched in Bank statement match (Pro); empty on other plans
    const { data: lines } = await supabase.from('bank_transactions').select('reconciled_payment_id, transaction_date')
      .eq('society_id', societyId).not('reconciled_payment_id', 'is', null).limit(1000);
    if (seq !== loadSeq.current) return;
    setInBank(new Map((lines ?? []).map(l => [l.reconciled_payment_id as string, l.transaction_date as string])));
    const bk = await fetchBankLedgers(supabase, societyId).catch(() => []);
    if (seq === loadSeq.current) setBanks(bk);
  }, [societyId, from, to]);

  // Only when the society has more than one bank, and the bank statement has not already decided
  const asksBank = (p: PaymentRow) => banks.length > 1 && p.payment_method !== 'cash' && !inBank.has(p.id);

  useEffect(() => {
    load();
  }, [load]);

  const reject = async (p: PaymentRow) => {
    const cheque = p.payment_method === 'cheque';
    const reason = await promptDialog({
      title: `${cheque ? 'Mark bounced' : 'Reject'} ${formatINR(p.amount)} from flat ${unitNumber(p.unit_id)}?`,
      body: cheque ? 'The resident sees this reason.' : 'The resident sees this reason and can submit the right UTR.',
      label: 'Reason', placeholder: cheque ? 'Cheque returned by the bank' : 'UTR not found in the bank statement', minLength: 3,
      confirmText: cheque ? 'Mark bounced' : 'Reject payment', tone: 'danger',
    });
    if (reason) void decide(p, false, reason);
  };

  // Before approving: if verifying removes a late fee, show it with a tick-box (ticked by default)
  const bankSelect = (p: PaymentRow) => (
    <label className="flex items-center gap-2 text-[13px] text-fg-muted">
      Received in
      <select
        value={bankFor[p.id] ?? defaultBankId(banks, 'receipt') ?? ''}
        onChange={e => setBankFor(b => ({ ...b, [p.id]: e.target.value }))}
        className={cn(fieldClass, 'h-9 w-auto')}
      >
        {banks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
  );

  const approve = async (p: PaymentRow) => {
    if (!supabase) return;
    setError(null);
    const { data, error: waiverErr } = await supabase.rpc('payment_late_fee_waiver', { p_payment_id: p.id });
    // never verify without knowing whether a late fee is being waived
    if (waiverErr) { setError(waiverErr.message); return; }
    const bills = Array.isArray(data) ? (data as { bill_number: string; amount: number }[]) : [];
    if (bills.length === 0) { void decide(p, true); return; }
    setWaiver({ p, bills, waive: true });
  };

  const decide = async (p: PaymentRow, approve: boolean, rejectReason = '', waiveLateFee = true) => {
    if (!supabase) return;
    setBusyId(p.id);
    setError(null);
    if (approve && asksBank(p)) {
      const { error: bankErr } = await supabase.rpc('set_payment_bank', {
        p_payment_id: p.id, p_bank_ledger_id: bankFor[p.id] ?? defaultBankId(banks, 'receipt'),
      });
      // A payment matched on a bank statement goes to that bank; anything else stops here
      if (bankErr && !bankErr.message.includes('matched to a bank statement line')) {
        setBusyId(null);
        setError(bankErr.message);
        return;
      }
    }
    const { data, error: rpcErr } = await supabase.rpc('verify_payment', {
      p_payment_id: p.id,
      p_approve: approve,
      p_notes: approve ? null : rejectReason.trim(),
      p_waive_late_fee: waiveLateFee,
    });
    setBusyId(null);
    if (rpcErr) {
      setError(rpcErr.message);
      return;
    }
    const r = data as { status: string; receipt_number?: string; allocated?: number; unallocated?: number };
    const emailed = approve ? await notify('receipt', p.id) : null;
    toast.success(
      approve
        ? `Verified ${formatINR(p.amount)} from flat ${unitNumber(p.unit_id)}. Receipt ${r.receipt_number}.` +
            (Number(r.unallocated) > 0 ? ` ${formatINR(r.unallocated)} exceeds the dues and will be adjusted against the next bill.` : '') +
            (emailed ? describeNotify(emailed, 'resident') : '')
        : p.payment_method === 'cheque' ? `Marked cheque ${p.cheque_number} as bounced.` : `Rejected payment UTR ${p.transaction_reference_utr}.`
    );
    load();
    onChanged();
  };

  const pending = payments.filter(p => p.status === 'pending_verification');
  const history = payments.filter(p => p.status !== 'pending_verification');
  const openRecord = () => {
    setRecUnit('');
    setRecForm(emptyPaymentForm(isCommittee ? 'cash' : 'cheque', '', guard.defaultDate));
    setRecError(null);
    setRecDone(null);
    setRecording(true);
  };

  const saveRecord = async () => {
    if (!supabase) return;
    if (!recUnit) { setRecError('Choose the flat'); return; }
    const form = recForm.method === 'cash' ? { ...recForm, receivedByUserId: user?.id ?? '' } : recForm;
    const problem = paymentFormProblem(form, today);
    if (problem) { setRecError(problem); return; }
    const blocked = guard.check(form.date);
    if (blocked) { setRecError(blocked); return; }
    setRecSaving(true);
    setRecError(null);
    const { data, error: rpcErr } = await supabase.rpc('record_payment', {
      p_unit_id: recUnit, p_method: form.method, p_amount: Number(form.amount), p_payment_date: form.date, p_details: paymentDetails(form),
    });
    setRecSaving(false);
    if (rpcErr) { setRecError(rpcErr.message); return; }
    const r = data as { payment_id: string; status: string; receipt_number?: string; late_fee_waived?: number };
    load();
    onChanged();
    if (r.status === 'verified') setRecDone({ paymentId: r.payment_id, receipt: r.receipt_number ?? '', lateFeeWaived: Number(r.late_fee_waived ?? 0) });
    else { setRecording(false); toast.success(`Cheque recorded for flat ${unitNumber(recUnit)}. It stays in To verify until it clears.`); }
  };

  const recPending = recUnit ? pending.filter(p => p.unit_id === recUnit) : [];
  const methodOptions = isCommittee ? (['cash', 'cheque'] as const) : (['cheque'] as const);

  const who = (p: PaymentRow) => [p.profiles?.full_name, contactLine(p.profiles)].filter(Boolean).join(' · ');

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payments received"
        description="Match each UTR with your bank statement or UPI app, then verify. A verified payment settles the flat's oldest dues first and issues a receipt."
        actions={canVerify && !readOnly ? <Button onClick={openRecord} leftIcon={<Plus className="w-4 h-4" />}>Record payment</Button> : undefined}
      />

      <Banner tone="error">{error}</Banner>

      {/* To verify first (brief J3) */}
      <Card>
        <CardHeader title="To verify" actions={<Badge tone={pending.length > 0 ? 'warning' : 'neutral'}>{pending.length}</Badge>} />
        {pending.length === 0 && !loading ? (
          <EmptyState bare icon={QrCode} title="Nothing to verify" description="When residents submit a UPI reference (UTR), it shows up here." />
        ) : (
          <ul className="divide-y divide-border">
            {pending.map(p => (
              <li key={p.id} className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-lg font-semibold tabular-nums">{formatINR(p.amount)}</span>
                    <span className="font-semibold text-fg">· {unitNumber(p.unit_id)}</span>
                  </div>
                  {who(p) && <div className="text-[13px] text-fg-muted truncate">{who(p)}</div>}
                  <div className="text-[13px] text-fg-muted">
                    <span className="text-fg">{methodLine(p)}</span> · {fmtDate(p.payment_date)}{p.yearTag && <> <Badge tone="warning">{p.yearTag}</Badge></>}
                  </div>
                  {inBank.has(p.id) && (
                    <div className="text-[13px] text-success flex items-center gap-1">
                      <CheckCircle2 className="w-4 h-4" aria-hidden="true" /> In the bank statement ({fmtDate(inBank.get(p.id) ?? '')})
                    </div>
                  )}
                  {asksBank(p) && <div className="pt-1">{bankSelect(p)}</div>}
                </div>
                {canVerify && (
                  <div className="flex gap-2 shrink-0">
                    <Button variant="secondary" className="flex-1 sm:flex-none text-danger hover:text-danger" onClick={() => reject(p)} disabled={busyId !== null} leftIcon={<XCircle className="w-4 h-4" />}>
                      {p.payment_method === 'cheque' ? 'Bounced' : 'Reject'}
                    </Button>
                    <Button className="flex-1 sm:flex-none" onClick={() => approve(p)} loading={busyId === p.id} disabled={busyId !== null} leftIcon={<CheckCircle2 className="w-4 h-4" />}>
                      {p.payment_method === 'cheque' ? 'Cleared' : 'Verify'}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {history.length > 0 && (
        <Card>
          <CardHeader title="History" description={from ? 'In this period' : 'Latest 200 payments'} />
          <ul className="divide-y divide-border">
            {history.map(p => (
              <li key={p.id} className="px-4 sm:px-5 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-fg">
                    <span className="tabular-nums">{formatINR(p.amount)}</span> · {unitNumber(p.unit_id)}
                    {p.profiles?.full_name && <span className="text-fg-muted font-normal"> · {p.profiles.full_name}</span>}
                  </div>
                  <div className="text-[13px] text-fg-muted truncate">
                    {methodLine(p)} · {fmtDate(p.payment_date)}{p.yearTag && <> <Badge tone="warning">{p.yearTag}</Badge></>}
                    {p.status === 'rejected' && p.verification_notes && <> · <span className="text-danger">{p.verification_notes}</span></>}
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <Badge tone={statusTone(p.status)} dot>{paymentStatusLabel(p)}</Badge>
                  {p.status === 'verified' && (
                    <>
                      <Link href={`/receipt/${p.id}`} className="hidden sm:flex items-center gap-1 text-[13px] text-brand hover:underline">
                        <Receipt className="w-4 h-4" aria-hidden="true" /> {p.receipt_number}
                      </Link>
                      <a
                        href={whatsappLink(receiptText({
                          societyName: societyName ?? 'Society',
                          ownerName: p.profiles?.full_name,
                          flat: unitNumber(p.unit_id),
                          receiptNumber: p.receipt_number ?? '',
                          amount: Number(p.amount),
                          utr: p.transaction_reference_utr,
                          receiptUrl: `${typeof window !== 'undefined' ? window.location.origin : ''}/receipt/${p.id}`,
                        }), p.profiles?.phone)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Send receipt ${p.receipt_number} on WhatsApp`}
                        title="Send receipt on WhatsApp"
                        className="w-9 h-9 rounded-lg flex items-center justify-center text-success hover:bg-success-soft"
                      >
                        <MessageCircle className="w-4 h-4" />
                      </a>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {waiver && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-fg/40 p-0 sm:p-4" onClick={() => setWaiver(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="waive-title" onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl bg-surface p-5 sm:p-6 shadow-pop space-y-4">
            <h3 id="waive-title" className="text-base font-semibold">
              {waiver.p.payment_method === 'cheque' ? 'Clear' : 'Verify'} {formatINR(waiver.p.amount)} from flat {unitNumber(waiver.p.unit_id)}?
            </h3>
            <label className="flex items-start gap-2.5 text-[13px] text-fg cursor-pointer">
              <input type="checkbox" className="mt-0.5 w-4 h-4 accent-brand" checked={waiver.waive} onChange={e => setWaiver({ ...waiver, waive: e.target.checked })} />
              <span>
                {waiver.bills.map(b => `Remove ${formatINR(b.amount)} of the late fee on bill ${b.bill_number}`).join('; ')}
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setWaiver(null)}>Cancel</Button>
              <Button onClick={() => { const w = waiver; setWaiver(null); void decide(w.p, true, '', w.waive); }}>
                {waiver.p.payment_method === 'cheque' ? 'Cleared' : 'Verify'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {recording && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-fg/40 p-0 sm:p-4" onClick={() => setRecording(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="rec-title" onClick={e => e.stopPropagation()}
            className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl bg-surface p-5 sm:p-6 shadow-pop space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3">
              <h3 id="rec-title" className="text-base font-semibold">Record payment</h3>
              <button type="button" aria-label="Close" onClick={() => setRecording(false)} className="-mr-2 -mt-1 w-9 h-9 rounded-lg flex items-center justify-center text-fg-muted hover:bg-surface-muted cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            {recDone ? (
              <div className="space-y-4">
                <p className="text-[13px] text-fg">Recorded and verified for flat {unitNumber(recUnit)}.</p>
                {lateFeeRemovedNote(recDone.lateFeeWaived) && (
                  <p className="text-[13px] text-success">{lateFeeRemovedNote(recDone.lateFeeWaived)}</p>
                )}
                <Link href={`/receipt/${recDone.paymentId}`} className="inline-flex items-center gap-1 text-[13px] text-brand hover:underline">
                  <Receipt className="w-4 h-4" aria-hidden="true" /> Receipt {recDone.receipt}
                </Link>
                <div className="flex justify-end"><Button onClick={() => setRecording(false)}>Done</Button></div>
              </div>
            ) : (
              <>
                <Field label="Flat">
                  <select value={recUnit} onChange={e => setRecUnit(e.target.value)} className={fieldClass}>
                    <option value="">Choose…</option>
                    {units.map(u => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
                  </select>
                </Field>
                {recPending.length > 0 && (
                  <div className="rounded-lg border border-warning/30 bg-warning-soft p-3 space-y-2">
                    <div className="text-[13px] font-medium text-warning">This flat already has a payment waiting</div>
                    <ul className="space-y-2">
                      {recPending.map(p => (
                        <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                          <span className="min-w-0 text-fg"><span className="tabular-nums font-semibold">{formatINR(p.amount)}</span> · {fmtDate(p.payment_date)} · {methodLine(p)}</span>
                          {verifiableFromRecord(p.payment_method) ? (
                            <>
                              {asksBank(p) && bankSelect(p)}
                              <Button size="sm" variant="secondary" disabled={busyId !== null} onClick={() => { setRecording(false); void approve(p); }}>Verify this one</Button>
                            </>
                          ) : (
                            // a cheque is verified only when it clears (Cleared in To verify, or the bank statement)
                            <span className="text-fg-muted">Already entered — waits to clear</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <PaymentDetailsForm value={recForm} onChange={setRecForm} methods={[...methodOptions]} committee={[]} today={today} hideHandedTo />
                <Banner tone="error">{recError}</Banner>
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" onClick={() => setRecording(false)}>Cancel</Button>
                  <Button onClick={saveRecord} loading={recSaving}>Save payment</Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const fmtDate = (iso: string) => (iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');

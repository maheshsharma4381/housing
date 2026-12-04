'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../../../lib/supabase/client';
import { formatINR } from '../../../lib/inr';
import { deleteSocietyFile, openSocietyFile, uploadSocietyFile } from '../../../lib/storage';
import { assetTypeLabel } from '../../../lib/tds';
import { type BankLedger, defaultBankId, fetchBankLedgers } from '../../../lib/banks';
import { currentSuggestion, rejectedBillPatch, taxBasisChanged, type KeyedSuggestion } from '../../../lib/rejected-bill';
import { Banner } from '../../../components/Banner';
import { EmptyState } from '../../../components/EmptyState';
import { ExpenseBillForm } from './ExpenseBillForm';
import { VendorList } from '../../../components/VendorList';
import { BillType, Expense, TdsSuggestion, ExpenseStatus, Vendor, VendorPayment } from '../../../types/database';
import { ReceiptIndianRupee as Receipt, Loader2, CheckCircle2, XCircle, Banknote, Paperclip, ChevronDown, ChevronUp, Landmark, FileWarning, Store, X, Pencil, Send } from 'lucide-react';
import { promptDialog } from '../../../components/ui/feedback';
import { todayIST } from '../../../lib/payment-details';
import { useEntryGuard } from '../../../context/useEntryGuard';
import { usePeriodOptional } from '../../../context/PeriodContext';
import { loadPeriodExpenses } from '../../../lib/period-expenses';
import { expenseDate } from '../../../lib/pending';
import { fyFor, fyLabel } from '../../../lib/period';

const STATUS_STYLES: Record<ExpenseStatus, string> = {
  draft: 'bg-surface-muted text-fg',
  pending_approval: 'bg-warning-soft text-warning',
  approved: 'bg-brand-soft text-brand',
  rejected: 'bg-danger-soft text-danger',
  paid: 'bg-success-soft text-success',
  voided: 'bg-surface-muted text-fg-subtle',
};

type Filter = 'all' | 'approval' | 'to_pay' | 'invoice_pending' | 'paid';

interface ApprovalRow {
  expense_id: string;
  approver_id: string;
  decision: 'approved' | 'rejected';
  notes: string | null;
  superseded_at: string | null;
  profiles: { full_name: string } | null;
}

interface PaymentDraft { id: string; amount: number; tds: number; mode: VendorPayment['mode']; reference: string; date: string; proof: File | null; bank: string }

interface ExpensesTabProps {
  societyId: string;
  currentUserId?: string;
  expenses: Expense[];
  onChanged: () => void;
  /** the committee (not a read-only viewer) may add and edit vendors */
  canManage?: boolean;
  /** approve, reject, pay, void and record TDS challans: the Secretary, Chairman, Treasurer or Society Admin only */
  canGovern?: boolean;
  /** a notification points at this bill: show it, scroll to it and highlight it */
  focusId?: string | null;
  /** The society's plan has ended (054): bills can be read and opened, nothing added, attached or paid */
  viewOnly?: boolean;
}

const gross = (e: Expense) => Number(e.subtotal) + Number(e.gst_amount);
const outstanding = (e: Expense) => Math.max(gross(e) - Number(e.amount_settled ?? 0), 0);
const tdsLeft = (e: Expense) => Math.max(Number(e.tds_amount) - Number(e.tds_deducted ?? 0), 0);

export const ExpensesTab: React.FC<ExpensesTabProps> = ({ societyId, currentUserId, expenses: allExpenses, onChanged, canManage = false, canGovern = false, focusId, viewOnly = false }) => {
  const guard = useEntryGuard(societyId);
  // Inside a period the list is the period's vendor bills plus waiting ones of other years; without one, the dashboard's list
  const periodState = usePeriodOptional();
  const from = periodState?.period.from ?? null;
  const to = periodState?.period.to ?? null;
  // read-only period, or a society whose plan has ended: no new bills, challans or invoices
  const readOnly = !!periodState?.readOnly || viewOnly;
  const [periodExpenses, setPeriodExpenses] = useState<(Expense & { yearTag?: string })[] | null>(null);
  const [periodLoading, setPeriodLoading] = useState(false);
  // a new period starts empty (spinner), so the previous period's rows never show under the new one
  const periodKey = from && to ? `${from}|${to}` : null;
  const [listKey, setListKey] = useState(periodKey);
  if (periodKey !== listKey) {
    setListKey(periodKey);
    setPeriodExpenses(null);
  }
  useEffect(() => {
    if (!supabase || !from || !to) return;
    const db = supabase;
    let cancelled = false;
    setPeriodLoading(true);
    (async () => {
      try {
        const res = await loadPeriodExpenses<Expense>(db, societyId, '*', { from, to });
        if (cancelled) return;
        if (res.error) setError(res.error.message);
        setPeriodExpenses(res.data);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Could not load vendor bills');
        // a failed load shows an empty list with the error, never the all-time list
        setPeriodExpenses(prev => prev ?? []);
      } finally {
        if (!cancelled) setPeriodLoading(false);
      }
    })();
    return () => { cancelled = true; };
  // allExpenses changes whenever the dashboard reloads after a change, which reloads this list too
  }, [societyId, from, to, allExpenses]);
  // inside a period only the period's list is shown (empty with a spinner while it loads); the all-time list only without one
  const baseExpenses: (Expense & { yearTag?: string })[] = useMemo(() => (from ? (periodExpenses ?? []) : allExpenses), [from, periodExpenses, allExpenses]);
  // a notification's bill that is not in the list (paid or voided, another year, past the 500 cap): fetched alone, shown first with its year
  const [focusedBill, setFocusedBill] = useState<(Expense & { yearTag?: string }) | null>(null);
  const focusListed = !!focusId && baseExpenses.some(e => e.id === focusId);
  const listReady = !from || periodExpenses !== null;
  useEffect(() => {
    if (!focusId || focusListed || !listReady || !supabase) { setFocusedBill(null); return; }
    let cancelled = false;
    supabase.from('expenses').select('*').eq('society_id', societyId).eq('id', focusId).maybeSingle().then(({ data }) => {
      if (cancelled || !data) return;
      const row = data as Expense;
      setFocusedBill({ ...row, yearTag: fyLabel(fyFor(expenseDate(row))) });
    });
    return () => { cancelled = true; };
  }, [focusId, focusListed, listReady, societyId]);
  const expenses = useMemo(() => (focusedBill && !focusListed && focusedBill.id === focusId ? [focusedBill, ...baseExpenses] : baseExpenses), [focusedBill, focusListed, focusId, baseExpenses]);
  const listLoading = !!from && (periodLoading || periodExpenses === null);
  const [showVendors, setShowVendors] = useState(false);
  const [lit, setLit] = useState<string | null>(null);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [categories, setCategories] = useState<BillType[]>([]); // bill types: the society's own row for a key, else the default
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [payments, setPayments] = useState<VendorPayment[]>([]);
  const [challansTotal, setChallansTotal] = useState(0);
  const [requiredApprovals, setRequiredApprovals] = useState(1);
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<{ id: string; reason: string } | null>(null);
  const [paying, setPaying] = useState<PaymentDraft | null>(null);
  const [challan, setChallan] = useState<{ number: string; amount: number; date: string; month: string; section: string; bank: string } | null>(null);
  const [banks, setBanks] = useState<BankLedger[]>([]);
  const [attaching, setAttaching] = useState<{ id: string; file: File | null; invoiceNumber: string; date: string } | null>(null);
  const [fixing, setFixing] = useState<{ id: string; title: string; invoiceNumber: string; invoiceDate: string; subtotal: number; gst: number; tds: number; tdsReason: string; tdsTouched: boolean; bill: Expense } | null>(null);
  const [fixSuggestion, setFixSuggestion] = useState<KeyedSuggestion | null>(null);
  const [fixTdsFailed, setFixTdsFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // A society with one committee member approves its own vendor bills (033, spec 9.3)
  const [soleAdmin, setSoleAdmin] = useState(false);
  useEffect(() => {
    if (!supabase) return;
    supabase.rpc('sole_committee_admin', { p_society_id: societyId }).then(({ data }) => setSoleAdmin(data === true));
  }, [societyId]);

  // only the latest load may write state
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!supabase) return;
    const seq = ++loadSeq.current;
    const [vRes, cRes, aRes, pRes, tRes, sRes] = await Promise.all([
      supabase.from('vendors').select('*').eq('society_id', societyId).order('name'),
      supabase.rpc('bill_types', { p_society_id: societyId }),
      supabase.from('expense_approvals').select('expense_id, approver_id, decision, notes, superseded_at, profiles:approver_id (full_name)').eq('society_id', societyId),
      supabase.from('vendor_payments').select('*').eq('society_id', societyId).order('paid_on', { ascending: false }),
      supabase.from('tds_challans').select('amount').eq('society_id', societyId),
      supabase.from('society_settings').select('require_two_step_expense_approval').eq('society_id', societyId).maybeSingle(),
    ]);
    if (seq !== loadSeq.current) return;
    setVendors((vRes.data ?? []) as Vendor[]);
    setCategories((cRes.data ?? []) as BillType[]);
    setApprovals(((aRes.data ?? []) as unknown) as ApprovalRow[]);
    setPayments((pRes.data ?? []) as VendorPayment[]);
    setChallansTotal((tRes.data ?? []).reduce((s, r) => s + Number(r.amount), 0));
    setRequiredApprovals(sRes.data?.require_two_step_expense_approval ? 2 : 1);
    const bk = await fetchBankLedgers(supabase, societyId).catch(() => []);
    if (seq === loadSeq.current) setBanks(bk);
  }, [societyId]);

  useEffect(() => {
    load();
  }, [load, allExpenses]);

  const done = (msg: string) => {
    setError(null);
    setNotice(msg);
    load();
    onChanged();
  };

  const live = expenses.filter(e => e.status !== 'voided' && e.status !== 'rejected');
  // what the society owes: inside a period the period list's approved rows (complete, unlike the capped dashboard list)
  const payables = (from ? (periodExpenses ?? []) : allExpenses).filter(e => e.status === 'approved');
  const payableTotal = payables.reduce((s, e) => s + outstanding(e), 0);
  // TDS to deposit is a running balance (deducted so far less deposited so far), so it uses every bill, not the period
  const tdsPayable = Math.max(allExpenses.filter(e => e.status !== 'voided' && e.status !== 'rejected').reduce((s, e) => s + Number(e.tds_deducted ?? 0), 0) - challansTotal, 0);
  const invoicePending = live.filter(e => e.invoice_status === 'pending');

  // A notification about one bill: clear the filter, scroll to the bill and mark it for a few seconds
  useEffect(() => {
    if (!focusId) return;
    setFilter('all');
    setLit(focusId);
    const scroll = setTimeout(() => document.getElementById(`bill-${focusId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
    const off = setTimeout(() => setLit(null), 4000);
    return () => { clearTimeout(scroll); clearTimeout(off); };
  }, [focusId, expenses.length]);

  const shown = useMemo(() => expenses.filter(e => {
    if (filter === 'approval') return e.status === 'pending_approval';
    if (filter === 'to_pay') return e.status === 'approved';
    if (filter === 'invoice_pending') return e.invoice_status === 'pending' && e.status !== 'voided';
    if (filter === 'paid') return e.status === 'paid';
    return true;
  }), [expenses, filter]);

  const decide = async (exp: Expense, approve: boolean, reason?: string) => {
    if (!supabase) return;
    setBusy(exp.id);
    const { data, error: rpcErr } = await supabase.rpc('decide_expense', { p_expense_id: exp.id, p_approve: approve, p_notes: reason ?? null });
    setBusy(null);
    if (rpcErr) return setError(rpcErr.message);
    const r = data as { status: string; approvals: number; required: number };
    setRejecting(null);
    done(
      r.status === 'approved'
        ? `${exp.expense_number} approved — ${exp.expense_type === 'capital' ? 'added to the asset register and ' : ''}now payable.`
        : r.status === 'rejected' ? `${exp.expense_number} rejected.`
        : `Approval recorded (${r.approvals}/${r.required}).`
    );
  };

  // A rejected bill is corrected here (Edit) and put back for approval (Send again); it is not entered twice
  const startFix = (exp: Expense) => setFixing(fixing?.id === exp.id ? null : {
    id: exp.id, title: exp.title, invoiceNumber: exp.invoice_number ?? '', invoiceDate: exp.invoice_date ?? '',
    subtotal: Number(exp.subtotal), gst: Number(exp.gst_amount), tds: Number(exp.tds_amount),
    tdsReason: exp.tds_override_reason ?? '', tdsTouched: false, bill: exp,
  });

  // TDS is worked out again for the corrected amount, like when the bill was first made
  const fixId = fixing?.id; const fixSubtotal = fixing?.subtotal; const fixDate = fixing?.invoiceDate; const fixBill = fixing?.bill;
  useEffect(() => {
    setFixSuggestion(null);
    setFixTdsFailed(false);
    if (!supabase || !fixId || !fixBill || !fixSubtotal || fixSubtotal <= 0) return;
    const client = supabase;
    let cancelled = false; // a late answer for an older amount is dropped
    const timer = setTimeout(async () => {
      const { data, error: rpcErr } = await client.rpc('suggest_tds', {
        p_society_id: societyId, p_vendor_id: fixBill.vendor_id || null, p_category: fixBill.category, p_taxable: fixSubtotal,
        p_invoice_date: fixDate || null, p_tds_nature: fixBill.category === 'other' ? fixBill.tds_nature || null : null,
      });
      if (cancelled) return;
      if (rpcErr) return setFixTdsFailed(true);
      const sug = data as TdsSuggestion;
      setFixSuggestion({ subtotal: fixSubtotal, invoiceDate: fixDate ?? '', suggestion: sug });
      setFixing(f => (f && f.id === fixId && !f.tdsTouched ? { ...f, tds: Number(sug.amount) || 0 } : f));
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [societyId, fixId, fixSubtotal, fixDate, fixBill]);

  const saveFix = async (exp: Expense) => {
    if (!supabase || !fixing) return;
    const r = rejectedBillPatch(exp, fixing, fixSuggestion);
    if ('error' in r) return setError(r.error);
    // an invoice date is the supplier's real date: a locked or imported year is not refused, the field shows a note instead;
    // a voucher's date is the society's own date, so it is refused like any other entry date
    if (exp.invoice_status === 'none') {
      const blocked = guard.check(fixing.invoiceDate);
      if (blocked) return setError(blocked);
    }
    setError(null);
    setBusy(exp.id);
    const { data, error: updErr } = await supabase.from('expenses').update(r.patch).eq('id', exp.id).select('id');
    setBusy(null);
    if (updErr) return setError(updErr.message);
    if (!data?.length) return setError('You cannot change this bill.');
    setFixing(null);
    done(`${exp.expense_number} saved. Tap Send again to put it back for approval.`);
  };

  const sendAgain = async (exp: Expense) => {
    if (!supabase) return;
    setBusy(exp.id);
    const { error: rpcErr } = await supabase.rpc('resubmit_expense', { p_expense_id: exp.id });
    setBusy(null);
    if (rpcErr) return setError(rpcErr.message);
    setFixing(null);
    done(`${exp.expense_number} sent again for approval.`);
  };

  const startPayment = (exp: Expense) => {
    if (paying?.id === exp.id) return setPaying(null);
    const tds = tdsLeft(exp);
    setPaying({ id: exp.id, amount: outstanding(exp) - tds, tds, mode: 'neft', reference: '', date: todayIST(), proof: null, bank: defaultBankId(banks, 'payment') ?? '' });
  };

  const recordPayment = async (exp: Expense) => {
    if (!supabase || !paying) return;
    const blocked = guard.check(paying.date);
    if (blocked) return setError(blocked);
    setBusy(exp.id);
    let proofPath: string | null = null;
    try {
      if (paying.proof) proofPath = await uploadSocietyFile(societyId, 'expenses', paying.proof);
      const { data, error: rpcErr } = await supabase.rpc('record_vendor_payment', {
        p_expense_id: exp.id, p_amount: paying.amount, p_tds: paying.tds, p_mode: paying.mode,
        p_reference: paying.reference || null, p_paid_on: paying.date, p_proof_url: proofPath,
        p_bank_ledger_id: paying.mode !== 'cash' && paying.bank ? paying.bank : null,
      });
      if (rpcErr) throw new Error(rpcErr.message);
      const r = data as { payment_number: string; outstanding: number; status: string };
      setPaying(null);
      done(r.status === 'paid'
        ? `${r.payment_number} recorded — ${exp.expense_number} fully paid.`
        : `${r.payment_number} recorded — ${formatINR(r.outstanding)} still payable.`);
    } catch (err) {
      if (proofPath) await deleteSocietyFile(proofPath);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const recordChallan = async () => {
    if (!supabase || !challan) return;
    const blocked = guard.check(challan.date);
    if (blocked) return setError(blocked);
    setBusy('challan');
    const { error: rpcErr } = await supabase.rpc('record_tds_challan', {
      p_society_id: societyId, p_challan_number: challan.number, p_amount: challan.amount, p_paid_on: challan.date,
      p_period_month: `${challan.month}-01`, p_section: challan.section || null, p_bank_ledger_id: challan.bank || null,
    });
    setBusy(null);
    if (rpcErr) return setError(rpcErr.message);
    setChallan(null);
    done('TDS deposit recorded.');
  };

  const attachInvoice = async (exp: Expense) => {
    // attaching an invoice posts no journal entry, so its date is never refused
    if (!supabase || !attaching?.file) return;
    setBusy(exp.id);
    let path: string | null = null;
    try {
      path = await uploadSocietyFile(societyId, 'expenses', attaching.file);
      const { error: rpcErr } = await supabase.rpc('attach_expense_invoice', {
        p_expense_id: exp.id, p_document_url: path, p_invoice_number: attaching.invoiceNumber || null, p_invoice_date: attaching.date || null,
      });
      if (rpcErr) throw new Error(rpcErr.message);
      setAttaching(null);
      done(`Invoice attached to ${exp.expense_number}.`);
    } catch (err) {
      if (path) await deleteSocietyFile(path);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  // Records are never deleted once approved/paid; voiding keeps the audit trail and reverses the books
  const voidExpense = async (exp: Expense) => {
    if (!supabase) return;
    const paidSomething = Number(exp.amount_settled) > 0;
    const reason = await promptDialog({
      title: `Void ${exp.expense_number}?`,
      body: paidSomething ? 'Recorded payments and the ledger entries will be reversed.' : 'Its ledger entries will be reversed.',
      label: 'Reason', defaultValue: 'Duplicate entry', minLength: 3, confirmText: 'Void bill', cancelText: 'Keep bill', tone: 'danger',
    });
    if (!reason?.trim()) return;
    setBusy(exp.id);
    const { error: rpcErr } = await supabase.rpc('void_expense', { p_expense_id: exp.id, p_reason: reason.trim() });
    setBusy(null);
    if (rpcErr) return setError(rpcErr.message);
    done(`${exp.expense_number} voided and reversed in the ledger.`);
  };

  const openFile = async (path: string) => {
    try {
      await openSocietyFile(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const vendorName = (id?: string) => vendors.find(v => v.id === id)?.name;
  const approvalsFor = (id: string) => approvals.filter(a => a.expense_id === id);
  const paymentsFor = (id: string) => payments.filter(p => p.expense_id === id);
  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  return (
    <div className="space-y-6 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Vendor bills</h2>
        <p className="text-fg-muted">
          Upload the vendor&apos;s invoice and we fill the bill.{' '}
          {soleAdmin
            ? 'You are the only committee member, so you approve your own bills (marked self-approved). Once a second member joins, another member approves.'
            : `Whoever records a bill cannot approve it (${requiredApprovals === 2 ? 'two approvals' : 'one approval'} needed).`}
          Approval books it as payable (or as an asset); payments are recorded as you pay from the society&apos;s bank.
        </p>
      </div>
        <button onClick={() => setShowVendors(v => !v)}
          className="shrink-0 flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-muted hover:bg-border text-fg text-xs font-semibold cursor-pointer">
          {showVendors ? <X className="w-3.5 h-3.5" /> : <Store className="w-3.5 h-3.5" />} {showVendors ? 'Close vendors' : `Vendors (${vendors.length})`}
        </button>
      </div>
      <Banner tone="error">{error}</Banner>
      <Banner tone="success">{notice}</Banner>
      {showVendors && <VendorList societyId={societyId} vendors={vendors} expenses={allExpenses} canEdit={canManage} onChanged={done} />}

      <div className={`grid grid-cols-1 gap-3 ${invoicePending.length ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
        <button onClick={() => setFilter('to_pay')} className="p-4 rounded-xl bg-surface border border-border text-left cursor-pointer hover:border-brand">
          <div className="text-fg-muted">Society owes vendors</div>
          <div className="text-xl font-semibold text-fg">{from && periodExpenses === null ? '—' : formatINR(payableTotal)}</div>
          <div className="text-fg-subtle">{payables.length} approved bill{payables.length === 1 ? '' : 's'}</div>
        </button>
        <div className="p-4 rounded-xl bg-surface border border-border">
          <div className="text-fg-muted">TDS to deposit</div>
          <div className="text-xl font-semibold text-fg">{formatINR(tdsPayable)}</div>
          {canGovern && !readOnly && <button onClick={() => setChallan(challan ? null : { number: '', amount: tdsPayable, date: guard.defaultDate, month: guard.defaultDate.slice(0, 7), section: '', bank: defaultBankId(banks, 'payment') ?? '' })}
            className="mt-1 text-brand hover:underline cursor-pointer">Record challan (due by the 7th of next month)</button>}
        </div>
        {invoicePending.length > 0 && (
          // Only older bills saved with "invoice comes later"; new bills no longer use it (the invoice file is optional)
          <button onClick={() => setFilter('invoice_pending')} className="p-4 rounded-xl bg-surface border border-border text-left cursor-pointer hover:border-warning">
            <div className="text-fg-muted">Invoices still to collect</div>
            <div className="text-xl font-semibold text-warning">{invoicePending.length}</div>
            <div className="text-fg-subtle">Bills recorded with “invoice comes later”</div>
          </button>
        )}
      </div>

      {challan && !readOnly && (
        <div className="p-3 rounded-xl bg-surface border border-border grid grid-cols-2 sm:grid-cols-6 gap-2 items-end">
          <label className="col-span-2 space-y-1"><span className="text-fg-muted">Challan no. (CIN)</span>
            <input value={challan.number} onChange={e => setChallan({ ...challan, number: e.target.value })} className={inputClass} /></label>
          <label className="space-y-1"><span className="text-fg-muted">Amount</span>
            <input type="number" min={0} value={challan.amount || ''} onChange={e => setChallan({ ...challan, amount: Number(e.target.value) })} className={inputClass} /></label>
          <label className="space-y-1"><span className="text-fg-muted">Paid on</span>
            <input type="date" value={challan.date} onChange={e => setChallan({ ...challan, date: e.target.value })} className={inputClass} /></label>
          <label className="space-y-1"><span className="text-fg-muted">For month</span>
            <input type="month" value={challan.month} onChange={e => setChallan({ ...challan, month: e.target.value })} className={inputClass} /></label>
          {banks.length > 1 && (
            <label className="space-y-1"><span className="text-fg-muted">Paid from</span>
              <select value={challan.bank} onChange={e => setChallan({ ...challan, bank: e.target.value })} className={inputClass}>
                {banks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select></label>
          )}
          <button onClick={recordChallan} disabled={!challan.number.trim() || challan.amount <= 0 || busy !== null}
            className="py-2 rounded-lg bg-success hover:bg-success/90 text-on-brand font-semibold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1">
            <Landmark className="w-3.5 h-3.5" /> Save
          </button>
        </div>
      )}

      {!readOnly && <ExpenseBillForm
        societyId={societyId}
        vendors={vendors}
        categories={categories.filter(c => c.is_active)}
        requiredApprovals={requiredApprovals}
        onVendorsChanged={load}
        onCreated={done}
      />}

      <div className="flex flex-wrap gap-1.5">
        {([['all', 'All'], ['approval', 'Needs approval'], ['to_pay', 'To pay'], ['invoice_pending', 'Invoice pending'], ['paid', 'Paid']] as [Filter, string][])
          .filter(([f]) => f !== 'invoice_pending' || invoicePending.length > 0).map(([f, label]) => (
          <button key={f} onClick={() => setFilter(f)}
            className={`px-3 py-1.5 rounded-full font-semibold cursor-pointer ${filter === f ? 'bg-brand-strong text-on-brand' : 'bg-surface border border-border text-fg'}`}>{label}</button>
        ))}
      </div>

      {shown.length === 0 && listLoading ? (
        <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-fg-subtle" /></div>
      ) : shown.length === 0 ? (
        <EmptyState icon={Receipt} title={expenses.length ? 'Nothing here' : 'No Expenses Logged'} description="Add a bill above: type the details, or upload the invoice to fill them in." />
      ) : (
        <div className="space-y-2">
          {shown.map(exp => {
            const all = approvalsFor(exp.id);
            // only the current round counts; the rounds before a re-send are history
            const list = all.filter(a => !a.superseded_at);
            const earlier = all.filter(a => a.superseded_at);
            const approvedCount = list.filter(a => a.decision === 'approved').length;
            const iDecided = list.some(a => a.approver_id === currentUserId);
            // the maker, or whoever changed the bill since (052), waits for another committee member
            const iCreated = exp.created_by === currentUserId || exp.last_edited_by === currentUserId;
            const canDecide = exp.status === 'pending_approval' && (!iCreated || soleAdmin) && !iDecided && canGovern;
            const due = outstanding(exp);
            const vps = paymentsFor(exp.id);
            const settledPct = gross(exp) > 0 ? Math.min(100, (Number(exp.amount_settled) / gross(exp)) * 100) : 0;
            return (
              <div key={exp.id} id={`bill-${exp.id}`} className={`p-4 rounded-xl bg-surface border space-y-2 ${lit === exp.id ? 'border-brand ring-2 ring-brand/40' : 'border-border'}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs text-fg-muted font-mono">
                      {exp.voucher_number ? `${exp.voucher_number} · ` : ''}{exp.expense_number} • {categories.find(c => c.key === exp.category)?.label ?? exp.category}
                      {vendorName(exp.vendor_id) && ` • ${vendorName(exp.vendor_id)}`}{exp.payee_name && ` • paid to ${exp.payee_name}`}
                    </div>
                    <div className="font-semibold text-fg text-sm truncate flex items-center gap-2">
                      {exp.title}
                      {exp.yearTag && <span className="px-1.5 py-px rounded-full text-xs font-semibold bg-warning-soft text-warning">{exp.yearTag}</span>}
                      {exp.expense_type === 'capital' && <span className="px-1.5 py-px rounded-full text-xs font-semibold uppercase bg-brand-soft text-brand" title={assetTypeLabel(exp.asset_account_code)}>Asset</span>}
                      {exp.invoice_status === 'pending' && <span className="px-1.5 py-px rounded-full text-xs font-semibold uppercase bg-warning-soft text-warning">Invoice pending</span>}
                      {exp.invoice_status === 'none' && <span className="px-1.5 py-px rounded-full text-xs font-semibold uppercase bg-surface-muted text-fg">No invoice</span>}
                    </div>
                    <div className="text-fg-muted">
                      {formatINR(exp.subtotal)} + GST {formatINR(exp.gst_amount)} − TDS {formatINR(exp.tds_amount)}{exp.tds_section && ` (${exp.tds_section} ${exp.tds_rate}%)`}
                      {exp.invoice_number && ` • Inv ${exp.invoice_number}`}
                      {exp.tds_override_reason && <span className="text-warning"> • TDS changed: {exp.tds_override_reason}</span>}
                    </div>
                  </div>
                  <div className="text-right shrink-0 space-y-1">
                    <div className="font-semibold text-fg">{formatINR(exp.net_payable)}</div>
                    <span className={`px-2 py-0.5 rounded-full text-xs uppercase font-semibold ${STATUS_STYLES[exp.status]}`}>
                      {exp.payment_status === 'partial' && exp.status === 'approved' ? 'part paid' : exp.status.replace('_', ' ')}
                    </span>
                  </div>
                </div>

                {(exp.status === 'approved' || exp.status === 'paid') && Number(exp.amount_settled) > 0 && (
                  <div className="space-y-1">
                    <div className="h-1.5 rounded-full bg-surface-muted"><div className="h-1.5 rounded-full bg-success" style={{ width: `${settledPct}%` }} /></div>
                    <div className="text-fg-subtle">
                      {vps.filter(p => p.status === 'recorded').map(p => `${p.payment_number} ${formatINR(p.amount)}${Number(p.tds_amount) ? ` + TDS ${formatINR(p.tds_amount)}` : ''} (${p.mode.toUpperCase()} ${p.paid_on})`).join(' · ')}
                      {due > 0 && <span className="text-warning"> · {formatINR(due)} still payable</span>}
                    </div>
                  </div>
                )}

                {list.length > 0 && (
                  <div className="text-fg-muted">
                    {list.map(a => (
                      <span key={a.approver_id} className={`mr-3 ${a.decision === 'approved' ? 'text-success' : 'text-danger'}`}>
                        {a.decision === 'approved' ? '✓' : '✗'} {a.profiles?.full_name ?? 'Committee'}{a.notes ? `: ${a.notes}` : ''}
                      </span>
                    ))}
                    {exp.status === 'pending_approval' && <span>({approvedCount}/{requiredApprovals})</span>}
                  </div>
                )}
                {earlier.length > 0 && (
                  <div className="text-xs text-fg-subtle">
                    Earlier round: {earlier.map(a => `${a.decision === 'approved' ? 'approved' : 'rejected'} by ${a.profiles?.full_name ?? 'Committee'}${a.notes ? ` (${a.notes})` : ''}`).join('; ')}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {exp.document_url && (
                    <button onClick={() => openFile(exp.document_url!)} className="flex items-center gap-1 text-brand hover:underline cursor-pointer">
                      <Paperclip className="w-3.5 h-3.5" /> {exp.invoice_status === 'none' ? 'Proof' : 'Invoice'}
                    </button>
                  )}
                  {exp.status === 'pending_approval' && iCreated && !soleAdmin && <span className="text-fg-subtle">Waiting for another committee member</span>}
                  {canDecide && (
                    <>
                      <button onClick={() => decide(exp, true)} disabled={busy !== null} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-success hover:bg-success/90 text-on-brand font-semibold cursor-pointer disabled:opacity-50">
                        {busy === exp.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />} Approve
                      </button>
                      <button onClick={() => setRejecting(rejecting?.id === exp.id ? null : { id: exp.id, reason: '' })} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-surface-muted text-danger font-semibold cursor-pointer">
                        <XCircle className="w-3.5 h-3.5" /> Reject {rejecting?.id === exp.id ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      </button>
                    </>
                  )}
                  {exp.status === 'rejected' && canManage && (
                    <>
                      <button onClick={() => startFix(exp)} disabled={busy !== null} className="min-h-11 flex items-center gap-1 px-3 py-1.5 rounded-lg bg-surface-muted text-fg font-semibold cursor-pointer disabled:opacity-50">
                        <Pencil className="w-3.5 h-3.5" /> Edit
                      </button>
                      <button onClick={() => sendAgain(exp)} disabled={busy !== null} className="min-h-11 flex items-center gap-1 px-3 py-1.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50">
                        {busy === exp.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />} Send again
                      </button>
                    </>
                  )}
                  {exp.status === 'approved' && canGovern && (
                    <button onClick={() => startPayment(exp)} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer">
                      <Banknote className="w-3.5 h-3.5" /> Record payment
                    </button>
                  )}
                  {exp.invoice_status === 'pending' && exp.status !== 'voided' && !viewOnly && (
                    <button onClick={() => setAttaching(attaching?.id === exp.id ? null : { id: exp.id, file: null, invoiceNumber: '', date: '' })}
                      className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-surface-muted text-warning font-semibold cursor-pointer">
                      <FileWarning className="w-3.5 h-3.5" /> Attach invoice{exp.invoice_due_by ? ` (due ${exp.invoice_due_by})` : ''}
                    </button>
                  )}
                  {(exp.status === 'approved' || exp.status === 'paid') && canGovern && (
                    <button onClick={() => voidExpense(exp)} disabled={busy !== null} className="text-fg-subtle hover:text-danger cursor-pointer disabled:opacity-50" title="Void and reverse the ledger entries">
                      Void
                    </button>
                  )}
                </div>

                {exp.status === 'rejected' && (
                  <div className="text-danger font-medium">
                    Rejected{list.find(a => a.decision === 'rejected')?.notes ? `: ${list.find(a => a.decision === 'rejected')!.notes}` : '.'}
                  </div>
                )}

                {fixing?.id === exp.id && (
                  <div className="p-3 rounded-xl bg-canvas border border-border space-y-2">
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      <label className="col-span-2 sm:col-span-3 space-y-1"><span className="text-fg-muted">What the bill is for</span>
                        <input value={fixing.title} onChange={e => setFixing({ ...fixing, title: e.target.value })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">Invoice no.</span>
                        <input value={fixing.invoiceNumber} onChange={e => setFixing({ ...fixing, invoiceNumber: e.target.value })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">{exp.invoice_status === 'none' ? 'Voucher date' : 'Invoice date'}</span>
                        <input type="date" value={fixing.invoiceDate} onChange={e => setFixing({ ...fixing, invoiceDate: e.target.value })} className={inputClass} />
                        {exp.invoice_status !== 'none' && guard.invoiceNote(fixing.invoiceDate) && <span className="block text-xs text-warning">{guard.invoiceNote(fixing.invoiceDate)}</span>}</label>
                      <label className="space-y-1"><span className="text-fg-muted">Amount before GST (₹)</span>
                        <input type="number" min={0} step="0.01" value={fixing.subtotal || ''} onChange={e => setFixing({ ...fixing, subtotal: Number(e.target.value) })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">GST (₹)</span>
                        <input type="number" min={0} step="0.01" value={fixing.gst || ''} onChange={e => setFixing({ ...fixing, gst: Number(e.target.value) })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">TDS (₹)</span>
                        <input type="number" min={0} step="1" value={fixing.tds || ''} onChange={e => setFixing({ ...fixing, tds: Number(e.target.value), tdsTouched: true })} className={inputClass} /></label>
                      {currentSuggestion(fixing, fixSuggestion) && fixing.tds !== Number(currentSuggestion(fixing, fixSuggestion)!.amount) && (
                        <label className="col-span-2 sm:col-span-3 space-y-1"><span className="text-fg-muted">Why is TDS different? (worked out: {formatINR(Number(currentSuggestion(fixing, fixSuggestion)!.amount))})</span>
                          <input value={fixing.tdsReason} onChange={e => setFixing({ ...fixing, tdsReason: e.target.value })} className={inputClass} /></label>
                      )}
                    </div>
                    {taxBasisChanged(exp, fixing) && !currentSuggestion(fixing, fixSuggestion) && (
                      fixTdsFailed
                        ? <div className="text-danger">Could not work out TDS — try again.</div>
                        : <div className="text-fg-muted">Working out TDS…</div>
                    )}
                    <div className="flex gap-2">
                      <button onClick={() => saveFix(exp)} disabled={busy !== null || (taxBasisChanged(exp, fixing) && !currentSuggestion(fixing, fixSuggestion))} className="px-4 py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50">Save changes</button>
                      <button onClick={() => setFixing(null)} className="px-3 py-2 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
                    </div>
                  </div>
                )}

                {rejecting?.id === exp.id && (
                  <div className="flex gap-2">
                    <input autoFocus value={rejecting.reason} onChange={e => setRejecting({ id: exp.id, reason: e.target.value })} placeholder="Reason, e.g. quotation too high" className={`flex-1 ${inputClass}`} />
                    <button onClick={() => decide(exp, false, rejecting.reason)} disabled={!rejecting.reason.trim() || busy !== null} className="px-3 rounded-xl bg-danger-solid hover:bg-danger text-on-brand font-semibold cursor-pointer disabled:opacity-50">Confirm</button>
                  </div>
                )}

                {paying?.id === exp.id && (
                  <div className="p-3 rounded-xl bg-canvas border border-border space-y-2">
                    <div className="text-fg-muted">Pay from the society&apos;s bank first, then record it here. Partial payments are fine.</div>
                    <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                      <label className="space-y-1"><span className="text-fg-muted">Paid now (₹)</span>
                        <input type="number" min={0} step="0.01" value={paying.amount || ''} onChange={e => setPaying({ ...paying, amount: Number(e.target.value) })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">TDS deducted (₹)</span>
                        <input type="number" min={0} step="1" max={tdsLeft(exp)} value={paying.tds || ''} onChange={e => setPaying({ ...paying, tds: Number(e.target.value) })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">Mode</span>
                        <select value={paying.mode} onChange={e => setPaying({ ...paying, mode: e.target.value as PaymentDraft['mode'] })} className={inputClass}>
                          <option value="neft">NEFT / RTGS</option><option value="upi">UPI</option><option value="cheque">Cheque</option><option value="cash">Cash</option>
                        </select></label>
                      {banks.length > 1 && paying.mode !== 'cash' && (
                        <label className="space-y-1"><span className="text-fg-muted">Paid from</span>
                          <select value={paying.bank} onChange={e => setPaying({ ...paying, bank: e.target.value })} className={inputClass}>
                            {banks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                          </select></label>
                      )}
                      <label className="space-y-1"><span className="text-fg-muted">UTR / cheque no.</span>
                        <input value={paying.reference} onChange={e => setPaying({ ...paying, reference: e.target.value })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">Paid on</span>
                        <input type="date" max={todayIST()} value={paying.date} onChange={e => setPaying({ ...paying, date: e.target.value })} className={inputClass} /></label>
                      <label className="space-y-1"><span className="text-fg-muted">Proof (optional)</span>
                        <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={e => setPaying({ ...paying, proof: e.target.files?.[0] ?? null })}
                          className="w-full text-fg file:mr-2 file:px-2 file:py-1.5 file:rounded-lg file:border file:border-border-strong file:bg-surface-muted file:text-fg" /></label>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-fg">
                        Settles {formatINR(paying.amount + paying.tds)} of {formatINR(due)}
                        {due - paying.amount - paying.tds > 0.005 && <> · {formatINR(due - paying.amount - paying.tds)} left</>}
                      </span>
                      <button onClick={() => recordPayment(exp)} disabled={busy !== null || paying.amount + paying.tds <= 0}
                        className="px-4 py-2 rounded-lg bg-success hover:bg-success/90 text-on-brand font-semibold cursor-pointer disabled:opacity-50">
                        {busy === exp.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Save payment'}
                      </button>
                    </div>
                  </div>
                )}

                {attaching?.id === exp.id && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
                    <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={e => setAttaching({ ...attaching, file: e.target.files?.[0] ?? null })}
                      className="col-span-2 sm:col-span-1 text-fg file:mr-2 file:px-2 file:py-1.5 file:rounded-lg file:border file:border-border-strong file:bg-surface-muted file:text-fg" />
                    <input value={attaching.invoiceNumber} onChange={e => setAttaching({ ...attaching, invoiceNumber: e.target.value })} placeholder="Invoice no." className={inputClass} />
                    <input type="date" value={attaching.date} onChange={e => setAttaching({ ...attaching, date: e.target.value })} className={inputClass} />
                    <button onClick={() => attachInvoice(exp)} disabled={!attaching.file || busy !== null} className="py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50">Attach</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

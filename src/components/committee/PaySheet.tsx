'use client';

import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { formatINR } from '../../lib/inr';
import { bankWarning, type InboxItem } from '../../lib/inbox';
import { defaultBankId, fetchBankLedgers, type BankLedger } from '../../lib/banks';
import { todayIST } from '../../lib/payment-details';
import { Banner } from '../Banner';
import { Button } from '../ui/Button';
import { fieldClass } from '../ui/Field';
import { toast } from '../ui/feedback';
import { useEntryGuard } from '../../context/useEntryGuard';

/** One line the payer copies into the bank app: label, the text, and a Copy button that says "Copied" for 2 seconds. */
const CopyRow: React.FC<{ label: string; value: string; display?: string }> = ({ label, value, display }) => {
  const [copied, setCopied] = useState(false);
  const textRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // no clipboard here: select the text so it can be copied by hand
      const el = textRef.current;
      const sel = window.getSelection();
      if (el && sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 py-2 border-b border-dashed border-border">
      <div className="min-w-0">
        <div className="text-fg-muted">{label}</div>
        <span ref={textRef} className="font-semibold text-fg break-all select-all">{display ?? value}</span>
      </div>
      <Button variant="secondary" className="min-h-11 shrink-0 text-base" onClick={() => void copy()} aria-label={`Copy ${label.toLowerCase()}`}>
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
};

interface Props {
  societyId: string;
  item: InboxItem;
  onClose: () => void;
  /** the payment went through: reload the inbox */
  onPaid: () => void;
}

/** Copy the amount and bank details into the bank app, then "I have paid" records the payment. */
export const PaySheet: React.FC<Props> = ({ societyId, item, onClose, onPaid }) => {
  const pay = item.pay;
  const [banks, setBanks] = useState<BankLedger[]>([]);
  const [bank, setBank] = useState('');
  const [tdsLeft, setTdsLeft] = useState<number | null>(null);
  const [utr, setUtr] = useState('');
  const guard = useEntryGuard(societyId, { startToday: true });
  const [date, setDate] = useState(() => guard.defaultDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) return;
    let live = true;
    (async () => {
      const [{ data: e }, list] = await Promise.all([
        supabase!.from('expenses').select('tds_amount, tds_deducted').eq('id', item.id).maybeSingle(),
        fetchBankLedgers(supabase!, societyId).catch(() => [] as BankLedger[]),
      ]);
      if (!live) return;
      setTdsLeft(e ? Math.max(Number(e.tds_amount) - Number(e.tds_deducted ?? 0), 0) : null);
      setBanks(list);
      setBank(defaultBankId(list, 'payment') ?? '');
    })();
    return () => { live = false; };
  }, [item.id, societyId]);

  if (!pay) return null;
  const warn = bankWarning(pay, new Date());
  const vendor = pay.vendor ?? item.title;
  const canPay = !warn.pending && tdsLeft !== null && !busy;

  const paid = async () => {
    if (!supabase || tdsLeft === null) return;
    const blocked = guard.check(date);
    if (blocked) return setError(blocked);
    setBusy(true);
    setError(null);
    const { error: rpcErr } = await supabase.rpc('record_vendor_payment', {
      p_expense_id: item.id, p_amount: pay.net, p_tds: tdsLeft, p_mode: 'neft',
      p_reference: utr.trim() || null, p_paid_on: date, p_proof_url: null,
      p_bank_ledger_id: bank || null,
    });
    setBusy(false);
    if (rpcErr) return setError(rpcErr.message);
    toast.success(`Paid ${formatINR(pay.net)} to ${vendor}`);
    onClose();
    onPaid();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" role="dialog" aria-modal="true" aria-label={`Pay ${vendor}`}>
      <div className="w-full max-w-xl max-h-[92vh] overflow-y-auto rounded-t-2xl bg-surface p-4 space-y-4 text-base">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-xl font-semibold text-fg">Pay {vendor}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="min-h-11 min-w-11 flex items-center justify-center text-fg-muted cursor-pointer">
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {warn.text && (
          <div role="alert" className="rounded-lg border px-3 py-2 font-semibold bg-danger-soft border-danger/20 text-danger">
            {warn.text}
          </div>
        )}

        <div>
          <CopyRow label="Amount" value={pay.net.toFixed(2)} display={formatINR(pay.net)} />
          <CopyRow label="Vendor" value={vendor} />
          {!warn.pending && pay.account_number && <CopyRow label="Account number" value={pay.account_number} />}
          {!warn.pending && pay.ifsc && <CopyRow label="IFSC" value={pay.ifsc} />}
          {!warn.pending && !pay.account_number && !pay.ifsc && <p className="py-2 text-fg-muted">No bank details saved for this vendor.</p>}
        </div>

        <div className="space-y-3">
          <label className="block space-y-1.5">
            <span className="block text-fg-muted">UTR (optional)</span>
            <input className={`${fieldClass} h-11`} value={utr} onChange={e => setUtr(e.target.value)} placeholder="Bank reference number" />
          </label>
          <label className="block space-y-1.5">
            <span className="block text-fg-muted">Paid on</span>
            <input type="date" className={`${fieldClass} h-11`} value={date} max={todayIST()} onChange={e => setDate(e.target.value)} />
          </label>
          {banks.length > 1 && (
            <label className="block space-y-1.5">
              <span className="block text-fg-muted">Paid from</span>
              <select className={`${fieldClass} h-11`} value={bank} onChange={e => setBank(e.target.value)}>
                {banks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
        </div>

        {error && <Banner tone="error">{error}</Banner>}
        <Button className="w-full min-h-11 text-base" loading={busy} disabled={!canPay || !date} onClick={() => void paid()}>I have paid</Button>
      </div>
    </div>
  );
};

'use client';

import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { formatINR } from '../../lib/inr';
import { itemLabel, progressText, isImagePath, fyRange, type InboxItem } from '../../lib/inbox';
import { ItemActions, openAttachment, useAttachmentImage, type ItemActionsProps } from './InboxItem';
import { Button } from '../ui/Button';

interface Money { gst: number; tds: number; vendorTotal: number | null; vendorBills: number }

/** GST, TDS and what this vendor billed in the bill's financial year: the TDS rule's total (suggest_tds), not counting this bill. */
function useBillMoney(item: InboxItem): Money | null {
  const [m, setM] = useState<Money | null>(null);
  const bill = item.kind === 'expense' || item.kind === 'to_pay';
  useEffect(() => {
    setM(null);
    if (!supabase || !bill) return;
    let live = true;
    (async () => {
      const { data: e } = await supabase!.from('expenses').select('gst_amount, tds_amount, vendor_id, society_id, invoice_date, created_at').eq('id', item.id).maybeSingle();
      if (!live || !e) return;
      let vendorTotal: number | null = null;
      let vendorBills = 0;
      if (e.vendor_id) {
        const { start, end } = fyRange(e.invoice_date ?? new Date(e.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
        const from = `${start}T00:00:00+05:30`;
        const to = `${end}T00:00:00+05:30`;
        const { data: rows } = await supabase!.from('expenses').select('subtotal')
          .eq('society_id', e.society_id).eq('vendor_id', e.vendor_id).neq('id', item.id)
          .not('status', 'in', '(voided,rejected,draft)')
          .or(`and(invoice_date.gte.${start},invoice_date.lt.${end}),and(invoice_date.is.null,created_at.gte.${from},created_at.lt.${to})`);
        vendorBills = rows?.length ?? 0;
        vendorTotal = (rows ?? []).reduce((s, r) => s + Number(r.subtotal), 0);
      }
      if (live) setM({ gst: Number(e.gst_amount), tds: Number(e.tds_amount), vendorTotal, vendorBills });
    })();
    return () => { live = false; };
  }, [item.id, bill]);
  return m;
}

interface BankDetails { bank_name: string | null; account_number: string | null; ifsc: string | null }

/** The vendor's bank details now and the ones asked for, side by side. */
function useBankChange(item: InboxItem): { old: BankDetails | null; next: BankDetails } | null {
  const [r, setR] = useState<{ old: BankDetails | null; next: BankDetails } | null>(null);
  useEffect(() => {
    setR(null);
    if (!supabase || item.kind !== 'vendor_bank') return;
    let live = true;
    (async () => {
      const { data: c } = await supabase!.from('vendor_bank_changes').select('vendor_id, society_id, bank_name, account_number, ifsc').eq('id', item.id).maybeSingle();
      if (!live || !c) return;
      const { data: v } = await supabase!.from('vendors').select('bank_name, account_number, ifsc').eq('id', c.vendor_id).eq('society_id', c.society_id).maybeSingle();
      if (live) setR({ old: (v as BankDetails | null) ?? null, next: { bank_name: c.bank_name, account_number: c.account_number, ifsc: c.ifsc } });
    })();
    return () => { live = false; };
  }, [item.id, item.kind]);
  return r;
}

const BankColumn: React.FC<{ heading: string; d: BankDetails | null; tone?: string }> = ({ heading, d, tone }) => (
  <div className={`rounded-lg border p-3 space-y-1 ${tone ?? 'border-border'}`}>
    <div className="font-semibold text-fg">{heading}</div>
    {[['Bank', d?.bank_name], ['Account', d?.account_number], ['IFSC', d?.ifsc]].map(([k, v]) => (
      <div key={k} className="break-words"><span className="text-fg-muted">{k}: </span><span className="font-medium">{v || 'None'}</span></div>
    ))}
  </div>
);

const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="flex justify-between gap-4 py-2 border-b border-dashed border-border">
    <span className="text-fg-muted">{label}</span>
    <span className="text-right font-medium text-fg">{children}</span>
  </div>
);

export const ItemDetail: React.FC<ItemActionsProps & { onBack: () => void }> = ({ onBack, ...actions }) => {
  const { item } = actions;
  const label = itemLabel(item);
  const img = useAttachmentImage(item);
  const money = useBillMoney(item);
  const bank = useBankChange(item);
  const madeAt = item.made_at ? new Date(item.made_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : null;

  return (
    <div className="space-y-4 max-w-xl mx-auto text-base">
      <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-brand font-semibold min-h-11 cursor-pointer">
        <ArrowLeft className="w-4 h-4" aria-hidden="true" /> Back
      </button>
      <h1 className="text-xl font-semibold text-fg">{label.title}</h1>
      {item.attachment && (
        img ? (
          <button type="button" onClick={() => openAttachment(item)} aria-label="Open the attachment full size" className="block w-full cursor-zoom-in">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={img} alt="Attachment" className="w-full max-h-[60vh] object-contain rounded-xl border border-border bg-surface-muted" />
          </button>
        ) : (
          <Button variant="secondary" className="w-full min-h-11" onClick={() => openAttachment(item)}>
            {isImagePath(item.attachment) ? 'Open the photo' : 'Open the PDF'}
          </Button>
        )
      )}
      <div>
        {label.line && <Row label="About">{label.line}</Row>}
        {item.amount != null && <Row label="Amount">{formatINR(item.amount)}</Row>}
        {money && <Row label="GST">{formatINR(money.gst)}</Row>}
        {money && <Row label="TDS">{formatINR(money.tds)}</Row>}
        {money && money.vendorTotal != null && (
          <Row label="This vendor this year">{formatINR(money.vendorTotal)} · {money.vendorBills} other bill{money.vendorBills === 1 ? '' : 's'} (not counting this bill)</Row>
        )}
        {item.made_by && <Row label="Made by">{item.made_by}{madeAt ? `, ${madeAt}` : ''}</Row>}
        {item.kind === 'expense' && item.required > 1 && <Row label="Approvals">{progressText(item.approvals, item.required)}</Row>}
      </div>
      {bank && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <BankColumn heading="Now" d={bank.old} />
          <BankColumn heading="New" d={bank.next} tone="border-warning" />
        </div>
      )}
      <ItemActions {...actions} />
      {item.kind === 'expense' && <p className="text-base text-fg-subtle">Reject asks for a reason, which goes back to whoever made it.</p>}
    </div>
  );
};

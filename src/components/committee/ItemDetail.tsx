'use client';

import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { formatINR } from '../../lib/inr';
import { itemLabel, progressText, isImagePath, type InboxItem } from '../../lib/inbox';
import { ItemActions, openAttachment, useAttachmentImage, type ItemActionsProps } from './InboxItem';
import { Button } from '../ui/Button';

interface Money { gst: number; tds: number; vendorTotal: number | null; vendorBills: number }

const fyStart = (d = new Date()) => `${d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1}-04-01`;

/** GST, TDS and what this vendor has billed this financial year (a vendor bill only). */
function useBillMoney(item: InboxItem): Money | null {
  const [m, setM] = useState<Money | null>(null);
  const bill = item.kind === 'expense' || item.kind === 'to_pay';
  useEffect(() => {
    setM(null);
    if (!supabase || !bill) return;
    let live = true;
    (async () => {
      const { data: e } = await supabase!.from('expenses').select('gst_amount, tds_amount, vendor_id, society_id').eq('id', item.id).maybeSingle();
      if (!live || !e) return;
      let vendorTotal: number | null = null;
      let vendorBills = 0;
      if (e.vendor_id) {
        const { data: rows } = await supabase!.from('expenses').select('subtotal, gst_amount')
          .eq('society_id', e.society_id).eq('vendor_id', e.vendor_id)
          .not('status', 'in', '(voided,rejected,pending_approval)').gte('created_at', fyStart());
        vendorBills = rows?.length ?? 0;
        vendorTotal = (rows ?? []).reduce((s, r) => s + Number(r.subtotal) + Number(r.gst_amount), 0);
      }
      if (live) setM({ gst: Number(e.gst_amount), tds: Number(e.tds_amount), vendorTotal, vendorBills });
    })();
    return () => { live = false; };
  }, [item.id, bill]);
  return m;
}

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
  const madeAt = item.made_at ? new Date(item.made_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : null;

  return (
    <div className="space-y-4 max-w-xl mx-auto">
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
          <Row label="This vendor this year">{formatINR(money.vendorTotal)} · {money.vendorBills} bill{money.vendorBills === 1 ? '' : 's'}</Row>
        )}
        {item.made_by && <Row label="Made by">{item.made_by}{madeAt ? `, ${madeAt}` : ''}</Row>}
        {item.kind === 'expense' && item.required > 1 && <Row label="Approvals">{progressText(item.approvals, item.required)}</Row>}
      </div>
      <ItemActions {...actions} />
      {item.kind === 'expense' && <p className="text-[13px] text-fg-subtle">Reject asks for a reason, which goes back to whoever made it.</p>}
    </div>
  );
};

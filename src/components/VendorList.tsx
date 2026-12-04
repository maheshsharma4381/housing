'use client';
// Vendor bills → Vendors: every vendor with its bills, and Add / Edit (no delete: bills, the TDS register
// and the vendor ledger point at a vendor).
import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, Pencil, Plus, Save, X } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { formatINR } from '../lib/inr';
import { vendorPan, panEntity } from '../lib/tds';
import { hasBankChange, vendorForm, vendorPatch, type VendorForm } from '../lib/vendor-edit';
import { Banner } from './Banner';
import { fieldClass } from './ui/Field';
import type { Expense, Vendor } from '../types/database';

const VendorEdit: React.FC<{
  societyId: string; vendor: Vendor | null; vendors: Vendor[]; onSaved: (msg: string) => void; onCancel: () => void;
}> = ({ societyId, vendor, vendors, onSaved, onCancel }) => {
  const [form, setForm] = useState<VendorForm>(vendorForm(vendor));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = (key: keyof VendorForm, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="space-y-1"><span className="block text-xs text-fg-muted">{label}</span>
      <input value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} className={fieldClass} {...extra} /></label>
  );

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    const r = vendorPatch(form, vendor, vendors);
    if ('error' in r) return setError(r.error);
    if (vendor && !Object.keys(r.patch).length) return onCancel();
    setBusy(true); setError(null);
    const { data, error: err } = vendor
      ? await supabase.from('vendors').update(r.patch).eq('id', vendor.id).select('id')
      : await supabase.from('vendors').insert({ ...r.patch, society_id: societyId, category: 'other' }).select('id');
    setBusy(false);
    if (err) return setError(err.message);
    if (!data?.length) return setError('You cannot change vendors.');
    onSaved(hasBankChange(r.patch)
      ? 'Saved. The committee must approve the new bank details.'
      : `${form.name.trim()} ${vendor ? 'saved' : 'added'}.`);
  };

  return (
    <form onSubmit={save} className="p-3 rounded-lg bg-surface-muted border border-border space-y-3">
      <Banner tone="error">{error}</Banner>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {field('name', 'Vendor name *', { autoFocus: true })}
        {field('contactPerson', 'Contact person')}
        {field('phone', 'Phone *', { inputMode: 'tel' })}
        {field('email', 'Email', { type: 'email' })}
        {field('gstin', 'GSTIN', { placeholder: 'Optional' })}
        {field('pan', 'PAN', { placeholder: 'Needed for the right TDS rate' })}
        {field('bankName', 'Bank')}
        {field('accountNumber', 'Account number', { inputMode: 'numeric' })}
        {field('ifsc', 'IFSC')}
      </div>
      <details className="text-xs" open={!!form.tdsRate}>
        <summary className="cursor-pointer text-fg-muted">Lower TDS certificate (only if the vendor gave one)</summary>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-2">
          {field('tdsRate', 'TDS rate on the certificate (%)', { inputMode: 'decimal' })}
          {field('tdsCertificateNo', 'Certificate number')}
          {field('tdsValidTill', 'Valid till', { type: 'date' })}
        </div>
      </details>
      {vendor && (form.pan.trim().toUpperCase() !== (vendor.pan ?? '') || form.gstin.trim().toUpperCase() !== (vendor.gstin ?? '')) && (
        <p className="text-xs text-fg-muted">A new PAN or GSTIN works out TDS on bills from now on; bills already approved keep theirs.</p>
      )}
      <div className="flex gap-2">
        <button type="submit" disabled={busy}
          className="h-8 px-3 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} {vendor ? 'Save' : 'Add vendor'}
        </button>
        <button type="button" onClick={onCancel} className="h-8 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
      </div>
    </form>
  );
};

export const VendorList: React.FC<{
  societyId: string; vendors: Vendor[]; expenses: Expense[]; canEdit: boolean; onChanged: (msg: string) => void;
}> = ({ societyId, vendors, expenses, canEdit, onChanged }) => {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  // vendors whose new bank details wait for a committee member (the vendor row keeps the old ones until then)
  const [waiting, setWaiting] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!supabase) return;
    supabase.from('vendor_bank_changes').select('vendor_id').eq('society_id', societyId).eq('status', 'pending')
      .then(({ data }) => setWaiting(new Set((data ?? []).map(r => r.vendor_id as string))));
  }, [societyId, vendors]);
  const use = useMemo(() => {
    const m = new Map<string, { bills: number; total: number }>();
    for (const e of expenses) {
      if (!e.vendor_id || e.status === 'voided' || e.status === 'rejected') continue;
      const u = m.get(e.vendor_id) ?? { bills: 0, total: 0 };
      u.bills += 1;
      u.total += Number(e.subtotal) + Number(e.gst_amount);
      m.set(e.vendor_id, u);
    }
    return m;
  }, [expenses]);
  const saved = (msg: string) => { setEditing(null); onChanged(msg); };

  return (
    <div className="p-4 rounded-xl bg-surface border border-border space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold text-fg">Vendors ({vendors.length})</div>
        {canEdit && editing !== 'new' && (
          <button onClick={() => setEditing('new')} className="h-8 px-3 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand text-xs font-semibold flex items-center gap-1.5 cursor-pointer">
            <Plus className="w-3.5 h-3.5" /> Add vendor
          </button>
        )}
      </div>
      {editing === 'new' && <VendorEdit societyId={societyId} vendor={null} vendors={vendors} onSaved={saved} onCancel={() => setEditing(null)} />}
      {vendors.length === 0 && editing !== 'new' && <p className="text-fg-muted">No vendors yet. Add one here, or while adding a bill.</p>}
      <ul className="divide-y divide-border">
        {vendors.map(v => {
          const pan = vendorPan(v.pan, v.gstin);
          const u = use.get(v.id);
          return (
            <li key={v.id} className="py-2.5 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-fg">{v.name}</div>
                  <div className="text-xs text-fg-muted">
                    {[v.contact_person, v.phone, pan ? `PAN ${pan}${panEntity(pan) === 'individual' ? ' (individual / HUF)' : ''}` : 'No PAN — TDS at 20%', v.gstin && `GSTIN ${v.gstin}`]
                      .filter(Boolean).join(' · ')}
                  </div>
                  {waiting.has(v.id) && <div className="text-xs font-semibold text-warning">Bank details waiting for approval</div>}
                  {v.tds_override_rate != null && (
                    <div className="text-xs text-fg-muted">Lower TDS {v.tds_override_rate}% (certificate {v.tds_certificate_no}, till {v.tds_override_valid_till})</div>
                  )}
                </div>
                <div className="shrink-0 text-right text-xs">
                  <div className="text-fg">{u ? `${u.bills} bill${u.bills === 1 ? '' : 's'} · ${formatINR(u.total)}` : 'No bills yet'}</div>
                  {canEdit && editing !== v.id && (
                    <button onClick={() => setEditing(v.id)} className="mt-1 inline-flex items-center gap-1 text-brand hover:underline cursor-pointer">
                      <Pencil className="w-3 h-3" /> Edit
                    </button>
                  )}
                  {editing === v.id && (
                    <button onClick={() => setEditing(null)} className="mt-1 inline-flex items-center gap-1 text-fg-muted hover:text-fg cursor-pointer">
                      <X className="w-3 h-3" /> Close
                    </button>
                  )}
                </div>
              </div>
              {editing === v.id && <VendorEdit societyId={societyId} vendor={v} vendors={vendors} onSaved={saved} onCancel={() => setEditing(null)} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
};

'use client';
// Flats → Add flat: one flat without a CSV (flat number, and the wing, type and area if known).
import React, { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { flatRow } from '../lib/add-flat';
import { Banner } from './Banner';
import { fieldClass } from './ui/Field';
import { cn } from './ui/cn';

const TYPES = ['1RK', '1BHK', '2BHK', '3BHK', '4BHK', 'Shop', 'Office'];

export const AddFlatForm: React.FC<{
  societyId: string; units: { unit_number: string }[]; onAdded: (flat: string) => void; onCancel: () => void;
}> = ({ societyId, units, onAdded, onCancel }) => {
  const [number, setNumber] = useState('');
  const [wing, setWing] = useState('');
  const [type, setType] = useState('2BHK');
  const [area, setArea] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    const r = flatRow({ number, wing, type, area }, units);
    if ('error' in r) return setError(r.error);
    setBusy(true); setError(null);
    const { error: err } = await supabase.rpc('bulk_upsert_units', { p_society_id: societyId, p_units: [r.row] });
    setBusy(false);
    if (err) return setError(err.message);
    onAdded(r.row.unit_number);
  };

  return (
    <form onSubmit={save} className="p-4 rounded-xl bg-surface border border-border space-y-3 text-sm">
      <div className="font-semibold text-fg">Add a flat</div>
      <Banner tone="error">{error}</Banner>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Flat number *</span>
          <input autoFocus value={number} onChange={e => setNumber(e.target.value)} placeholder="e.g. A-104" className={fieldClass} /></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Wing</span>
          <input value={wing} onChange={e => setWing(e.target.value)} placeholder="Optional" className={fieldClass} /></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Type</span>
          <select value={type} onChange={e => setType(e.target.value)} className={fieldClass}>
            {TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Carpet area (sq ft)</span>
          <input inputMode="decimal" value={area} onChange={e => setArea(e.target.value)} placeholder="Optional" className={fieldClass} /></label>
      </div>
      <div className="flex gap-2">
        <button type="submit" disabled={busy}
          className={cn('h-9 px-4 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50')}>
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Add flat
        </button>
        <button type="button" onClick={onCancel} className="h-9 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
      </div>
    </form>
  );
};

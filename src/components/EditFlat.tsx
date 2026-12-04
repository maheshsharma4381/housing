'use client';
// Flats → Edit (number, type, area, who lives there) and Delete (only a flat nothing hangs on) on a flat card.
import React, { useEffect, useState } from 'react';
import { Loader2, Save, Trash2 } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { flatPatch, deleteBlocker, OCCUPANCY, type FlatUse } from '../lib/edit-flat';
import { Banner } from './Banner';
import { fieldClass } from './ui/Field';
import type { Unit } from '../types/database';

const TYPES = ['1RK', '1BHK', '2BHK', '3BHK', '4BHK', 'Shop', 'Office'];

export const EditFlatForm: React.FC<{ flat: Unit; units: Unit[]; onSaved: (msg: string) => void; onCancel: () => void }> = ({ flat, units, onSaved, onCancel }) => {
  const [form, setForm] = useState({
    number: flat.unit_number, type: flat.unit_type, area: String(flat.carpet_area_sqft ?? ''), occupancy: flat.occupancy_status,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm(f => ({ ...f, [k]: e.target.value }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    const r = flatPatch(form, flat, units);
    if ('error' in r) return setError(r.error);
    if (!Object.keys(r.patch).length) return onCancel();
    setBusy(true); setError(null);
    const { data, error: err } = await supabase.from('units').update(r.patch).eq('id', flat.id).select('id');
    setBusy(false);
    if (err) return setError(err.code === '23505' ? `Flat ${form.number.trim()} is already there.` : err.message);
    if (!data?.length) return setError('You cannot change this flat.');
    onSaved(`Flat ${form.number.trim()} saved.`);
  };

  return (
    <form onSubmit={save} className="p-3 rounded-lg bg-surface-muted border border-border space-y-3">
      <Banner tone="error">{error}</Banner>
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Flat number *</span>
          <input autoFocus value={form.number} onChange={set('number')} className={fieldClass} /></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Type</span>
          <select value={form.type} onChange={set('type')} className={fieldClass}>
            {[...new Set([...TYPES, flat.unit_type])].map(t => <option key={t} value={t}>{t}</option>)}
          </select></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Carpet area (sq ft)</span>
          <input inputMode="decimal" value={form.area} onChange={set('area')} className={fieldClass} /></label>
        <label className="space-y-1"><span className="block text-xs text-fg-muted">Who lives here</span>
          <select value={form.occupancy} onChange={set('occupancy')} className={fieldClass}>
            {OCCUPANCY.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select></label>
      </div>
      <div className="flex gap-2">
        <button type="submit" disabled={busy}
          className="h-8 px-3 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
        </button>
        <button type="button" onClick={onCancel} className="h-8 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
      </div>
    </form>
  );
};

const countFor = async (table: string, unitId: string, activeOnly = false) => {
  if (!supabase) return 0;
  let q = supabase.from(table).select('*', { count: 'exact', head: true }).eq('unit_id', unitId);
  if (activeOnly) q = q.eq('is_active', true);
  const { count, error } = await q;
  if (error) throw new Error(error.message);
  return count ?? 0;
};

export const DeleteFlat: React.FC<{ flat: Unit; onDeleted: (msg: string) => void; onCancel: () => void }> = ({ flat, onDeleted, onCancel }) => {
  const [blocker, setBlocker] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [bills, payments, advances, members, owners] = await Promise.all([
          countFor('bills', flat.id), countFor('payments', flat.id), countFor('opening_advances', flat.id),
          countFor('society_memberships', flat.id, true), countFor('unit_ownerships', flat.id),
        ]);
        const use: FlatUse = { bills, payments, advances, members, owners };
        if (live) setBlocker(deleteBlocker(flat.unit_number, use));
      } catch (e) {
        if (live) { setBlocker(null); setError((e as Error).message); }
      }
    })();
    return () => { live = false; };
  }, [flat.id, flat.unit_number]);

  const remove = async () => {
    if (!supabase) return;
    setBusy(true); setError(null);
    const { data, error: err } = await supabase.from('units').delete().eq('id', flat.id).select('id');
    setBusy(false);
    if (err) return setError(err.message);
    if (!data?.length) return setError(`Flat ${flat.unit_number} could not be deleted. It may have bills now; refresh and try again.`);
    onDeleted(`Flat ${flat.unit_number} deleted.`);
  };

  if (blocker === undefined) return <div className="flex items-center gap-2 text-fg-muted"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking this flat…</div>;
  return (
    <div className="p-3 rounded-lg bg-danger-soft border border-danger/30 space-y-2">
      {blocker ? (
        <>
          <p className="text-danger">{blocker}</p>
          <button onClick={onCancel} className="h-8 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">OK</button>
        </>
      ) : (
        <>
          <p className="text-danger">Delete flat <strong>{flat.unit_number}</strong>? Its pay code and owner mobile go with it. This cannot be undone.</p>
          <Banner tone="error">{error}</Banner>
          <div className="flex gap-2">
            <button onClick={remove} disabled={busy || !!error}
              className="h-8 px-3 rounded-lg bg-danger-solid hover:bg-danger text-on-brand font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />} Yes, delete
            </button>
            <button onClick={onCancel} className="h-8 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
          </div>
        </>
      )}
    </div>
  );
};

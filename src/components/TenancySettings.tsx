'use client';
// Phase 11B: the committee's tenant settings — the documents asked for, and non-occupancy charges.
import React, { useEffect, useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { Banner } from './Banner';
import type { ChecklistItem } from '../lib/requests';

/** `readOnly`: the society's plan has ended (054) — the settings can be read, not changed. */
export const TenancySettings: React.FC<{ societyId: string; readOnly?: boolean }> = ({ societyId, readOnly = false }) => {
  const [items, setItems] = useState<ChecklistItem[]>([]);
  const [pct, setPct] = useState('0');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) return;
    void supabase.from('request_checklists').select('checklist').eq('society_id', societyId).eq('kind', 'tenancy').maybeSingle()
      .then(({ data }) => setItems(((data as { checklist: ChecklistItem[] } | null)?.checklist) ?? []));
    void supabase.from('society_settings').select('non_occupancy_percent').eq('society_id', societyId).maybeSingle()
      .then(({ data }) => setPct(String((data as { non_occupancy_percent: number } | null)?.non_occupancy_percent ?? 0)));
  }, [societyId]);

  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key); setError(null); setDone(null);
    try { setDone(await fn()); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setBusy(null);
  };
  const saveList = () => run('list', async () => {
    if (!supabase) return '';
    const { data, error: err } = await supabase.rpc('save_request_checklist', { p_society_id: societyId, p_kind: 'tenancy', p_checklist: items.filter(i => i.label.trim()) });
    if (err) throw new Error(err.message);
    setItems(data as ChecklistItem[]);
    return 'Tenant documents saved. New registrations ask for this list.';
  });
  const savePct = () => run('pct', async () => {
    if (!supabase) return '';
    const { error: err } = await supabase.rpc('set_non_occupancy_percent', { p_society_id: societyId, p_percent: Number(pct) });
    if (err) throw new Error(err.message);
    return Number(pct) > 0 ? `Let flats get ${pct}% non-occupancy charges from the next bills.` : 'Non-occupancy charges are off.';
  });
  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-4 text-xs">
      <Banner tone="error">{error}</Banner>
      <Banner tone="success">{done}</Banner>
      <div className="p-4 rounded-xl bg-surface border border-border space-y-2">
        <div className="font-semibold text-fg">Documents for a tenant registration</div>
        {items.map((c, i) => (
          <div key={i} className="flex gap-2 items-center">
            <input value={c.label} maxLength={120} onChange={e => setItems(items.map((x, j) => j === i ? { ...x, label: e.target.value } : x))} className={inputClass} />
            <label className="flex items-center gap-1 text-fg shrink-0"><input type="checkbox" checked={c.required} onChange={e => setItems(items.map((x, j) => j === i ? { ...x, required: e.target.checked } : x))} /> Required</label>
            {!readOnly && <button onClick={() => setItems(items.filter((_, j) => j !== i))} className="text-fg-subtle hover:text-danger cursor-pointer">Remove</button>}
          </div>
        ))}
        {items.length < 10 && !readOnly && <button onClick={() => setItems([...items, { key: '', label: '', required: false }])} className="flex items-center gap-1 text-brand cursor-pointer"><Plus className="w-4 h-4" /> Add a document</button>}
        {!readOnly && <button onClick={saveList} disabled={busy !== null} className="px-4 py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold disabled:opacity-50 cursor-pointer">{busy === 'list' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save list'}</button>}
      </div>
      <div className="p-4 rounded-xl bg-surface border border-border space-y-2">
        <div className="font-semibold text-fg">Non-occupancy charges</div>
        <p className="text-fg-muted">Added to the bill of a let flat, as a % of its service charges: charges credited to Maintenance Charges and not ticked as municipal tax (sinking fund, repair fund and parking are left out). The law allows at most 10%; 0 means off. Charge only what your general body has passed.</p>
        <div className="flex gap-2 items-center">
          <input type="number" min={0} max={10} step={0.5} value={pct} onChange={e => setPct(e.target.value)} className="w-24 bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg" />
          <span className="text-fg">%</span>
          {!readOnly && <button onClick={savePct} disabled={busy !== null} className="px-4 py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold disabled:opacity-50 cursor-pointer">{busy === 'pct' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save'}</button>}
        </div>
      </div>
    </fieldset>
  );
};

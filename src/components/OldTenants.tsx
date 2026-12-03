'use client';
// 050: after a sale the seller's tenancy ends but its tenant keeps access to the flat. The new owner sees who and can
// take that access away (flat_old_tenants / remove_old_tenants). A running tenancy is ended with "Tenant moved out".
import React, { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { Banner } from './Banner';
import { confirmDialog } from './ui/feedback';

interface OldTenant { membership_id: string; name: string }

export const OldTenants: React.FC<{ unitIds: string[]; labels: Record<string, string>; readOnly?: boolean }> = ({ unitIds, labels, readOnly = false }) => {
  const [byUnit, setByUnit] = useState<Record<string, OldTenant[]>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unitKey = unitIds.join(',');

  const load = useCallback(async () => {
    if (!supabase || !unitKey) return;
    const units = unitKey.split(',');
    const found = await Promise.all(units.map(async u => {
      const { data } = await supabase!.rpc('flat_old_tenants', { p_unit_id: u });
      return [u, (data ?? []) as OldTenant[]] as const;
    }));
    setByUnit(Object.fromEntries(found.filter(([, t]) => t.length > 0)));
  }, [unitKey]);

  useEffect(() => { void load(); }, [load]);

  const remove = async (unit: string, tenants: OldTenant[]) => {
    const names = tenants.map(t => t.name).join(', ');
    if (!supabase || !(await confirmDialog({ title: `Remove ${names}?`, body: `They lose access to flat ${labels[unit] ?? ''} in Sahvaas.`,
      confirmText: 'Remove access', tone: 'danger' }))) return;
    setBusy(unit); setError(null);
    const { error: err } = await supabase.rpc('remove_old_tenants', { p_unit_id: unit });
    setBusy(null);
    if (err) return setError(err.message);
    void load();
  };

  const units = Object.keys(byUnit);
  if (units.length === 0) return null;
  return (
    <div className="space-y-2">
      <Banner tone="error">{error}</Banner>
      {units.map(u => (
        <div key={u} className="p-3 rounded-xl bg-warning-soft border border-warning/30 text-sm flex flex-wrap items-center justify-between gap-2">
          <span className="text-fg">
            {byUnit[u].map(t => t.name).join(', ')} still {byUnit[u].length === 1 ? 'has' : 'have'} access to flat {labels[u] ?? ''} from an earlier tenancy.
          </span>
          {!readOnly && (
            <button onClick={() => remove(u, byUnit[u])} disabled={busy !== null} className="text-danger font-medium cursor-pointer disabled:opacity-50">
              {busy === u ? 'Removing…' : 'Remove access'}
            </button>
          )}
        </div>
      ))}
    </div>
  );
};

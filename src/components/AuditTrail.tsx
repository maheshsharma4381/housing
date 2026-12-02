'use client';
// 051: who changed what in the society, newest first (audit_trail). The committee sees every entry as logged; a CA or
// auditor with the Audit trail permission sees it without members' email, mobile or phone.
import React, { useCallback, useEffect, useState } from 'react';
import { Download, Loader2, Search } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { Banner } from './Banner';
import { EmptyState } from './EmptyState';
import { downloadCsv, toCsv } from '../lib/csv-export';
import { auditActionLabel, auditDetails, type AuditEntry } from '../lib/audit-trail';
import { ScrollText } from 'lucide-react';

const PAGE = 200;
const indiaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const daysAgo = (n: number) => {
  const d = new Date(`${indiaToday()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const inputClass = 'bg-canvas border border-border-strong rounded-lg px-3 py-2 text-fg';

export const AuditTrail: React.FC<{ societyId: string }> = ({ societyId }) => {
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(indiaToday());
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPage = useCallback(async (offset: number) => {
    if (!supabase) return null;
    const { data, error: err } = await supabase.rpc('audit_trail', {
      p_society_id: societyId, p_from: from, p_to: to, p_search: search.trim() || null, p_offset: offset, p_limit: PAGE,
    });
    if (err) { setError(err.message); return null; }
    return (data ?? []) as AuditEntry[];
  }, [societyId, from, to, search]);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    const page = await fetchPage(0);
    setLoading(false);
    if (!page) return;
    setRows(page);
    setMore(page.length === PAGE);
  }, [fetchPage]);

  useEffect(() => { void load(); }, [load]);

  const loadMore = async () => {
    setLoading(true);
    const page = await fetchPage(rows.length);
    setLoading(false);
    if (!page) return;
    setRows(r => [...r, ...page]);
    setMore(page.length === PAGE);
  };

  const exportCsv = () => downloadCsv(`audit-trail-${from}-to-${to}.csv`, toCsv(rows, [
    { header: 'When', value: r => when(r.at) },
    { header: 'Who', value: r => r.actor },
    { header: 'What', value: r => auditActionLabel(r.action) },
    { header: 'Item', value: r => `${r.entity_type} ${r.entity_id}` },
    { header: 'Details', value: r => auditDetails(r) },
    { header: 'Reason', value: r => r.reason ?? '' },
  ]));

  return (
    <div className="space-y-4 text-sm">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Audit trail</h2>
        <p className="text-fg-muted">Every change made in Sahvaas for this society: who did it, when, and what changed.</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-fg-muted">From<input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} className={inputClass} /></label>
        <label className="flex flex-col gap-1 text-xs text-fg-muted">To<input type="date" value={to} min={from} onChange={e => setTo(e.target.value)} className={inputClass} /></label>
        <label className="flex flex-col gap-1 text-xs text-fg-muted flex-1 min-w-[12rem]">Search
          <span className="relative">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-fg-subtle" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="e.g. voided, expense, payment"
              className={`${inputClass} w-full pl-8`} />
          </span>
        </label>
        <button onClick={exportCsv} disabled={rows.length === 0} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border-strong text-fg cursor-pointer disabled:opacity-50">
          <Download className="w-3.5 h-3.5" /> CSV
        </button>
      </div>
      <Banner tone="error">{error}</Banner>

      {loading && rows.length === 0 ? (
        <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-brand" /></div>
      ) : rows.length === 0 ? (
        <EmptyState icon={ScrollText} title="Nothing in this period" description="Try a wider date range or another search." />
      ) : (
        <div className="rounded-xl border border-border overflow-x-auto">
          <table className="w-full text-left">
            <thead className="bg-surface-muted text-fg-muted text-xs">
              <tr><th className="px-3 py-2">When</th><th className="px-3 py-2">Who</th><th className="px-3 py-2">What</th><th className="px-3 py-2">Details</th></tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id} className="border-t border-border align-top">
                  <td className="px-3 py-2 whitespace-nowrap text-fg-muted">{when(r.at)}</td>
                  <td className="px-3 py-2 text-fg">{r.actor}</td>
                  <td className="px-3 py-2 text-fg font-medium">{auditActionLabel(r.action)}</td>
                  <td className="px-3 py-2 text-fg-muted break-words max-w-[32rem]">
                    {auditDetails(r)}{r.reason ? <span className="block text-fg">Reason: {r.reason}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more && (
        <button onClick={loadMore} disabled={loading} className="w-full py-2 rounded-lg border border-border-strong text-fg cursor-pointer disabled:opacity-50">
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
};

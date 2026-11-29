'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Pencil, Search, Trash2, Undo2 } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { formatINR } from '../lib/inr';
import { EMPTY_CHART, type Chart } from '../lib/chart';
import { correctionProblem } from '../lib/books-import';
import type { OpeningBalance } from '../lib/opening-balance';
import { Banner } from './Banner';
import { Card, CardBody, CardHeader } from './ui/Card';
import { Button } from './ui/Button';
import { Badge, type BadgeTone } from './ui/Badge';
import { Field, fieldClass } from './ui/Field';
import { confirmDialog, promptDialog, toast } from './ui/feedback';

interface VoucherLine { code: string | null; ledger_name: string | null; unit_id: string | null; vendor_id: string | null; party_name: string | null; amount: number }
interface Voucher {
  id: string; date: string; voucher_type: string | null; voucher_no: string | null; narration: string | null;
  status: 'posted' | 'corrected' | 'removed'; pending_correction_id: string | null; lines: VoucherLine[];
}
interface EditLine { target: string; side: 'Dr' | 'Cr'; amount: string }
type Parties = Pick<OpeningBalance, 'flats' | 'vendors'>;

const PAGE = 500;
// Ledgers the server refuses on a correction: members and vendors are chosen as a flat or a vendor
const NOT_LEDGERS = new Set(['1200', '2000', '2300', '1590']);
const STATUS: Record<Voucher['status'], { label: string; tone: BadgeTone }> = {
  posted: { label: 'Posted', tone: 'success' },
  corrected: { label: 'Corrected', tone: 'info' },
  removed: { label: 'Removed', tone: 'neutral' },
};
const showDate = (s: string) => new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const label = (v: Voucher) => [v.voucher_type, v.voucher_no].filter(Boolean).join(' ');
const th = 'py-1.5 pr-3 font-medium text-fg-subtle';

/** A voucher line as an editor row: the target is L:<code>, F:<flat id> or V:<vendor id> */
const toEdit = (l: VoucherLine): EditLine => ({
  target: l.unit_id ? `F:${l.unit_id}` : l.vendor_id ? `V:${l.vendor_id}` : `L:${l.code ?? ''}`,
  side: l.amount < 0 ? 'Cr' : 'Dr',
  amount: String(Math.abs(l.amount)),
});
const signedAmount = (l: EditLine) => (l.side === 'Cr' ? -1 : 1) * (Number(l.amount) || 0);
const toWire = (l: EditLine) => {
  const amount = signedAmount(l);
  const id = l.target.slice(2);
  return l.target.startsWith('F:') ? { unit_id: id, amount } : l.target.startsWith('V:') ? { vendor_id: id, amount } : { code: id, amount };
};

/**
 * The imported vouchers (CA login, after approval): search them, correct one or remove it. A correction
 * waits for the committee; the CA can withdraw it until it is decided.
 */
export const BooksImportVouchers: React.FC<{ societyId: string; canManage: boolean }> = ({ societyId, canManage }) => {
  const [vouchers, setVouchers] = useState<Voucher[] | null>(null);
  const [chart, setChart] = useState<Chart>(EMPTY_CHART);
  const [parties, setParties] = useState<Parties>({ flats: [], vendors: [] });
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [editing, setEditing] = useState<Voucher | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data, error: err } = await supabase.rpc('books_import_vouchers', { p_society_id: societyId, p_search: applied || null, p_limit: PAGE });
    if (err) setError(err.message);
    else {
      setError(null);
      setVouchers((data as Voucher[] | null) ?? []);
    }
  }, [societyId, applied]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!supabase || !canManage) return;
    Promise.all([
      supabase.rpc('chart_of_accounts', { p_society_id: societyId }),
      supabase.rpc('opening_balance', { p_society_id: societyId }),
    ]).then(([c, o]) => {
      setChart((c.data as Chart | null) ?? EMPTY_CHART);
      const ob = o.data as OpeningBalance | null;
      setParties({ flats: ob?.flats ?? [], vendors: ob?.vendors ?? [] });
    });
  }, [societyId, canManage]);

  // Returns the server's message when it refuses, null when sent; callers decide where to show it
  const propose = async (voucherId: string, lines: unknown[], reason: string, done: string): Promise<string | null> => {
    if (!supabase) return 'Not connected';
    setBusy(voucherId);
    const { error: err } = await supabase.rpc('propose_import_correction', { p_voucher_id: voucherId, p_lines: lines, p_reason: reason });
    setBusy(null);
    if (err) return err.message;
    toast.success(done);
    await load();
    return null;
  };

  const remove = async (v: Voucher) => {
    const ok = await confirmDialog({
      title: 'Remove this voucher?', tone: 'danger', confirmText: 'Remove voucher',
      body: `${label(v)} on ${showDate(v.date)} will be reversed once the committee approves.`,
    });
    if (!ok) return;
    const reason = await promptDialog({ title: 'Why is it removed?', label: 'Reason', minLength: 1, multiline: true, confirmText: 'Send to the committee' });
    if (reason === null) return;
    const err = await propose(v.id, [], reason, 'Sent to the committee for approval.');
    if (err) toast.error(err);
  };

  const withdraw = async (v: Voucher) => {
    if (!supabase || !v.pending_correction_id) return;
    setBusy(v.id);
    const { error: err } = await supabase.rpc('withdraw_import_correction', { p_correction_id: v.pending_correction_id });
    setBusy(null);
    if (err) return void toast.error(err.message);
    toast.success('Withdrawn.');
    await load();
  };

  return (
    <Card>
      <CardHeader title="Imported vouchers" description="Search the vouchers brought in from the old software. A correction or removal goes to the committee for approval." />
      <CardBody className="space-y-3 text-xs">
        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); setApplied(search.trim()); }}>
          <input value={search} onChange={e => setSearch(e.target.value)} aria-label="Search vouchers" placeholder="Voucher no, narration, ledger, flat or vendor" className={fieldClass} />
          <Button type="submit" variant="secondary" leftIcon={<Search className="w-4 h-4" />}>Search</Button>
        </form>
        <Banner tone="error">{error}</Banner>
        {!vouchers ? (
          !error && <div className="flex items-center gap-2 text-fg-muted"><Loader2 className="w-4 h-4 animate-spin" /> Loading vouchers…</div>
        ) : vouchers.length === 0 ? (
          <p className="text-fg-muted">No vouchers found.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead><tr><th className={th}>Date</th><th className={th}>Voucher</th><th className={th}>Narration</th><th className={`${th} text-right`}>Amount</th><th className={th}>Status</th><th className={th} /></tr></thead>
              <tbody className="divide-y divide-border">
                {vouchers.map(v => {
                  const s = STATUS[v.status] ?? STATUS.posted;
                  const total = v.lines.reduce((t, l) => t + Math.max(l.amount, 0), 0);
                  return (
                    <tr key={v.id}>
                      <td className="py-1.5 pr-3 text-fg-muted whitespace-nowrap">{showDate(v.date)}</td>
                      <td className="py-1.5 pr-3 text-fg">{label(v)}</td>
                      <td className="py-1.5 pr-3 text-fg-muted">{v.narration ?? ''}</td>
                      <td className="py-1.5 pr-3 text-right text-fg">{formatINR(total)}</td>
                      <td className="py-1.5 pr-3">
                        <div className="flex flex-wrap gap-1">
                          <Badge tone={s.tone} dot>{s.label}</Badge>
                          {v.pending_correction_id && <Badge tone="warning" dot>Correction waiting</Badge>}
                        </div>
                      </td>
                      <td className="py-1.5">
                        {canManage && v.status === 'posted' && (
                          <div className="flex flex-wrap justify-end gap-2">
                            {v.pending_correction_id ? (
                              <Button size="sm" variant="secondary" leftIcon={<Undo2 className="w-4 h-4" />} loading={busy === v.id} onClick={() => withdraw(v)}>Withdraw</Button>
                            ) : (
                              <>
                                <Button size="sm" variant="secondary" leftIcon={<Pencil className="w-4 h-4" />} disabled={busy === v.id} onClick={() => setEditing(v)}>Correct</Button>
                                <Button size="sm" variant="danger" leftIcon={<Trash2 className="w-4 h-4" />} disabled={busy === v.id} onClick={() => remove(v)}>Remove voucher</Button>
                              </>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {vouchers.length >= PAGE && <p className="pt-2 text-fg-muted">Showing the first {PAGE} vouchers. Use the search box to find others.</p>}
          </div>
        )}
      </CardBody>
      {editing && (
        <CorrectDialog voucher={editing} chart={chart} parties={parties} onClose={() => setEditing(null)}
          onSend={async (lines, reason) => {
            const err = await propose(editing.id, lines, reason, 'Sent to the committee for approval.');
            if (!err) setEditing(null);
            return err;
          }} />
      )}
    </Card>
  );
};

const CorrectDialog: React.FC<{
  voucher: Voucher; chart: Chart; parties: Parties; onClose: () => void; onSend: (lines: unknown[], reason: string) => Promise<string | null>;
}> = ({ voucher, chart, parties, onClose, onSend }) => {
  const ref = useRef<HTMLDialogElement>(null);
  const [lines, setLines] = useState<EditLine[]>(() => voucher.lines.map(toEdit));
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);

  const ledgers = useMemo(() => {
    const fixed = new Set(chart.groups.filter(g => g.system_key === 'fixed_assets').map(g => g.id));
    const byId = new Map(chart.groups.map(g => [g.id, g]));
    const inFixed = (id: string) => { for (let g = byId.get(id), i = 0; g && i < 50; g = g.parent_id ? byId.get(g.parent_id) : undefined, i++) if (fixed.has(g.id)) return true; return false; };
    return chart.ledgers.filter(l => l.is_active && !NOT_LEDGERS.has(l.code) && !inFixed(l.group_id));
  }, [chart]);

  const set = (i: number, patch: Partial<EditLine>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const problem = correctionProblem(lines.map(l => ({ amount: signedAmount(l) })));
  const ready = !problem && reason.trim() !== '' && lines.length > 0 && lines.every(l => l.target.slice(2) && Number(l.amount) > 0);

  const send = async () => {
    setSending(true);
    setServerError(null);
    const err = await onSend(lines.map(toWire), reason.trim());
    setSending(false);
    if (err) setServerError(err);
  };

  return (
    <dialog ref={ref} aria-label="Correct voucher" onCancel={e => { e.preventDefault(); if (!sending) onClose(); }}
      onClick={e => { if (e.target === ref.current && !sending) onClose(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-3xl rounded-2xl bg-surface text-fg p-0 shadow-pop backdrop:bg-fg/40">
      <div className="p-5 sm:p-6 space-y-4 text-xs">
        <div>
          <h2 className="text-base font-semibold">Correct {label(voucher)}</h2>
          <p className="text-fg-muted">{showDate(voucher.date)}{voucher.narration ? `: ${voucher.narration}` : ''}</p>
        </div>
        <div className="space-y-2">
          {lines.map((l, i) => (
            <div key={i} className="grid grid-cols-[1fr_5.5rem_7rem_auto] gap-2 items-center">
              <select aria-label="Ledger, flat or vendor" value={l.target} onChange={e => set(i, { target: e.target.value })} className={`${fieldClass} h-9 text-xs`}>
                {!l.target.slice(2) && <option value="L:">Choose…</option>}
                <optgroup label="Ledgers">
                  {l.target.startsWith('L:') && l.target.length > 2 && !ledgers.some(x => `L:${x.code}` === l.target) && (
                    <option value={l.target}>{voucher.lines[i]?.ledger_name ?? l.target.slice(2)} ({l.target.slice(2)})</option>
                  )}
                  {ledgers.map(x => <option key={x.code} value={`L:${x.code}`}>{x.name} ({x.code})</option>)}
                </optgroup>
                <optgroup label="Flats">{parties.flats.map(f => <option key={f.unit_id} value={`F:${f.unit_id}`}>Flat {f.name}{f.owner_name ? ` (${f.owner_name})` : ''}</option>)}</optgroup>
                <optgroup label="Vendors">{parties.vendors.map(v => <option key={v.vendor_id} value={`V:${v.vendor_id}`}>{v.name}</option>)}</optgroup>
              </select>
              <select aria-label="Debit or credit" value={l.side} onChange={e => set(i, { side: e.target.value as 'Dr' | 'Cr' })} className={`${fieldClass} h-9 text-xs`}>
                <option value="Dr">Debit</option>
                <option value="Cr">Credit</option>
              </select>
              <input aria-label="Amount" inputMode="decimal" value={l.amount} onChange={e => set(i, { amount: e.target.value })} className={`${fieldClass} h-9 text-xs text-right`} />
              <Button size="sm" variant="ghost" aria-label="Remove line" disabled={lines.length <= 1} onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}><Trash2 className="w-4 h-4" /></Button>
            </div>
          ))}
          <Button size="sm" variant="secondary" onClick={() => setLines(ls => [...ls, { target: 'L:', side: 'Dr', amount: '' }])}>Add line</Button>
        </div>
        {problem && <p className="text-danger" role="alert">{problem}</p>}
        {serverError && <p className="text-danger" role="alert">{serverError}</p>}
        <Field label="Reason" hint="If a ledger here was closed, activate it first, then correct.">
          <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} placeholder="Why is this voucher being corrected?" className={`${fieldClass} h-auto py-2`} />
        </Field>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="secondary" disabled={sending} onClick={onClose}>Cancel</Button>
          <Button loading={sending} disabled={!ready} onClick={send}>Send to the committee</Button>
        </div>
      </div>
    </dialog>
  );
};

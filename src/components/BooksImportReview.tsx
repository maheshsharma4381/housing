'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Check, FileSpreadsheet, Loader2, Undo2, X } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { formatINR } from '../lib/inr';
import { Banner } from './Banner';
import { Card, CardBody, CardHeader } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { confirmDialog, promptDialog, toast } from './ui/feedback';

interface ViewLine { code: string | null; ledger_name: string | null; unit_id: string | null; vendor_id: string | null; party_name: string | null; amount: number }
interface Correction {
  id: string; label: string; date: string; reason: string; prepared_by_name: string | null; old_lines: ViewLine[]; lines: ViewLine[];
}
interface ReviewState {
  status: string; id: string | null; as_of: string | null; fy_start: string | null; file_name: string | null;
  counts: { ledgers?: number; new_ledgers?: number; new_vendors?: number; assets?: number; vouchers?: number; lines?: number } | null;
  match: { can_submit: boolean; blocker: string | null; total_difference: number; rows: { status: string }[] } | null;
  totals: { flat_dues: number; flat_advances: number; vendor_payables: number; round_off: number } | null;
  submitted_by_name: string | null; submitted_at: string | null; decided_at: string | null;
  can_undo: boolean; undo_blocker: string | null; corrections: Correction[];
}

const showDate = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const num = (v: number | undefined) => (v ?? 0).toLocaleString('en-IN');
const lineName = (l: ViewLine) => l.party_name ? `${l.ledger_name ?? ''} · ${l.party_name}`.replace(/^ · /, '') : l.ledger_name ?? l.code ?? '';

const Lines: React.FC<{ title: string; lines: ViewLine[] }> = ({ title, lines }) => (
  <div className="space-y-1 min-w-0">
    <div className="font-semibold text-fg">{title}</div>
    {lines.map((l, i) => (
      <div key={i} className="flex justify-between gap-2">
        <span className="text-fg truncate">{lineName(l)}</span>
        <span className="text-fg whitespace-nowrap">{formatINR(Math.abs(l.amount))} {l.amount < 0 ? 'Cr' : 'Dr'}</span>
      </div>
    ))}
  </div>
);

/**
 * The committee's side of the books import (Approvals): the waiting import, the waiting corrections and, once
 * approved, the undo. Renders nothing when there is nothing for the committee.
 */
export const BooksImportReview: React.FC<{ societyId: string; canDecide: boolean; onDecided?: () => void }> = ({ societyId, canDecide, onDecided }) => {
  const [data, setData] = useState<ReviewState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data: d, error: err } = await supabase.rpc('books_import', { p_society_id: societyId });
    if (err) setError(err.message);
    else setData(d as ReviewState);
  }, [societyId]);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (key: string, fn: string, args: Record<string, unknown>, done: string) => {
    if (!supabase) return;
    setBusy(key);
    const { error: err } = await supabase.rpc(fn, args);
    setBusy(null);
    if (err) return void toast.error(err.message);
    toast.success(done);
    await load();
    onDecided?.();
  };

  const decideImport = async (approve: boolean) => {
    if (approve) {
      const ok = await confirmDialog({ title: 'Approve the imported books?', body: 'The old software\'s entries go into the books and flat-wise dues become bills the owners can pay.', confirmText: 'Approve' });
      if (!ok) return;
    }
    const note = approve ? null : await promptDialog({ title: 'Send the import back', label: 'What should the CA correct?', minLength: 1, multiline: true, confirmText: 'Send back' });
    if (!approve && note === null) return;
    await act('import', 'decide_books_import', { p_society_id: societyId, p_approve: approve, p_note: note }, approve ? 'Import approved.' : 'Sent back to the CA.');
  };

  const decideCorrection = async (c: Correction, approve: boolean) => {
    const note = approve ? null : await promptDialog({ title: `Reject the correction to ${c.label}`, label: 'Reason', minLength: 1, multiline: true, confirmText: 'Reject' });
    if (!approve && note === null) return;
    await act(c.id, 'decide_import_correction', { p_correction_id: c.id, p_approve: approve, p_note: note }, approve ? 'Correction approved.' : 'Correction rejected.');
  };

  const undo = async () => {
    const reason = await promptDialog({ title: 'Undo the import', label: 'Reason', minLength: 1, multiline: true, confirmText: 'Continue' });
    if (reason === null) return;
    const ok = await confirmDialog({ title: 'Undo the import?', tone: 'danger', confirmText: 'Undo import', body: 'This reverses every imported entry and cancels the opening dues bills' });
    if (!ok) return;
    await act('undo', 'undo_books_import', { p_society_id: societyId, p_reason: reason }, 'Import undone.');
  };

  if (error) return <Banner tone="error">{error}</Banner>;
  if (!data) return <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>;

  const waiting = data.status === 'submitted';
  const approved = data.status === 'approved';
  if (!waiting && !approved && data.corrections.length === 0) return null;
  const c = data.counts;
  const t = data.totals;

  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><FileSpreadsheet className="w-4 h-4 text-brand" /> Books import</span>} />
      <CardBody className="space-y-4 text-xs">
        {waiting && (
          <div className="space-y-3">
            <p className="text-fg-muted">
              Prepared by {data.submitted_by_name ?? 'your CA'}, submitted {showDate(data.submitted_at)}. Period {showDate(data.fy_start)} to {showDate(data.as_of)}.
            </p>
            <div className="flex flex-wrap gap-2">
              <Badge>{num(c?.vouchers)} vouchers</Badge>
              <Badge>{num(c?.lines)} lines</Badge>
              <Badge>{num(c?.ledgers)} ledgers ({num(c?.new_ledgers)} new)</Badge>
              <Badge>{num(c?.new_vendors)} new vendors</Badge>
              <Badge>{num(c?.assets)} assets</Badge>
              {data.match && <Badge tone={data.match.can_submit ? 'success' : 'danger'} dot>{data.match.can_submit ? 'Trial balance matches' : 'Trial balance does not match'}</Badge>}
            </div>
            {t && (
              <div className="grid gap-1 sm:grid-cols-2">
                <div className="flex justify-between"><span className="text-fg-muted">Flat dues</span><span className="text-fg">{formatINR(t.flat_dues)}</span></div>
                <div className="flex justify-between"><span className="text-fg-muted">Flat advances</span><span className="text-fg">{formatINR(t.flat_advances)}</span></div>
                <div className="flex justify-between"><span className="text-fg-muted">Vendor payables</span><span className="text-fg">{formatINR(t.vendor_payables)}</span></div>
                <div className="flex justify-between"><span className="text-fg-muted">Round-off</span><span className="text-fg">{formatINR(t.round_off)}</span></div>
              </div>
            )}
            {canDecide ? (
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" leftIcon={<Check className="w-4 h-4" />} loading={busy === 'import'} onClick={() => decideImport(true)}>Approve</Button>
                <Button variant="secondary" leftIcon={<Undo2 className="w-4 h-4" />} disabled={busy === 'import'} onClick={() => decideImport(false)}>Send back</Button>
              </div>
            ) : <p className="text-fg-subtle">A secretary, chairman or treasurer approves this.</p>}
          </div>
        )}

        {data.corrections.map(co => (
          <div key={co.id} className="rounded-xl border border-border p-3 space-y-2">
            <div className="font-semibold text-fg">Correction to {co.label} ({showDate(co.date)})</div>
            <p className="text-fg-muted">{co.prepared_by_name ?? 'The CA'}: {co.reason}</p>
            <div className="grid gap-4 md:grid-cols-2">
              <Lines title="Now" lines={co.old_lines} />
              <Lines title={co.lines.length === 0 ? 'Removed' : 'Corrected'} lines={co.lines} />
            </div>
            {canDecide && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" leftIcon={<Check className="w-4 h-4" />} loading={busy === co.id} onClick={() => decideCorrection(co, true)}>Approve</Button>
                <Button size="sm" variant="secondary" leftIcon={<X className="w-4 h-4" />} disabled={busy === co.id} onClick={() => decideCorrection(co, false)}>Reject</Button>
              </div>
            )}
          </div>
        ))}

        {approved && (
          <div className="space-y-2">
            <p className="text-success">Approved on {showDate(data.decided_at)}.</p>
            {canDecide && (
              <>
                <Button variant="danger" size="sm" leftIcon={<Undo2 className="w-4 h-4" />} disabled={!data.can_undo} loading={busy === 'undo'} onClick={undo}>Undo import</Button>
                {!data.can_undo && data.undo_blocker && <p className="text-fg-muted">{data.undo_blocker}</p>}
              </>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  );
};

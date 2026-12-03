'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { fmt, fyFor, fyLabel } from '../../lib/period';
import { todayIST } from '../../lib/payment-details';
import { lastEndedFyEnd, type Checklist } from '../../lib/year-close';
import { usePeriodOptional } from '../../context/PeriodContext';
import { Banner } from '../Banner';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { YearEndChecklist, istDay, openYearCloseFile } from './YearEndChecklist';
import { TdsReturns } from './TdsReturns';
import { AuditCompleteBox } from './AuditCompleteBox';

interface LockRow {
  fy_end: string; locked_at: string; auditor_name: string | null; audit_date: string | null; report_path: string | null; let_goes: unknown;
  self_approved: boolean;
}

/**
 * Audit & Year Close: the year-end checklist (with the Secretary's let-gos), the 26Q returns, Audit complete and the
 * locked years. The year is the one the working period ends in; without a period, the last year that has ended.
 */
export const YearClosePanel: React.FC<{
  societyId: string;
  portal: 'society' | 'professional';
  /** view-only: hides the keep-books actions (TDS returns, bank confirmation) only; let-go and Audit complete follow `can` */
  readOnly: boolean;
  onOpenTab(tab: string): void;
  /** whether this user can open a tab here (a CA grant lacks some): no go-to button when false */
  canOpen?(tab: string): boolean;
  /** the tab this panel is on: no go-to button pointing back at it */
  currentTab?: string;
  /** the society's plan has ended (054): every action goes (keep-books, let-go, Audit complete); reading stays */
  planEnded?: boolean;
}> = ({ societyId, portal, readOnly, onOpenTab, canOpen, currentTab, planEnded = false }) => {
  const periodState = usePeriodOptional();
  const today = todayIST();
  const lastEnded = lastEndedFyEnd(today);
  const periodFy = periodState ? fyFor(periodState.period.to).to : lastEnded;
  // "Show FY …": the last ended year, on this panel only (the period stays as it is); a new period starts afresh
  const [shown, setShown] = useState<{ periodFy: string; fyEnd: string } | null>(null);
  const fyEnd = shown && shown.periodFy === periodFy ? shown.fyEnd : periodFy;
  const [checklist, setChecklist] = useState<Checklist | null>(null);
  const [locks, setLocks] = useState<LockRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locksError, setLocksError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!supabase) return;
    const seq = ++loadSeq.current;
    const [cRes, lRes] = await Promise.all([
      supabase.rpc('year_end_checklist', { p_society_id: societyId, p_fy_end: fyEnd }),
      supabase.from('financial_year_locks').select('fy_end, locked_at, auditor_name, audit_date, report_path, let_goes, self_approved')
        .eq('society_id', societyId).order('fy_end', { ascending: false }),
    ]);
    if (seq !== loadSeq.current) return;
    setError(cRes.error ? cRes.error.message : null);
    setChecklist(cRes.error ? null : (cRes.data as Checklist));
    setLocksError(lRes.error ? lRes.error.message : null);
    setLocks(lRes.error ? null : ((lRes.data ?? []) as LockRow[]));
  }, [societyId, fyEnd]);

  useEffect(() => {
    setChecklist(null);
    load();
  }, [load]);

  const tdsHidden = !!checklist && checklist.items
    .filter(i => i.key === 'tds_deposit' || i.key === 'tds_returns').every(i => i.state === 'not_needed');

  return (
    <section className="space-y-4" aria-label="Audit & Year Close">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-fg">Audit &amp; Year Close</h2>
        <Badge tone="brand">{fyLabel(fyFor(fyEnd))}</Badge>
        {fyEnd >= today && fyEnd !== lastEnded && (
          <Button variant="ghost" size="md" onClick={() => setShown({ periodFy, fyEnd: lastEnded })}>Show {fyLabel(fyFor(lastEnded))}</Button>
        )}
        {fyEnd !== periodFy && (
          <Button variant="ghost" size="md" onClick={() => setShown(null)}>Back to {fyLabel(fyFor(periodFy))}</Button>
        )}
      </div>
      <Banner tone="error">{error}</Banner>
      {!checklist && !error && <p className="text-[13px] text-fg-muted">Loading…</p>}
      {checklist && (
        <>
          <YearEndChecklist societyId={societyId} checklist={checklist} portal={portal} readOnly={readOnly || planEnded} onOpenTab={onOpenTab}
            canOpen={canOpen} currentTab={currentTab} onChanged={load} planEnded={planEnded} />
          {!tdsHidden && <TdsReturns societyId={societyId} checklist={checklist} readOnly={readOnly || planEnded} onChanged={load} />}
          <AuditCompleteBox societyId={societyId} checklist={checklist} onChanged={load} planEnded={planEnded} />
        </>
      )}

      <Card>
        <CardHeader title="Locked years" />
        <CardBody className="text-[13px]">
          {locksError ? <Banner tone="error">{locksError}</Banner>
            : locks === null ? <p className="text-fg-muted">Loading…</p>
            : locks.length === 0 ? <p className="text-fg-muted">No year is locked yet.</p> : (
            <ul className="divide-y divide-border">
              {locks.map(l => {
                const letGos = Array.isArray(l.let_goes) ? l.let_goes.length : 0;
                return (
                  <li key={l.fy_end} className="py-2 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-fg flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5 text-fg-muted shrink-0" aria-hidden="true" />
                        <span>
                          {fyLabel(fyFor(l.fy_end))} locked on {istDay(l.locked_at)}
                          {l.auditor_name && <> · audited by {l.auditor_name}{l.audit_date ? ` on ${fmt(l.audit_date)}` : ''}</>}
                          {l.self_approved && <> · self-approved</>}
                        </span>
                      </div>
                      {letGos > 0 && <div className="text-xs text-warning">{letGos} {letGos === 1 ? 'item' : 'items'} let go</div>}
                    </div>
                    {l.report_path && (
                      <Button variant="ghost" size="md" onClick={() => openYearCloseFile(l.report_path!)}>Audit report</Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardBody>
      </Card>
    </section>
  );
};

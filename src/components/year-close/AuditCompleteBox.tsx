'use client';

import React, { useState } from 'react';
import { FileText } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { dayAfter, fmt, fyFor, fyLabel } from '../../lib/period';
import { todayIST } from '../../lib/payment-details';
import { deleteSocietyFile, uploadSocietyFile } from '../../lib/storage';
import { markBlock, type Checklist } from '../../lib/year-close';
import { Button } from '../ui/Button';
import { Card, CardBody, CardHeader } from '../ui/Card';
import { Field, fieldClass } from '../ui/Field';
import { confirmDialog, toast } from '../ui/feedback';
import { openYearCloseFile, runYearClose } from './YearEndChecklist';

const FILE_TYPES = 'application/pdf,image/jpeg,image/png,image/webp';

/**
 * Audit complete: the auditor (or, with no auditor in Sahvaas, the Secretary) records the audit with its report once
 * the checklist is clear; the committee then approves the lock. Whoever marked may withdraw it while it waits.
 */
export const AuditCompleteBox: React.FC<{ societyId: string; checklist: Checklist; onChanged(): void; planEnded?: boolean }> =
  ({ societyId, checklist: c, onChanged, planEnded = false }) => {
  const block = markBlock(c);
  const waiting = c.audit?.status === 'waiting' ? c.audit : null;
  const label = fyLabel(fyFor(c.fy_end));

  return (
    <Card>
      <CardHeader title="Audit complete" description={`Once the committee approves, ${label} is locked: nothing can be dated in it any more.`} />
      <CardBody className="space-y-3 text-[13px]">
        {waiting ? (
          <div className="space-y-2">
            <p className="text-warning font-medium">
              Waiting for the committee to approve the lock{waiting.proposal_number ? ` (${waiting.proposal_number})` : ''}
            </p>
            <p className="text-fg-muted">
              Audited by {waiting.auditor_name ?? '—'}{waiting.audit_date ? ` on ${fmt(waiting.audit_date)}` : ''}
              {waiting.marked_by ? ` · marked by ${waiting.marked_by}` : ''}
            </p>
            <div className="flex flex-wrap gap-2">
              {waiting.report_path && (
                <Button variant="secondary" size="md" leftIcon={<FileText className="w-4 h-4" aria-hidden="true" />} onClick={() => openYearCloseFile(waiting.report_path!)}>
                  Audit report
                </Button>
              )}
              {!planEnded && waiting.mine && c.can.self_approve_lock && waiting.proposal_id && (
                <ApproveLockButton proposalId={waiting.proposal_id} label={label} onChanged={onChanged} />
              )}
              {!planEnded && waiting.mine && <WithdrawButton auditId={waiting.id} onChanged={onChanged} />}
            </div>
            {!planEnded && waiting.mine && c.can.self_approve_lock && (
              <p className="text-xs text-fg-muted">You are the society&apos;s only committee member, so you approve the lock yourself. Approve it here or in Approvals.</p>
            )}
          </div>
        ) : block ? (
          <div className="space-y-1">
            <p className="text-fg-muted">{block}</p>
            {c.audit?.status === 'rejected' && !c.locked && (
              <p className="text-xs text-danger">The committee sent back the last Audit complete{c.audit.proposal_number ? ` (${c.audit.proposal_number})` : ''}.</p>
            )}
          </div>
        ) : planEnded ? (
          <p className="text-fg-muted">The audit can be marked complete once the society chooses a plan again.</p>
        ) : (
          <MarkForm societyId={societyId} checklist={c} onChanged={onChanged} />
        )}
      </CardBody>
    </Card>
  );
};

/** The society's only committee member (no auditor) approves the lock they marked (ruling Y1; recorded as self-approved). */
const ApproveLockButton: React.FC<{ proposalId: string; label: string; onChanged(): void }> = ({ proposalId, label, onChanged }) => {
  const [busy, setBusy] = useState(false);
  const approve = async () => {
    const ok = await confirmDialog({
      title: `Lock ${label}?`, body: 'Nothing can be dated in the year after this. It is recorded as self-approved.',
      confirmText: 'Approve and lock',
    });
    if (!ok) return;
    setBusy(true);
    const done = await runYearClose('decide_adjustment', { p_proposal_id: proposalId, p_approve: true, p_note: null });
    setBusy(false);
    if (done) {
      toast.success(`${label} is locked`);
      onChanged();
    }
  };
  return <Button size="md" loading={busy} onClick={approve}>Approve</Button>;
};

const WithdrawButton: React.FC<{ auditId: string; onChanged(): void }> = ({ auditId, onChanged }) => {
  const [busy, setBusy] = useState(false);
  const withdraw = async () => {
    const ok = await confirmDialog({
      title: 'Withdraw the Audit complete?', body: 'The committee no longer sees the lock. You can mark the audit complete again later.',
      confirmText: 'Withdraw', tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    const done = await runYearClose('withdraw_audit_complete', { p_audit_id: auditId });
    setBusy(false);
    if (done) {
      toast.success('Audit complete withdrawn');
      onChanged();
    }
  };
  return <Button variant="ghost" size="md" loading={busy} onClick={withdraw}>Withdraw</Button>;
};

const MarkForm: React.FC<{ societyId: string; checklist: Checklist; onChanged(): void }> = ({ societyId, checklist: c, onChanged }) => {
  const [name, setName] = useState(c.auditor?.name ?? '');
  const [date, setDate] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const today = todayIST();

  const mark = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    if (name.trim().length < 3 || !date || !file) {
      toast.error('Enter the auditor\'s name and the audit date, and attach the audit report.');
      return;
    }
    setBusy(true);
    let path: string;
    try {
      path = await uploadSocietyFile(societyId, 'audit', file);
    } catch (err) {
      setBusy(false);
      toast.error(err instanceof Error ? err.message : String(err));
      return;
    }
    const { data, error } = await supabase.rpc('mark_audit_complete', {
      p_society_id: societyId, p_fy_end: c.fy_end, p_auditor_name: name.trim(), p_audit_date: date, p_report_path: path,
    });
    setBusy(false);
    if (error) {
      await deleteSocietyFile(path); // not on record: don't leave it behind
      toast.error(error.message);
      return;
    }
    const number = (data as { proposal_number?: string } | null)?.proposal_number;
    toast.success(`Sent to the committee to approve the lock${number ? ` (${number})` : ''}`);
    onChanged();
  };

  return (
    <form onSubmit={mark} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Auditor's name">
          <input value={name} maxLength={120} onChange={e => setName(e.target.value)} className={`${fieldClass} [@media(pointer:coarse)]:h-11`} />
        </Field>
        <Field label="Audit date">
          <input type="date" value={date} min={dayAfter(c.fy_end)} max={today} onChange={e => setDate(e.target.value)} className={`${fieldClass} [@media(pointer:coarse)]:h-11`} />
        </Field>
      </div>
      <Field label="Audit report" hint="PDF or image, up to 10 MB">
        <input type="file" accept={FILE_TYPES} onChange={e => setFile(e.target.files?.[0] ?? null)}
          className="block w-full text-[13px] text-fg-muted file:mr-2 file:h-10 file:px-3 file:rounded-lg file:border file:border-border-strong file:bg-surface file:text-fg file:cursor-pointer" />
      </Field>
      <Button type="submit" size="md" loading={busy}>Mark audit complete</Button>
    </form>
  );
};

'use client';

import React, { useState } from 'react';
import { Paperclip } from 'lucide-react';
import { dayAfter, fmt } from '../../lib/period';
import { todayIST } from '../../lib/payment-details';
import { deleteSocietyFile, uploadSocietyFile } from '../../lib/storage';
import { quarterEnd, quarterLabel, unrecordedQuarterLine, type Checklist, type TdsReturn } from '../../lib/year-close';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { fieldClass } from '../ui/Field';
import { toast } from '../ui/feedback';
import { openYearCloseFile, runYearClose } from './YearEndChecklist';

const QUARTERS = [1, 2, 3, 4] as const;
const FILE_TYPES = 'application/pdf,image/jpeg,image/png,image/webp';

/** The year's four 26Q returns: filed on, acknowledgement number and the file; whoever keeps the books records them. */
export const TdsReturns: React.FC<{ societyId: string; checklist: Checklist; readOnly: boolean; onChanged(): void }> = ({ societyId, checklist: c, readOnly, onChanged }) => {
  const editable = c.can.keep_books && !readOnly && !c.locked;
  return (
    <Card>
      <CardHeader title="TDS returns (26Q)" description="One for each quarter in which TDS was deducted." />
      <ul className="divide-y divide-border text-[13px]">
        {QUARTERS.map(q => {
          const r = c.tds_returns.find(t => t.quarter === q) ?? null;
          return (
            <QuarterRow key={`${q}:${r?.id ?? ''}:${r?.filed_on ?? ''}:${r?.ack_number ?? ''}:${r?.file_path ?? ''}`}
              societyId={societyId} fyEnd={c.fy_end} quarter={q} saved={r} required={c.required_quarters ?? []} editable={editable} onChanged={onChanged} />
          );
        })}
      </ul>
    </Card>
  );
};

const QuarterRow: React.FC<{
  societyId: string; fyEnd: string; quarter: 1 | 2 | 3 | 4; saved: TdsReturn | null; required: number[]; editable: boolean; onChanged(): void;
}> = ({ societyId, fyEnd, quarter, saved, required, editable, onChanged }) => {
  const [filedOn, setFiledOn] = useState(saved?.filed_on ?? '');
  const [ack, setAck] = useState(saved?.ack_number ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const ends = quarterEnd(fyEnd, quarter);
  const today = todayIST();
  const ended = ends < today;
  const changed = !!file || filedOn !== (saved?.filed_on ?? '') || ack.trim() !== (saved?.ack_number ?? '');

  const save = async () => {
    if (!filedOn || !ack.trim()) {
      toast.error('Enter the filing date and the acknowledgement number.');
      return;
    }
    setBusy(true);
    let uploaded: string | null = null;
    try {
      if (file) uploaded = await uploadSocietyFile(societyId, 'tds-returns', file);
    } catch (err) {
      setBusy(false);
      toast.error(err instanceof Error ? err.message : String(err));
      return;
    }
    const ok = await runYearClose('save_tds_return', {
      p_society_id: societyId, p_fy_end: fyEnd, p_quarter: quarter, p_filed_on: filedOn, p_ack_number: ack.trim(),
      p_file_path: uploaded ?? saved?.file_path ?? null,
    });
    setBusy(false);
    if (!ok) {
      if (uploaded) await deleteSocietyFile(uploaded); // not on record: don't leave it behind
      return;
    }
    toast.success(`${quarterLabel(quarter)} return saved`);
    onChanged();
  };

  return (
    <li className="px-4 sm:px-5 py-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-fg">{quarterLabel(quarter)}</span>
        {saved ? (
          <span className="text-fg-muted">
            Filed on {fmt(saved.filed_on)} · Ack {saved.ack_number}{saved.recorded_by ? ` · recorded by ${saved.recorded_by}` : ''}
          </span>
        ) : (
          <span className={ended && required.includes(quarter) ? 'text-danger' : 'text-fg-muted'}>{unrecordedQuarterLine(fyEnd, quarter, required, today)}</span>
        )}
      </div>
      {saved?.file_path && (
        <Button variant="ghost" size="md" leftIcon={<Paperclip className="w-4 h-4" aria-hidden="true" />} onClick={() => openYearCloseFile(saved.file_path!)}>
          Return file
        </Button>
      )}
      {editable && ended && (
        <div className="grid grid-cols-1 sm:grid-cols-[10rem_12rem_1fr_auto] gap-2 items-end">
          <label className="block space-y-1">
            <span className="block text-xs font-medium text-fg-muted">Filed on</span>
            <input type="date" value={filedOn} min={dayAfter(ends)} max={today} onChange={e => setFiledOn(e.target.value)} className={`${fieldClass} [@media(pointer:coarse)]:h-11`} />
          </label>
          <label className="block space-y-1">
            <span className="block text-xs font-medium text-fg-muted">Acknowledgement number</span>
            <input value={ack} maxLength={20} onChange={e => setAck(e.target.value.replace(/\s+/g, ''))} className={`${fieldClass} font-mono [@media(pointer:coarse)]:h-11`} />
          </label>
          <label className="block space-y-1 min-w-0">
            <span className="block text-xs font-medium text-fg-muted">File <span className="font-normal text-fg-subtle">(optional, PDF or image)</span></span>
            <input type="file" accept={FILE_TYPES} onChange={e => setFile(e.target.files?.[0] ?? null)}
              className="block w-full text-[13px] text-fg-muted file:mr-2 file:h-10 file:px-3 file:rounded-lg file:border file:border-border-strong file:bg-surface file:text-fg file:cursor-pointer" />
          </label>
          <Button size="md" loading={busy} disabled={!changed} onClick={save}>Save</Button>
        </div>
      )}
    </li>
  );
};

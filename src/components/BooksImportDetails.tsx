'use client';

import React, { memo, useCallback, useMemo, useState } from 'react';
import { Save } from 'lucide-react';
import { formatINR } from '../lib/inr';
import {
  HEADS, NOT_A_FLAT, completeLedgers,
  type HeadKey, type LedgerAnswer, type LedgerDraft, type LedgerNeed, type LedgerRow, type MatchedFlat,
} from '../lib/books-import';
import { Card, CardBody, CardHeader } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { Field, fieldClass } from './ui/Field';

// 44px on phones, the usual 40px from sm up
const control = fieldClass.replace('h-10', 'h-11 sm:h-10');
const side = (v: number) => (v === 0 ? 'No opening' : `${formatINR(Math.abs(v))} ${v < 0 ? 'Cr' : 'Dr'}`);
const NEED_LABEL: Record<LedgerNeed, string> = {
  head: 'head', flat: 'flat', asset_type: 'asset type', put_to_use: 'put-to-use date', acc_dep: 'accumulated depreciation',
};

/**
 * Books import v2, "Complete the details": after the file parses and before it is saved, only the rows that need
 * something Sahvaas could not work out (an unknown group, a member without a flat, a fixed asset's details).
 * The rows listed stay put as they are completed; Save is enabled once nothing is missing. Members whose flat was
 * found in the name are listed too, to check: a wrong flat would put that ledger's dues on another flat.
 */
export const BooksImportDetails: React.FC<{
  drafts: LedgerDraft[];
  rows: number[]; // the Excel rows to list: those missing something when the file was read
  matched: MatchedFlat[]; // flats found in the names: pre-filled, changeable, not missing
  flats: string[];
  assetTypes: string[];
  asOf: string | null;
  busy: boolean;
  onSave: (ledgers: LedgerRow[]) => void;
  onCancel: () => void;
}> = ({ drafts, rows, matched, flats, assetTypes, asOf, busy, onSave, onCancel }) => {
  const [answers, setAnswers] = useState<Record<number, LedgerAnswer>>({});
  const result = useMemo(() => completeLedgers(drafts, answers), [drafts, answers]);
  const needs = useMemo(() => new Map(result.missing.map(m => [m.row, m.needs])), [result]);
  const listed = useMemo(() => {
    const byRow = new Map(drafts.map(d => [d.row, d]));
    return rows.map(r => byRow.get(r)).filter((d): d is LedgerDraft => !!d);
  }, [drafts, rows]);

  const answer = useCallback((row: number, change: LedgerAnswer) => {
    setAnswers(a => ({ ...a, [row]: { ...a[row], ...change } }));
  }, []);

  // the put-to-use date is on or before the day before the import's year starts
  const lastDay = asOf ? `${+asOf.slice(5, 7) >= 4 ? +asOf.slice(0, 4) : +asOf.slice(0, 4) - 1}-03-31` : undefined;
  // save_books_import's check: the accumulated depreciation row's credit equals the assets' total
  const fileAccDep = -result.ledgers.filter(l => l.head === 'acc_dep').reduce((s, l) => s + l.opening, 0);
  const enteredAccDep = result.ledgers.filter(l => l.head === 'fixed_asset').reduce((s, l) => s + l.acc_dep, 0);
  const left = result.missing.length;

  return (
    <Card>
      <CardHeader
        title="Complete the details"
        description={`Nothing is saved until every row is complete and you press Save. ${left > 0 ? `${left} left.` : 'All done.'}`}
      />
      <CardBody className="space-y-4">
        {listed.length > 0 && (
          <section className="space-y-1">
            <h3 className="font-semibold text-fg">Sahvaas could not work these out from the file ({listed.length})</h3>
            <ul className="divide-y divide-border">
              {listed.map(d => (
                <DetailRow key={d.row} draft={d} answer={answers[d.row]} needs={needs.get(d.row) ?? []} flats={flats}
                  assetTypes={assetTypes} lastDay={lastDay} onAnswer={answer} />
              ))}
            </ul>
          </section>
        )}
        {matched.length > 0 && (
          <section className="space-y-1">
            <h3 className="font-semibold text-fg">Matched flats — check them ({matched.length})</h3>
            <p className="text-fg-muted">Sahvaas found these flats in the ledger names. Each opening balance goes to the flat shown: change any that is wrong.</p>
            <ul className="divide-y divide-border">
              {matched.map(m => <MatchedRow key={m.row} match={m} chosen={answers[m.row]?.flat} flats={flats} onAnswer={answer} />)}
            </ul>
          </section>
        )}
        {(fileAccDep !== 0 || enteredAccDep !== 0) && (
          <p className={Math.round((fileAccDep - enteredAccDep) * 100) === 0 ? 'text-fg-muted' : 'text-warning'}>
            Accumulated depreciation: {formatINR(fileAccDep)} in the file, {formatINR(enteredAccDep)} entered on the assets.
            {Math.round((fileAccDep - enteredAccDep) * 100) !== 0 && ' These must be equal.'}
          </p>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button leftIcon={<Save className="w-4 h-4" />} loading={busy} disabled={left > 0} onClick={() => onSave(result.ledgers)}
            className="min-h-11 sm:min-h-0">Save import</Button>
          <Button variant="secondary" disabled={busy} onClick={onCancel} className="min-h-11 sm:min-h-0">Choose another file</Button>
        </div>
        {left > 0 && <p className="text-fg-muted">Complete {left} more {left === 1 ? 'row' : 'rows'} to save.</p>}
      </CardBody>
    </Card>
  );
};

const DetailRow = memo(function DetailRow({ draft: d, answer: a = {}, needs, flats, assetTypes, lastDay, onAnswer }: {
  draft: LedgerDraft;
  answer?: LedgerAnswer;
  needs: LedgerNeed[];
  flats: string[];
  assetTypes: string[];
  lastDay?: string;
  onAnswer: (row: number, change: LedgerAnswer) => void;
}) {
  const head: HeadKey | null = a.head || d.head;
  const set = (change: LedgerAnswer) => onAnswer(d.row, change);
  // a member whose name gives one flat needs no choice (a head picked here may make it one)
  const askFlat = head === 'member' && (d.flats.length !== 1 || !!a.flat);
  const choices = d.flats.length > 1 ? d.flats : [];

  return (
    <li className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-fg">{d.name}</span>
        <span className="text-fg-muted">{d.group ? `Group: ${d.group}` : 'No group'} · {side(d.opening)} · Row {d.row}</span>
        {needs.length === 0
          ? <Badge tone="success" dot>Done</Badge>
          : <Badge tone="warning" dot>Needs {needs.map(n => NEED_LABEL[n]).join(', ')}</Badge>}
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {!d.head && (
          <Field label="Head">
            <select value={a.head ?? ''} onChange={e => set({ head: (e.target.value || null) as HeadKey | null })} className={control}>
              <option value="">Choose the head</option>
              {HEADS.map(h => <option key={h.key} value={h.key}>{h.label}</option>)}
            </select>
          </Field>
        )}
        {head === 'member' && !askFlat && <p className="self-end pb-2 text-fg-muted">Flat {d.flats[0]}, from the name</p>}
        {askFlat && (
          <Field label="Flat">
            <select value={a.flat ?? ''} onChange={e => set({ flat: e.target.value || null })} className={control}>
              <option value="">Choose the flat</option>
              {choices.length > 0 && (
                <optgroup label="Found in the name">
                  {choices.map(f => <option key={`c${f}`} value={f}>Flat {f}</option>)}
                </optgroup>
              )}
              <optgroup label="All flats">
                {flats.map(f => <option key={f} value={f}>Flat {f}</option>)}
              </optgroup>
              <option value={NOT_A_FLAT}>Not a flat (keep as an ordinary ledger)</option>
            </select>
          </Field>
        )}
        {head === 'fixed_asset' && (
          <>
            <Field label="Asset type">
              <select value={a.asset_type ?? ''} onChange={e => set({ asset_type: e.target.value || null })} className={control}>
                <option value="">Choose the asset type</option>
                {assetTypes.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Put-to-use date" optional={d.opening === 0}>
              <input type="date" value={a.put_to_use ?? ''} max={lastDay} onChange={e => set({ put_to_use: e.target.value || null })} className={control} />
            </Field>
            <Field label="Accumulated depreciation" hint="0 if your books keep only the written-down value">
              <input type="number" inputMode="decimal" min={0} step="0.01" placeholder="0" value={a.acc_dep ?? ''}
                onChange={e => set({ acc_dep: e.target.value === '' ? null : Number(e.target.value) })} className={control} />
            </Field>
          </>
        )}
      </div>
    </li>
  );
});

const MatchedRow = memo(function MatchedRow({ match: m, chosen, flats, onAnswer }: {
  match: MatchedFlat;
  chosen?: string | null;
  flats: string[];
  onAnswer: (row: number, change: LedgerAnswer) => void;
}) {
  const value = chosen || m.flat;
  return (
    <li className="py-2 grid gap-2 sm:grid-cols-[1fr_16rem] sm:items-center">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-fg">{m.name}</span>
        <span className="text-fg-muted">{side(m.opening)} · Row {m.row}</span>
        {value !== m.flat && <Badge tone="info" dot>Changed</Badge>}
      </div>
      <select aria-label={`Flat for ${m.name}`} value={value} onChange={e => onAnswer(m.row, { flat: e.target.value })} className={control}>
        {flats.map(f => <option key={f} value={f}>Flat {f}</option>)}
        <option value={NOT_A_FLAT}>Not a flat (keep as an ordinary ledger)</option>
      </select>
    </li>
  );
});

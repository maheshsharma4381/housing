'use client';

import React, { memo, useCallback, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Save } from 'lucide-react';
import { formatINR } from '../lib/inr';
import {
  HEADS, NOT_A_FLAT, completeLedgers, importYearStart,
  type DetailAnswers, type HeadKey, type LedgerAnswer, type LedgerDraft, type LedgerRow,
} from '../lib/books-import';
import { Card, CardBody, CardHeader } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { Field, fieldClass } from './ui/Field';

// 44px on phones, the usual 40px from sm up
const control = fieldClass.replace('h-10', 'h-11 sm:h-10');
const side = (v: number) => (v === 0 ? 'No opening' : `${formatINR(Math.abs(v))} ${v < 0 ? 'Cr' : 'Dr'}`);
const headLabel = (k: HeadKey | null) => HEADS.find(h => h.key === k)?.label ?? '';

type SetAnswers = React.Dispatch<React.SetStateAction<DetailAnswers>>;

/**
 * Books import v2, "Complete the details": after the file parses and before it is saved. First how each group of
 * the file was read (a head per group, changeable; an unknown group must be given one), then the rows that take a
 * detail of their own (a member's flat, a fixed asset's type, date and accumulated depreciation), then the flats
 * found in member names to check: a wrong flat would put that ledger's dues on another flat. Rows named
 * "Flat <label>", as the template writes them, are folded away. Save is enabled once nothing is missing and the
 * totals the database checks agree. The answers live in the parent, so a re-uploaded file keeps them.
 */
export const BooksImportDetails: React.FC<{
  drafts: LedgerDraft[];
  flats: string[];
  assetTypes: string[];
  asOf: string | null;
  answers: DetailAnswers;
  setAnswers: SetAnswers;
  busy: boolean;
  onSave: (ledgers: LedgerRow[]) => void;
  onCancel: () => void;
}> = ({ drafts, flats, assetTypes, asOf, answers, setAnswers, busy, onSave, onCancel }) => {
  const [showExact, setShowExact] = useState(false);
  const c = useMemo(() => completeLedgers(drafts, answers, { asOf }), [drafts, answers, asOf]);
  const byRow = useMemo(() => new Map(drafts.map(d => [d.row, d])), [drafts]);
  const checkFlats = c.matched.filter(m => !m.exact);
  const exactFlats = c.matched.filter(m => m.exact);

  const pickHead = useCallback((groupKey: string, head: HeadKey | null) => {
    setAnswers(a => {
      const groups = { ...a.groups };
      if (head) groups[groupKey] = head;
      else delete groups[groupKey];
      return { ...a, groups };
    });
  }, [setAnswers]);
  const answer = useCallback((key: string, change: LedgerAnswer) => {
    setAnswers(a => ({ ...a, ledgers: { ...a.ledgers, [key]: { ...a.ledgers[key], ...change } } }));
  }, [setAnswers]);

  // the put-to-use date is before the import's year starts
  const yearStart = importYearStart(asOf);
  const lastDay = yearStart ? new Date(Date.parse(`${yearStart}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) : undefined;

  const status = c.missing > 0 ? `Complete ${c.missing} more to save.` : c.blocker ? 'Fix the accumulated depreciation to save.' : 'Everything is complete. Check it, then save.';
  const saveBar = (
    <div className="space-y-1.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button leftIcon={<Save className="w-4 h-4" />} loading={busy} disabled={!c.ready} onClick={() => onSave(c.ledgers)}
          className="min-h-11 sm:min-h-0">Save import</Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel} className="min-h-11 sm:min-h-0">Choose another file</Button>
      </div>
      <p className={c.ready ? 'text-fg-muted' : 'text-warning'}>{status}</p>
    </div>
  );

  return (
    <Card>
      <CardHeader title="Complete the details"
        description="Check how Sahvaas read the file and fill in what is missing. Nothing is saved until you press Save import." />
      <CardBody className="space-y-5">
        {saveBar}

        <section className="space-y-1">
          <h3 className="font-semibold text-fg">Groups read as ({c.groups.length})</h3>
          <p className="text-fg-muted">The head chosen for a group applies to every ledger in it.</p>
          <ul className="divide-y divide-border">
            {c.groups.map(g => (
              <GroupRow key={g.key} groupKey={g.key} label={g.group} count={g.count} auto={g.auto} head={g.head} onPick={pickHead} />
            ))}
          </ul>
        </section>

        {c.details.length > 0 && (
          <section className="space-y-1">
            <h3 className="font-semibold text-fg">Ledger details ({c.details.length})</h3>
            <ul className="divide-y divide-border">
              {c.details.map(d => (
                <DetailRow key={d.row} draft={byRow.get(d.row)!} head={d.head} answer={answers.ledgers[d.key]} why={d.why.join('\n')}
                  flats={flats} assetTypes={assetTypes} lastDay={lastDay} onAnswer={answer} />
              ))}
            </ul>
          </section>
        )}

        {checkFlats.length > 0 && (
          <section className="space-y-1">
            <h3 className="font-semibold text-fg">Matched flats — check them ({checkFlats.length})</h3>
            <p className="text-fg-muted">Sahvaas found these flats in the ledger names. Each opening balance goes to the flat shown: change any that is wrong.</p>
            <ul className="divide-y divide-border">
              {checkFlats.map(m => <MatchedRow key={m.row} draft={byRow.get(m.row)!} chosen={m.chosen} flats={flats} onAnswer={answer} />)}
            </ul>
          </section>
        )}

        {exactFlats.length > 0 && (
          <section className="space-y-1">
            <button type="button" onClick={() => setShowExact(v => !v)} aria-expanded={showExact}
              className="flex min-h-11 items-center gap-1.5 font-semibold text-fg cursor-pointer">
              {showExact ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              {exactFlats.length} {exactFlats.length === 1 ? 'flat' : 'flats'} matched by name — {showExact ? 'hide' : 'show'}
            </button>
            {showExact && (
              <ul className="divide-y divide-border">
                {exactFlats.map(m => <MatchedRow key={m.row} draft={byRow.get(m.row)!} chosen={m.chosen} flats={flats} onAnswer={answer} />)}
              </ul>
            )}
          </section>
        )}

        {(c.accDep.file !== 0 || c.accDep.entered !== 0) && (
          <p className={c.blocker ? 'text-warning' : 'text-fg-muted'}>
            {c.blocker ?? `Accumulated depreciation: ${formatINR(c.accDep.file)} in the file, the same entered on the assets.`}
          </p>
        )}

        {saveBar}
      </CardBody>
    </Card>
  );
};

const GroupRow = memo(function GroupRow({ groupKey, label, count, auto, head, onPick }: {
  groupKey: string;
  label: string | null;
  count: number;
  auto: HeadKey | null;
  head: HeadKey | null;
  onPick: (groupKey: string, head: HeadKey | null) => void;
}) {
  return (
    <li className="py-2 grid gap-2 sm:grid-cols-[1fr_16rem] sm:items-center">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-fg">{label ?? 'No group'}</span>
        <span className="text-fg-muted">{count} {count === 1 ? 'ledger' : 'ledgers'}</span>
        {!head && <Badge tone="warning" dot>Needs a head</Badge>}
        {head && auto && head !== auto && <Badge tone="info" dot>Changed from {headLabel(auto)}</Badge>}
      </div>
      <select aria-label={`Head for ${label ?? 'No group'}`} value={head ?? ''} className={control}
        onChange={e => onPick(groupKey, (e.target.value || null) as HeadKey | null)}>
        {!auto && <option value="">Choose the head</option>}
        {HEADS.map(h => <option key={h.key} value={h.key}>{h.label}</option>)}
      </select>
    </li>
  );
});

const DetailRow = memo(function DetailRow({ draft: d, head, answer, why, flats, assetTypes, lastDay, onAnswer }: {
  draft: LedgerDraft;
  head: 'member' | 'fixed_asset';
  answer?: LedgerAnswer;
  why: string; // one line per need, empty when complete
  flats: string[];
  assetTypes: string[];
  lastDay?: string;
  onAnswer: (key: string, change: LedgerAnswer) => void;
}) {
  const a = answer ?? {};
  const set = (change: LedgerAnswer) => onAnswer(d.key, change);
  const choices = d.flats.length > 1 ? d.flats : [];

  return (
    <li className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-fg">{d.name}</span>
        <span className="text-fg-muted">{d.group ?? 'No group'} · {side(d.opening)} · Row {d.row}</span>
        {why ? <Badge tone="warning" dot>Needs a detail</Badge> : <Badge tone="success" dot>Done</Badge>}
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {head === 'member' && (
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
      {why && <p className="whitespace-pre-line text-warning">{why}</p>}
    </li>
  );
});

// props are the parse's own draft and plain values, so a row re-renders only when its own flat changes
const MatchedRow = memo(function MatchedRow({ draft: m, chosen, flats, onAnswer }: {
  draft: LedgerDraft;
  chosen: string;
  flats: string[];
  onAnswer: (key: string, change: LedgerAnswer) => void;
}) {
  return (
    <li className="py-2 grid gap-2 sm:grid-cols-[1fr_16rem] sm:items-center">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-fg">{m.name}</span>
        <span className="text-fg-muted">{side(m.opening)} · Row {m.row}</span>
        {chosen !== m.flats[0] && <Badge tone="info" dot>Changed</Badge>}
      </div>
      <select aria-label={`Flat for ${m.name}`} value={chosen} onChange={e => onAnswer(m.key, { flat: e.target.value })} className={control}>
        {flats.map(f => <option key={f} value={f}>Flat {f}</option>)}
        <option value={NOT_A_FLAT}>Not a flat (keep as an ordinary ledger)</option>
      </select>
    </li>
  );
});

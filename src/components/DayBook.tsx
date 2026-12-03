'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { formatINR } from '../lib/inr';
import { periodDates } from '../lib/period';
import { dayBookRow, isPriorPeriod, dayBookTotals, sortDayBook, VOUCHER_TYPES, type JournalRow, type VoucherType } from '../lib/day-book';

const PAGE_SIZE = 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const CHIP: Record<VoucherType, string> = {
  Bill: 'bg-brand-soft text-brand-ink',
  Receipt: 'bg-success-soft text-success',
  Purchase: 'bg-warning-soft text-warning',
  Payment: 'bg-surface-muted text-fg-muted',
  Depreciation: 'bg-surface-muted text-fg-muted',
  Opening: 'bg-surface-muted text-fg-muted',
  Journal: 'bg-surface-muted text-fg-muted',
};

const n = (v: unknown) => Number(v) || 0;

/** The Day Book: one line per entry, oldest first; a click opens its Dr / Cr lines. */
export const DayBook: React.FC<{ journal: JournalRow[]; from: string; to: string }> = ({ journal, from, to }) => {
  const [type, setType] = useState<VoucherType | ''>('');
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const crossYear = from.slice(0, 4) !== to.slice(0, 4);
  const day = (d: string) => `${d.slice(8, 10)} ${MONTHS[Number(d.slice(5, 7)) - 1] ?? ''}${crossYear ? ` ${d.slice(0, 4)}` : ''}`;

  const entries = useMemo(() => {
    const byId = new Map(journal.map(j => [j.id, j]));
    return sortDayBook(journal.map(dayBookRow)).map(row => ({ j: byId.get(row.id)!, row, adjustment: byId.get(row.id)!.reference_event_type === 'adjustment.approved', prior: isPriorPeriod(byId.get(row.id)!.reference_event_type) }));
  }, [journal]);
  const filtered = useMemo(() => (type ? entries.filter(e => e.row.type === type) : entries), [entries, type]);
  const totals = useMemo(() => dayBookTotals(filtered.map(e => e.row)), [filtered]);

  useEffect(() => { setPage(0); setOpen(null); }, [type, from, to, journal]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const cur = Math.min(page, pages - 1);
  const shown = filtered.slice(cur * PAGE_SIZE, (cur + 1) * PAGE_SIZE);
  const money = (v: number) => (v ? formatINR(v) : '');

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <div className="text-xl font-semibold text-fg">Day Book</div>
          <div className="text-fg-muted">{periodDates({ from, to })} · {filtered.length} {filtered.length === 1 ? 'entry' : 'entries'}</div>
        </div>
        <select value={type} onChange={e => setType(e.target.value as VoucherType | '')} aria-label="Type"
          className="h-9 bg-surface border border-border-strong rounded-lg px-2 text-fg outline-none focus:border-brand print:hidden">
          <option value="">All types</option>
          {VOUCHER_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>

      <div className="rounded-xl bg-surface border border-border overflow-x-auto">
        <table className="w-full text-left min-w-[640px]">
          <thead className="bg-canvas text-fg-muted">
            <tr><th className="p-2.5">Date</th><th className="p-2.5">Particulars</th><th className="p-2.5">Type</th><th className="p-2.5">No.</th><th className="p-2.5 text-right">Debit</th><th className="p-2.5 text-right">Credit</th></tr>
          </thead>
          <tbody className="divide-y divide-border text-fg">
            {shown.length === 0 && <tr><td colSpan={6} className="p-4 text-fg-muted">No entries in this period.</td></tr>}
            {shown.map(({ j, row, adjustment, prior }) => {
              const isOpen = open === row.id;
              const toggle = () => setOpen(isOpen ? null : row.id);
              return (
                <React.Fragment key={row.id}>
                  <tr onClick={toggle}
                    className={`cursor-pointer hover:bg-surface-muted/50 ${isOpen ? 'bg-brand-soft' : ''}`}>
                    <td className="p-0 whitespace-nowrap">
                      <button type="button" aria-expanded={isOpen} onClick={e => { e.stopPropagation(); toggle(); }}
                        className="w-full min-h-11 md:min-h-10 px-2.5 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-brand">{day(row.date)}</button>
                    </td>
                    <td className="p-2.5 h-11 md:h-10">
                      {row.particulars}
                      {adjustment && <span className="ml-2 px-2 py-0.5 rounded-full text-xs font-semibold bg-brand-soft text-brand-ink whitespace-nowrap">CA adjustment</span>}
                      {prior && <span className="ml-2 px-2 py-0.5 rounded-full text-xs font-semibold bg-brand-soft text-brand-ink whitespace-nowrap">Prior period</span>}
                    </td>
                    <td className="p-2.5"><span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${CHIP[row.type]}`}>{row.type}</span></td>
                    <td className="p-2.5 font-mono text-fg-subtle whitespace-nowrap">{row.number}</td>
                    <td className="p-2.5 text-right whitespace-nowrap">{money(row.debit)}</td>
                    <td className="p-2.5 text-right whitespace-nowrap">{money(row.credit)}</td>
                  </tr>
                  {isOpen && (
                    <tr className="bg-brand-soft">
                      <td />
                      <td colSpan={5} className="px-2.5 pb-2.5">
                        <table className="w-full">
                          <tbody className="text-fg-muted">
                            {[...j.ledger_entries].sort((a, b) => n(b.amount) - n(a.amount)).map((l, i) => (
                              <tr key={l.id ?? i}>
                                <td className={`py-0.5 ${n(l.amount) < 0 ? 'pl-6' : ''}`}>{n(l.amount) > 0 ? 'Dr' : 'Cr'} {l.accounts?.name ?? 'Account'}</td>
                                <td className="py-0.5 text-right w-28">{n(l.amount) > 0 ? formatINR(l.amount) : ''}</td>
                                <td className="py-0.5 text-right w-28">{n(l.amount) < 0 ? formatINR(-n(l.amount)) : ''}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
          <tfoot className="border-t border-border-strong font-semibold text-fg">
            <tr><td className="p-2.5" colSpan={4}>Total</td><td className="p-2.5 text-right">{formatINR(totals.debit)}</td><td className="p-2.5 text-right">{formatINR(totals.credit)}</td></tr>
          </tfoot>
        </table>
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 print:hidden">
          <button onClick={() => setPage(Math.max(0, cur - 1))} disabled={cur === 0}
            className="h-9 px-3 rounded-lg bg-surface border border-border-strong text-fg cursor-pointer disabled:opacity-40 disabled:cursor-default">Previous</button>
          <span className="text-fg-muted">Page {cur + 1} of {pages}</span>
          <button onClick={() => setPage(Math.min(pages - 1, cur + 1))} disabled={cur >= pages - 1}
            className="h-9 px-3 rounded-lg bg-surface border border-border-strong text-fg cursor-pointer disabled:opacity-40 disabled:cursor-default">Next</button>
        </div>
      )}
    </div>
  );
};

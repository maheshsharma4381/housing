import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronDown } from 'lucide-react';
import { usePeriodOptional } from '../context/PeriodContext';
import { periodLabel, type YearStatus } from '../lib/period';
import { cn } from './ui/cn';

const TAGS: Record<YearStatus, { text: string; cls: string }> = {
  current: { text: 'Current', cls: 'bg-brand-soft text-brand-ink' },
  open: { text: 'Open', cls: 'bg-warning-soft text-warning' },
  locked: { text: 'Locked', cls: 'bg-surface-muted text-fg-muted' },
  imported: { text: 'Imported', cls: 'bg-surface-muted text-fg-muted' },
};

/** The working period: a calendar button that opens the year list and custom dates. Renders nothing outside a provider. */
export const PeriodButton: React.FC<{ compact?: boolean; className?: string }> = ({ compact, className }) => {
  const ctx = usePeriodOptional();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  const menuId = useId();

  // keep the popover inside the screen: on a narrow phone slide it left or right by what sticks out
  useLayoutEffect(() => {
    if (!open || !menu.current) { setShift(0); return; }
    const r = menu.current.getBoundingClientRect();
    const base = r.left - shift;
    const w = r.width;
    const vw = document.documentElement.clientWidth;
    const maxLeft = vw - 16 - w;
    setShift(base > maxLeft ? Math.max(maxLeft, 16) - base : base < 16 ? 16 - base : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!ctx) return null;
  const { period, years, setPeriod } = ctx;

  const toggle = () => {
    if (!open) { setFrom(period.from); setTo(period.to); }
    setOpen(o => !o);
  };
  const choose = (p: { from: string; to: string }) => { setPeriod({ from: p.from, to: p.to }); setOpen(false); btn.current?.focus(); };
  const bad = !from || !to || from > to;

  return (
    <div ref={wrap} className={cn('relative print:hidden', className)}>
      <button ref={btn} type="button" onClick={toggle} aria-expanded={open} aria-haspopup="true" aria-controls={open ? menuId : undefined}
        aria-label={`Period: ${periodLabel(period)}`}
        className={cn('inline-flex items-center gap-2 rounded-lg border border-border-strong bg-surface text-fg font-semibold shadow-card hover:bg-surface-muted cursor-pointer whitespace-nowrap',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
          compact ? 'relative h-8 px-2 text-xs gap-1 before:absolute before:-inset-y-1.5 before:inset-x-0 before:content-[""] md:before:hidden' : 'relative h-9 px-3 text-[13px] before:absolute before:-inset-y-1 before:inset-x-0 before:content-[""] md:before:hidden')}>
        <CalendarDays className={compact ? 'w-3.5 h-3.5' : 'w-4 h-4'} aria-hidden="true" />
        {periodLabel(period)}
        <ChevronDown className="w-3.5 h-3.5 text-fg-subtle" aria-hidden="true" />
      </button>
      {open && (
        <div id={menuId} ref={menu} role="group" aria-label="Choose period" style={shift ? { transform: `translateX(${shift}px)` } : undefined}
          className="left-0 md:left-auto md:right-0 absolute top-full mt-1 z-40 w-[min(18rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-surface shadow-pop p-1.5">
          <div className="px-2.5 pt-1.5 pb-1 text-xs text-fg-subtle">Financial year</div>
          <div className="max-h-60 overflow-y-auto">
            {years.map(y => {
              const on = period.from === y.from && period.to === y.to;
              return (
                <button key={y.label} type="button" onClick={() => choose(y)} aria-current={on ? 'true' : undefined}
                  className={cn('w-full min-h-11 md:min-h-9 flex items-center justify-between gap-2 px-2.5 rounded-lg text-sm text-left cursor-pointer hover:bg-surface-muted',
                    on && 'bg-brand-soft text-brand-ink font-semibold')}>
                  <span>{y.label}</span>
                  <span className={cn('px-2 py-0.5 rounded-lg text-xs font-medium', TAGS[y.status].cls)}>{TAGS[y.status].text}</span>
                </button>
              );
            })}
          </div>
          <div className="my-1.5 border-t border-border" />
          <div className="px-2.5 pb-1 text-xs text-fg-subtle">Custom dates</div>
          <div className="flex gap-1.5 px-1.5 pb-1.5">
            <input type="date" aria-label="From date" value={from} onChange={e => setFrom(e.target.value)}
              className="min-w-0 flex-1 h-11 md:h-9 px-2 rounded-lg border border-border-strong bg-surface text-sm" />
            <input type="date" aria-label="To date" value={to} onChange={e => setTo(e.target.value)}
              className="min-w-0 flex-1 h-11 md:h-9 px-2 rounded-lg border border-border-strong bg-surface text-sm" />
          </div>
          <div className="px-1.5 pb-1">
            <button type="button" disabled={bad} onClick={() => choose({ from, to })}
              className="w-full h-11 md:h-9 rounded-lg bg-brand-strong text-on-brand text-sm font-semibold hover:bg-brand-hover cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

import React from 'react';
import { AlertCircle, Lock } from 'lucide-react';
import { usePeriodOptional } from '../context/PeriodContext';
import { fyFor, fyLabel, isWholeFy, periodDates, periodLabel } from '../lib/period';
import { todayIST } from '../lib/payment-details';
import { cn } from './ui/cn';

/** A strip under the top bar when the period is not the current year: yellow for "open", grey for locked / imported. */
export const PeriodStrip: React.FC = () => {
  const ctx = usePeriodOptional();
  if (!ctx || ctx.status === 'current') return null;
  const { period, status, readOnly, setPeriod } = ctx;
  const label = periodLabel(period);

  if (readOnly || status === 'locked' || status === 'imported') {
    const why = status === 'imported' ? 'is before your imported books' : 'is locked';
    return (
      <div role="status" className="mb-4 flex items-center gap-2.5 rounded-xl border border-border bg-surface-muted text-fg-muted p-3 text-[13px] print:hidden">
        <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
        <div className="flex-1 min-w-0"><strong>{label} {why}.</strong> You can view and download, not change.</div>
      </div>
    );
  }

  const cur = fyFor(todayIST());
  return (
    <div role="status" className={cn('mb-4 flex items-center gap-2.5 rounded-xl border border-warning/20 bg-warning-soft text-warning p-3 text-[13px] print:hidden')}>
      <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        You&apos;re working in <strong>{isWholeFy(period) ? fyLabel(period) : label}</strong>. New entries will be dated in {isWholeFy(period) ? 'that year' : 'that period'}.
      </div>
      <button type="button" onClick={() => setPeriod(cur)} className="font-semibold underline cursor-pointer whitespace-nowrap min-h-8">
        Back to {fyLabel(cur)}
      </button>
    </div>
  );
};

/** The period's dates in a muted line, then the strip: shown once at the top of a money screen. */
export const PeriodLine: React.FC = () => {
  const ctx = usePeriodOptional();
  if (!ctx) return null;
  return (
    <>
      <p className="mb-2 text-[13px] text-fg-muted print:hidden">{periodDates(ctx.period)}</p>
      <PeriodStrip />
    </>
  );
};

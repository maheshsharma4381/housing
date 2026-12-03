'use client';

import React, { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { fmt } from '../../lib/period';
import { todayIST } from '../../lib/payment-details';
import { openSocietyFile } from '../../lib/storage';
import { ITEM_LABELS, STATE_LABELS, itemGoTo, openLine, type Checklist, type ChecklistItem, type ItemState } from '../../lib/year-close';
import { Badge, type BadgeTone } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { confirmDialog, promptDialog, toast } from '../ui/feedback';

/** The IST day of a timestamp, as "12 Sep 2026". */
export const istDay = (ts: string) => fmt(todayIST(new Date(ts)));

/** Open a year-close file (audit report, TDS return), with the error as a toast. */
export async function openYearCloseFile(path: string) {
  try {
    await openSocietyFile(path);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

/** Run a year-close RPC; true when it went through, otherwise the error is shown as a toast. */
export async function runYearClose(fn: string, args: Record<string, unknown>): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase.rpc(fn, args);
  if (error) {
    toast.error(error.message);
    return false;
  }
  return true;
}

const STATE_TONE: Record<ItemState, BadgeTone> = { done: 'success', open: 'danger', not_needed: 'neutral', let_go: 'warning' };

const TAB_LABEL: Record<string, string> = {
  payments: 'Payments', bank: 'Bank Reconciliation', assets: 'Fixed Assets', expenses: 'Expenses',
  approvals: 'Approvals', adjustments: 'Adjustments',
};

/** The seven year-end items with their state; the Secretary lets an Open item go (with a reason) or withdraws it. */
export const YearEndChecklist: React.FC<{
  societyId: string;
  checklist: Checklist;
  portal: 'society' | 'professional';
  readOnly: boolean;
  onOpenTab(tab: string): void;
  /** whether this user can open a tab here (a CA grant lacks some); no go-to button when false */
  canOpen?(tab: string): boolean;
  /** the tab this screen is on: no go-to button pointing back at it */
  currentTab?: string;
  onChanged(): void;
  /** the society's plan has ended (054): no let-go or withdraw */
  planEnded?: boolean;
}> = ({ societyId, checklist: c, portal, readOnly, onOpenTab, canOpen, currentTab, onChanged, planEnded = false }) => {
  const [busy, setBusy] = useState<string | null>(null);
  const canLetGo = c.can.let_go && !c.locked && !planEnded;
  const canConfirmBank = c.can.keep_books && !readOnly && !c.locked;

  const act = async (key: string, fn: string, args: Record<string, unknown>, done: string) => {
    setBusy(key);
    const ok = await runYearClose(fn, args);
    setBusy(null);
    if (ok) {
      toast.success(done);
      onChanged();
    }
  };

  const letGo = async (item: ChecklistItem) => {
    const reason = await promptDialog({
      title: `Let go: ${ITEM_LABELS[item.key]}`,
      body: 'The year can then be audited and locked with this item open. The reason stays on record with the lock.',
      label: 'Reason', placeholder: 'Why can this go? (at least 10 characters)', minLength: 10, multiline: true, confirmText: 'Let go',
    });
    if (reason === null) return;
    await act(item.key, 'let_go_year_end_item', { p_society_id: societyId, p_fy_end: c.fy_end, p_item: item.key, p_reason: reason.trim() },
      `${ITEM_LABELS[item.key]} let go`);
  };

  const withdraw = async (item: ChecklistItem) => {
    if (!item.let_go) return;
    const ok = await confirmDialog({ title: `Withdraw the let-go of ${ITEM_LABELS[item.key]}?`, body: 'The item is Open again until it is done or let go.', confirmText: 'Withdraw', tone: 'danger' });
    if (!ok) return;
    await act(item.key, 'withdraw_let_go', { p_let_go_id: item.let_go.id }, 'Let-go withdrawn');
  };

  return (
    <Card>
      <CardHeader title="Year-end checklist" description="Everything here is Done, Not needed or Let go before the audit can be marked complete." />
      <ul className="divide-y divide-border text-[13px]">
        {c.items.map(item => {
          const tab = itemGoTo(item.key, portal, { canOpen, currentTab });
          const pending = item.state === 'open' || item.state === 'let_go';
          const bankManual = item.key === 'bank' && !c.bank.statement_match;
          return (
            <li key={item.key} className="px-4 sm:px-5 py-3 flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-fg">{ITEM_LABELS[item.key]}</span>
                  <Badge tone={STATE_TONE[item.state]} dot>{STATE_LABELS[item.state]}</Badge>
                </div>
                {item.state === 'open' && <div className="text-danger">{openLine(item, c.fy_end)}</div>}
                {item.state === 'open' && item.let_go && (
                  <div className="text-xs text-fg-muted">Let go earlier by {item.let_go.by ?? 'the Secretary'} on {istDay(item.let_go.at)}; it has grown since.</div>
                )}
                {item.state === 'let_go' && item.let_go && (
                  <div className="text-xs text-fg-muted">
                    <span className="text-fg">“{item.let_go.reason}”</span> — {item.let_go.by ?? 'the Secretary'}, {istDay(item.let_go.at)}
                  </div>
                )}
                {bankManual && item.state === 'done' && c.bank.confirmed_at && (
                  <div className="text-xs text-fg-muted">Confirmed by {c.bank.confirmed_by ?? 'someone who keeps the books'} on {istDay(c.bank.confirmed_at)}</div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {pending && tab && (
                  <Button variant="ghost" size="md" rightIcon={<ArrowRight className="w-4 h-4" aria-hidden="true" />} onClick={() => onOpenTab(tab)}>
                    {TAB_LABEL[tab] ?? tab}
                  </Button>
                )}
                {bankManual && canConfirmBank && item.state !== 'done' && (
                  <Button variant="secondary" size="md" loading={busy === 'bank-on'}
                    onClick={() => act('bank-on', 'set_bank_reconciled', { p_society_id: societyId, p_fy_end: c.fy_end, p_on: true }, 'Bank marked as reconciled')}>
                    Bank reconciled outside Sahvaas
                  </Button>
                )}
                {bankManual && canConfirmBank && item.state === 'done' && (
                  <Button variant="ghost" size="md" loading={busy === 'bank-off'}
                    onClick={() => act('bank-off', 'set_bank_reconciled', { p_society_id: societyId, p_fy_end: c.fy_end, p_on: false }, 'Bank confirmation taken back')}>
                    Undo
                  </Button>
                )}
                {canLetGo && c.ended && item.state === 'open' && (
                  <Button variant="secondary" size="md" loading={busy === item.key} onClick={() => letGo(item)}>Let go</Button>
                )}
                {canLetGo && item.state === 'let_go' && (
                  <Button variant="ghost" size="md" loading={busy === item.key} onClick={() => withdraw(item)}>Withdraw</Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
};

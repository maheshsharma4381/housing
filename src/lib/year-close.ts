// Year close (Audit & Year Close): the year-end checklist's words, quarters and the prior period split.
// Pure helpers, no React and no supabase. Shapes follow year_end_checklist() in migration 053.
import { formatINR } from './inr.ts';
import { fmt, fyFor, fyLabel } from './period.ts';

export type ItemKey = 'payments' | 'bank' | 'depreciation' | 'tds_deposit' | 'tds_returns' | 'vendor_bills' | 'decisions';
export type ItemState = 'done' | 'open' | 'not_needed' | 'let_go';

export interface LetGo { id: string; reason: string; by: string | null; at: string; count: number | null; amount: number | string | null }
export interface ChecklistItem { key: ItemKey; state: ItemState; count: number | null; amount: number | string | null; let_go: LetGo | null }
export interface TdsReturn { id: string; quarter: number; filed_on: string; ack_number: string; file_path: string | null; recorded_by: string | null }
export interface AuditMark {
  id: string; status: 'waiting' | 'locked' | 'rejected' | 'withdrawn'; auditor_name: string | null; audit_date: string | null;
  report_path: string | null; marked_by: string | null; marked_as: string | null; marked_at: string;
  proposal_id: string | null; proposal_number: string | null; mine: boolean;
}
export interface YearLock {
  locked_at: string; auditor_name: string | null; audit_date: string | null; report_path: string | null; let_goes: unknown;
  /** approved by whoever marked (a society's only committee member) */
  self_approved: boolean;
}
export interface Checklist {
  fy_end: string; ended: boolean; locked: boolean; clear: boolean;
  items: ChecklistItem[];
  bank: { statement_match: boolean; lines: number; confirmed_by: string | null; confirmed_at: string | null };
  tds_returns: TdsReturn[];
  /** the quarters in which TDS was deducted: only these need a 26Q */
  required_quarters: number[];
  auditor: { name: string | null } | null;
  audit: AuditMark | null;
  lock: YearLock | null;
  /** a lock proposed before Audit complete (053) still waiting */
  legacy_lock: { id: string; proposal_number: string } | null;
  /** self_approve_lock: the society's only committee member, no auditor, approves their own lock (ruling Y1) */
  can: { keep_books: boolean; let_go: boolean; mark: boolean; self_approve_lock: boolean };
}

export const ITEM_LABELS: Record<ItemKey, string> = {
  payments: 'Payments verified', bank: 'Bank reconciled', depreciation: 'Depreciation posted', tds_deposit: 'TDS deposited',
  tds_returns: 'TDS returns filed', vendor_bills: 'No vendor bill stuck', decisions: 'No decision pending',
};
export const STATE_LABELS: Record<ItemState, string> = { done: 'Done', open: 'Open', not_needed: 'Not needed', let_go: 'Let go' };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What is left on an Open item, in one line. */
export function openLine(item: ChecklistItem, fyEnd: string): string {
  const n = Number(item.count ?? 0);
  switch (item.key) {
    case 'payments': return `${plural(n, 'payment', 'payments')} to verify`;
    case 'bank': return n > 0 ? `${plural(n, 'bank line', 'bank lines')} not matched` : 'Confirm the bank is reconciled';
    case 'depreciation': return `Depreciation for ${fyLabel(fyFor(fyEnd))} not posted`;
    case 'tds_deposit': return `${formatINR(item.amount)} still in TDS payable`;
    // only the quarters in which TDS was deducted need a return, so no fixed "of 4"
    case 'tds_returns': return `${plural(n, 'return', 'returns')} not recorded`;
    case 'vendor_bills': return `${plural(n, 'vendor bill', 'vendor bills')} not settled`;
    case 'decisions': return `${n} waiting for a decision`;
  }
}

/** The tab where an item is dealt with; null when it is on the same screen. */
export function itemTab(key: ItemKey, portal: 'society' | 'professional'): string | null {
  switch (key) {
    case 'payments': return 'payments';
    case 'bank': return 'bank';
    case 'depreciation': return 'assets';
    case 'tds_deposit': case 'vendor_bills': return 'expenses';
    case 'decisions': return portal === 'society' ? 'approvals' : 'adjustments';
    case 'tds_returns': return null;
  }
}

/** A tab's go-to button: the item's tab, unless that tab cannot be opened here or is the one already open. */
export function itemGoTo(key: ItemKey, portal: 'society' | 'professional',
  opts: { canOpen?: (tab: string) => boolean; currentTab?: string } = {}): string | null {
  const tab = itemTab(key, portal);
  if (!tab || tab === opts.currentTab || (opts.canOpen && !opts.canOpen(tab))) return null;
  return tab;
}

export const LEGACY_LOCK_LINE = 'A lock proposed earlier is waiting — the committee should reject it, then mark the audit complete.';

/** Why Audit complete cannot be marked right now (the first reason), or null when it can. */
export function markBlock(c: Checklist): string | null {
  const label = fyLabel(fyFor(c.fy_end));
  if (c.locked) return `${label} is locked`;
  if (!c.ended) return `${label} ends on ${fmt(c.fy_end)}`;
  if (c.legacy_lock) return LEGACY_LOCK_LINE;
  if (c.audit?.status === 'waiting') return 'Waiting for the committee to approve the lock';
  if (!c.clear) return 'Finish the checklist first';
  if (!c.can.mark) return c.auditor ? 'The auditor marks this in the CA portal' : 'Only the Secretary can mark this';
  return null;
}

const Q_END = ['-06-30', '-09-30', '-12-31', '-03-31'];
const Q_LABEL = ['Q1 (Apr–Jun)', 'Q2 (Jul–Sep)', 'Q3 (Oct–Dec)', 'Q4 (Jan–Mar)'];

/** The last day of quarter q of the FY that ends on fyEnd (a 31 March). */
export function quarterEnd(fyEnd: string, q: 1 | 2 | 3 | 4): string {
  const endYear = Number(fyEnd.slice(0, 4));
  return `${q === 4 ? endYear : endYear - 1}${Q_END[q - 1]}`;
}
export function quarterLabel(q: 1 | 2 | 3 | 4): string { return Q_LABEL[q - 1]; }

/** A quarter with no 26Q on record: not over yet, Not recorded (TDS was deducted in it), or Not needed. */
export function unrecordedQuarterLine(fyEnd: string, q: 1 | 2 | 3 | 4, required: number[], today: string): string {
  const ends = quarterEnd(fyEnd, q);
  if (ends >= today) return `Quarter ends on ${fmt(ends)}`;
  return required.includes(q) ? 'Not recorded' : 'Not needed';
}

/** The 31 March of the last financial year that has ended by `today` (a 31 March itself has not ended yet). */
export function lastEndedFyEnd(today: string): string {
  return fyFor(`${Number(today.slice(0, 4)) - 1}${today.slice(4)}`).to;
}

export const PRIOR_PERIOD_CODE = '5950';

/** Takes the Prior Period Items row out of the expenditure rows, so it can be shown as its own line. */
export function splitPriorPeriod<T extends { code: string; current: number | string; previous: number | string }>(rows: T[]): { rest: T[]; prior: { cur: number; prev: number } | null } {
  const prior = rows.filter(r => r.code === PRIOR_PERIOD_CODE);
  return {
    rest: rows.filter(r => r.code !== PRIOR_PERIOD_CODE),
    prior: prior.length ? { cur: prior.reduce((s, r) => s + Number(r.current), 0), prev: prior.reduce((s, r) => s + Number(r.previous), 0) } : null,
  };
}

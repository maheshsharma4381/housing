// The committee Home: one list of what waits on this person (committee_inbox, migration 052).

export type InboxKind = 'expense' | 'join_request' | 'flat_request' | 'adjustment' | 'opening_balance' | 'books_import' | 'vendor_bank' | 'to_pay';

export interface ToPayInfo {
  net: number; vendor: string | null; bank_name: string | null; account_number: string | null; ifsc: string | null;
  bank_pending: boolean; bank_changed_at: string | null; bank_changed_by: string | null;
}

export interface InboxItem {
  kind: InboxKind;
  id: string;
  title: string;
  subtitle: string | null;
  amount: number | null;
  made_by: string | null;
  made_at: string | null;
  attachment: string | null;
  approvals: number;
  required: number;
  pay: ToPayInfo | null;
}

export interface InboxData {
  summary: { collected_month: number; billed_month: number; bank_balance: number };
  items: InboxItem[];
}

export function progressText(approvals: number, required: number): string {
  return `${approvals} of ${required} approved`;
}

export function itemLabel(item: InboxItem): { tag: 'Approve' | 'To pay'; title: string; line: string } {
  const sub = item.subtitle ?? '';
  const join = (lead: string) => (sub ? `${lead} · ${sub}` : lead);
  switch (item.kind) {
    case 'to_pay': return { tag: 'To pay', title: item.title, line: sub };
    case 'join_request': return { tag: 'Approve', title: item.title, line: join('Wants to join') };
    case 'vendor_bank': return { tag: 'Approve', title: item.title, line: join('New bank details') };
    case 'flat_request': return { tag: 'Approve', title: item.title, line: join('Flat request') };
    default: return { tag: 'Approve', title: item.title, line: sub };
  }
}

export interface UndoQueue {
  approve(key: string): void;
  undo(key: string): boolean;
  flush(): Promise<void>;
}

/** An approval waits `delayMs` so it can be undone; flush() sends all waiting ones now (page hidden or closed). */
export function createUndoQueue(send: (key: string) => Promise<void>, delayMs = 5000): UndoQueue {
  const waiting = new Map<string, ReturnType<typeof setTimeout>>();
  const fire = (key: string) => {
    const t = waiting.get(key);
    if (t === undefined) return Promise.resolve();
    clearTimeout(t);
    waiting.delete(key);
    return send(key);
  };
  return {
    approve(key) {
      if (waiting.has(key)) return;
      waiting.set(key, setTimeout(() => { void fire(key).catch(() => {}); }, delayMs));
    },
    undo(key) {
      const t = waiting.get(key);
      if (t === undefined) return false;
      clearTimeout(t);
      waiting.delete(key);
      return true;
    },
    async flush() {
      await Promise.allSettled([...waiting.keys()].map(fire));
    },
  };
}

export const isImagePath = (path: string | null | undefined): boolean => /\.(jpe?g|png|webp|gif)$/i.test(path ?? '');

/** Whole-number percentage of the month's bills collected; null when nothing was billed. */
export function collectedPercent(collected: number, billed: number): number | null {
  return billed > 0 ? Math.round((collected / billed) * 100) : null;
}

/** Which existing screen takes a decision that needs more than approve or reject. */
export const REVIEW_TAB: Partial<Record<InboxKind, 'approvals' | 'requests'>> = {
  join_request: 'approvals', adjustment: 'approvals', opening_balance: 'approvals', books_import: 'approvals', flat_request: 'requests',
};

/** The Indian financial year (April to March) a bill date falls in, as [start, end) dates; same rule as suggest_tds. */
export function fyRange(date: string): { start: string; end: string } {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const from = m < 4 ? y - 1 : y;
  return { start: `${from}-04-01`, end: `${from + 1}-04-01` };
}

/** The warning above a bill to pay: new bank details still waiting, or changed within the last 30 days. */
export function bankWarning(pay: ToPayInfo, now: Date): { pending: boolean; text: string | null } {
  if (pay.bank_pending) return { pending: true, text: 'Bank details waiting for approval' };
  if (!pay.bank_changed_at) return { pending: false, text: null };
  const days = Math.floor((now.getTime() - new Date(pay.bank_changed_at).getTime()) / 86_400_000);
  if (days > 30) return { pending: false, text: null };
  const when = days <= 0 ? 'today' : `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return { pending: false, text: `Bank details changed ${when}${pay.bank_changed_by ? ` by ${pay.bank_changed_by}` : ''}` };
}

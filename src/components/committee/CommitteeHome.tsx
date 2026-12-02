'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { formatINR } from '../../lib/inr';
import { collectedPercent, createUndoQueue, type InboxData, type InboxItem } from '../../lib/inbox';
import { Banner } from '../Banner';
import { promptDialog, toast } from '../ui/feedback';
import { findInboxItem } from '../../lib/notification-target';
import { InboxItemCard, itemKey } from './InboxItem';
import { ItemDetail } from './ItemDetail';
import { PaySheet } from './PaySheet';

interface Props {
  societyId: string;
  /** the Approve / Work switch is on this screen: say where the work is */
  showSwitch: boolean;
  /** open the whole society, view only */
  onSeeAll: () => void;
  /** a decision that needs a full screen (a flat to choose, a balance sheet to read) */
  onReview: (tab: 'approvals' | 'requests') => void;
  /** a decision was recorded: refresh the counts elsewhere */
  onDecided?: () => void;
  /** a notification asks for this item's detail (an expense, bank change or request id) */
  openItemId?: string | null;
  /** the notification was handled: false when the item is no longer waiting */
  onOpened?: (found: boolean) => void;
}

/** One decision, sent to the RPC the existing screens use. Kinds that need a review screen never get here. */
async function sendDecision(item: InboxItem, approve: boolean, reason: string | null): Promise<void> {
  if (!supabase) throw new Error('Supabase is not configured');
  const call = item.kind === 'expense'
    ? supabase.rpc('decide_expense', { p_expense_id: item.id, p_approve: approve, p_notes: reason })
    : item.kind === 'vendor_bank'
      ? supabase.rpc('decide_vendor_bank_change', { p_change_id: item.id, p_approve: approve, p_reason: reason })
      : null;
  if (!call) throw new Error('This needs a full review');
  const { error } = await call;
  if (error) throw new Error(error.message);
}

export const CommitteeHome: React.FC<Props> = ({ societyId, showSwitch, onSeeAll, onReview, onDecided, openItemId, onOpened }) => {
  const [data, setData] = useState<InboxData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [approved, setApproved] = useState<Set<string>>(new Set());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [payKey, setPayKey] = useState<string | null>(null);
  const itemsRef = useRef<InboxItem[]>([]);

  const load = useCallback(async (): Promise<InboxData | null> => {
    if (!supabase) return null;
    setLoading(true);
    const { data: res, error: err } = await supabase.rpc('committee_inbox', { p_society_id: societyId });
    setLoading(false);
    if (err) { setError(err.message); return null; }
    setError(null);
    setData(res as InboxData);
    return res as InboxData;
  }, [societyId]);
  useEffect(() => { void load(); }, [load]);

  // A notification points at one item: read the inbox fresh, then open it, or say it is already done
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  useEffect(() => {
    if (!openItemId) return;
    let live = true;
    void load().then(res => {
      if (!live || !res) return;
      const found = findInboxItem(res.items, openItemId);
      if (found) setOpenKey(itemKey(found));
      onOpenedRef.current?.(Boolean(found));
    });
    return () => { live = false; };
  }, [openItemId, load]);
  useEffect(() => { itemsRef.current = data?.items ?? []; }, [data]);

  const forget = (key: string) => setApproved(prev => { const n = new Set(prev); n.delete(key); return n; });

  // An approval waits 5 seconds so it can be undone, then goes out; leaving the page sends it at once.
  // The queue is made once; the function it calls always sees the latest load and callbacks.
  const sendRef = useRef<(key: string) => Promise<void>>(async () => {});
  sendRef.current = async key => {
    const item = itemsRef.current.find(i => itemKey(i) === key);
    if (!item) return;
    try {
      await sendDecision(item, true, null);
      toast.success(`Approved ${item.title}`);
      onDecided?.();
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not record the approval');
    }
    forget(key);
  };
  const [queue] = useState(() => createUndoQueue(key => sendRef.current(key)));

  useEffect(() => {
    const flush = () => { void queue.flush(); };
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hidden);
      flush();
    };
  }, [queue]);

  const approve = (item: InboxItem) => {
    const key = itemKey(item);
    setApproved(prev => new Set(prev).add(key));
    queue.approve(key);
    setOpenKey(null);
  };
  const undo = (item: InboxItem) => {
    const key = itemKey(item);
    if (queue.undo(key)) forget(key);
  };
  const reject = async (item: InboxItem) => {
    const reason = await promptDialog({
      title: `Reject ${item.title}?`, body: 'The person who made it sees your reason.',
      label: 'Reason', minLength: 3, confirmText: 'Reject', tone: 'danger',
    });
    if (!reason) return;
    try {
      await sendDecision(item, false, reason);
      toast.success(`Rejected ${item.title}`);
      setOpenKey(null);
      onDecided?.();
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not record the rejection');
    }
  };

  const items = data?.items ?? [];
  const open = openKey ? items.find(i => itemKey(i) === openKey) : undefined;
  const month = new Date().toLocaleDateString('en-IN', { month: 'short' });
  const s = data?.summary;
  const pct = s ? collectedPercent(Number(s.collected_month), Number(s.billed_month)) : null;
  const waiting = items.filter(i => !approved.has(itemKey(i))).length;

  const actionsFor = (item: InboxItem) => ({
    item, approved: approved.has(itemKey(item)),
    onApprove: () => approve(item), onReject: () => void reject(item), onUndo: () => undo(item), onReview, onPay: () => setPayKey(itemKey(item)),
  });

  const paying = payKey ? items.find(i => itemKey(i) === payKey) : undefined;
  const sheet = paying && (
    <PaySheet societyId={societyId} item={paying} onClose={() => setPayKey(null)} onPaid={() => { setOpenKey(null); onDecided?.(); void load(); }} />
  );

  if (open) return <><ItemDetail {...actionsFor(open)} onBack={() => setOpenKey(null)} />{sheet}</>;

  return (
    <div className="max-w-xl mx-auto space-y-5 text-base">
      {error && <Banner tone="error">{error}</Banner>}

      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-xl bg-surface border border-border p-3">
          <div className="text-base text-fg-muted">Collected in {month}</div>
          <div className="text-xl font-semibold tabular-nums">{s ? formatINR(s.collected_month) : '—'}</div>
          {pct != null && <div className="text-base text-fg-muted">{pct}% of bills</div>}
        </div>
        <div className="rounded-xl bg-surface border border-border p-3">
          <div className="text-base text-fg-muted">In bank</div>
          <div className="text-xl font-semibold tabular-nums">{s ? formatINR(s.bank_balance) : '—'}</div>
        </div>
      </div>
      {showSwitch && <p className="text-fg-muted">To issue bills, verify payments or add flats, switch to Work.</p>}

      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-fg">{items.length > 0 ? `Waiting for you · ${waiting}` : 'Waiting for you'}</h2>
        <button type="button" aria-label="Refresh" onClick={() => void load()} className="min-h-11 min-w-11 flex items-center justify-center text-fg-muted cursor-pointer">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {data && items.length === 0 ? (
        <div className="rounded-xl bg-surface border border-border p-6 text-center space-y-1">
          <div className="text-lg font-semibold text-fg">All caught up</div>
          <p className="text-fg-muted">{s ? `${formatINR(s.collected_month)} collected in ${month} so far.` : ''}</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {items.map(item => (
            <InboxItemCard key={itemKey(item)} {...actionsFor(item)} onOpen={() => setOpenKey(itemKey(item))} />
          ))}
        </ul>
      )}

      <button type="button" onClick={onSeeAll} className="block w-full text-center text-fg-muted min-h-11 cursor-pointer hover:text-fg">
        See the whole society (view only) →
      </button>
      {sheet}
    </div>
  );
};

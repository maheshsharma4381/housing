'use client';

import React, { useEffect, useState } from 'react';
import { FileText, Paperclip } from 'lucide-react';
import { supabase } from '../../lib/supabase/client';
import { formatINR } from '../../lib/inr';
import { itemLabel, progressText, isImagePath, REVIEW_TAB, type InboxItem as Item } from '../../lib/inbox';
import { openSocietyFile } from '../../lib/storage';
import { openRequestFile } from '../../lib/request-files';
import { Button } from '../ui/Button';
import { Badge } from '../ui/Badge';
import { toast } from '../ui/feedback';

export const itemKey = (i: Pick<Item, 'kind' | 'id'>) => `${i.kind}:${i.id}`;

/** A flat request's papers live in the request-files bucket, everything else in society-files. */
export const bucketFor = (i: Item) => (i.kind === 'flat_request' ? 'request-files' : 'society-files');

export async function openAttachment(i: Item): Promise<void> {
  if (!i.attachment) return;
  try {
    if (i.kind === 'flat_request') await openRequestFile(i.attachment);
    else await openSocietyFile(i.attachment);
  } catch (e) {
    toast.error(e instanceof Error ? e.message : 'Could not open the file');
  }
}

/** A short-lived link to show a photo inline; null for a PDF or while loading. */
export function useAttachmentImage(i: Item): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const path = i.attachment;
  const bucket = bucketFor(i);
  useEffect(() => {
    setUrl(null);
    if (!supabase || !path || !isImagePath(path)) return;
    let live = true;
    supabase.storage.from(bucket).createSignedUrl(path, 120).then(({ data }) => { if (live) setUrl(data?.signedUrl ?? null); });
    return () => { live = false; };
  }, [path, bucket]);
  return url;
}

export interface ItemActionsProps {
  item: Item;
  /** this card was approved and waits out its Undo time */
  approved: boolean;
  onApprove: () => void;
  onReject: () => void;
  onUndo: () => void;
  onReview: (tab: 'approvals' | 'requests') => void;
  /** open the pay sheet of a bill to pay */
  onPay: () => void;
}

/** The big labelled buttons of one item: Approve / Reject, Review, or Pay & mark paid. */
export const ItemActions: React.FC<ItemActionsProps> = ({ item, approved, onApprove, onReject, onUndo, onReview, onPay }) => {
  if (item.kind === 'to_pay') {
    return <Button className="w-full min-h-11 text-base" onClick={onPay}>Pay &amp; mark paid</Button>;
  }
  const reviewTab = REVIEW_TAB[item.kind];
  if (reviewTab) return <Button className="w-full min-h-11 text-base" onClick={() => onReview(reviewTab)}>Review</Button>;
  if (approved) {
    return (
      <div role="status" className="flex items-center justify-between gap-3 rounded-lg bg-success-soft text-success px-3 min-h-11">
        <span className="font-semibold text-base">Approved</span>
        <button type="button" onClick={onUndo} className="text-base font-semibold underline min-h-11 px-2 cursor-pointer">Undo</button>
      </div>
    );
  }
  return (
    <div className="flex gap-2">
      <Button className="flex-1 min-h-11 text-base bg-success hover:bg-success text-on-brand" onClick={onApprove}>Approve</Button>
      <Button variant="secondary" className="flex-1 min-h-11 text-base text-danger" onClick={onReject}>Reject</Button>
    </div>
  );
};

const Thumb: React.FC<{ item: Item }> = ({ item }) => {
  const url = useAttachmentImage(item);
  if (!item.attachment) return null;
  return (
    <div className="w-12 h-14 shrink-0 rounded-md border border-border bg-surface-muted overflow-hidden flex items-center justify-center text-fg-subtle" aria-hidden="true">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {url ? <img src={url} alt="" className="w-full h-full object-cover" /> : isImagePath(item.attachment) ? <Paperclip className="w-5 h-5" /> : <FileText className="w-5 h-5" />}
    </div>
  );
};

export const InboxItemCard: React.FC<ItemActionsProps & { onOpen: () => void }> = ({ onOpen, ...actions }) => {
  const { item } = actions;
  const label = itemLabel(item);
  const toPay = item.kind === 'to_pay';
  const showProgress = item.kind === 'expense' && item.required > 1;
  return (
    <li className="rounded-xl bg-surface border border-border p-3 space-y-3">
      <button type="button" onClick={onOpen} className="w-full flex gap-3 items-start text-left cursor-pointer min-h-11">
        <Thumb item={item} />
        <span className="flex-1 min-w-0 space-y-0.5">
          <span className="flex items-center gap-2">
            <Badge tone={toPay ? 'info' : 'warning'} className="text-sm">{label.tag}</Badge>
            <span className="font-semibold text-base text-fg truncate">{label.title}</span>
          </span>
          {label.line && <span className="block text-fg-muted">{label.line}</span>}
          {item.amount != null && <span className="block text-fg font-semibold tabular-nums">{formatINR(item.amount)}</span>}
          <span className="block text-base text-fg-muted">
            {item.made_by ? `By ${item.made_by}` : ''}{item.made_by && showProgress ? ' · ' : ''}{showProgress ? progressText(item.approvals, item.required) : ''}
          </span>
        </span>
      </button>
      <ItemActions {...actions} />
    </li>
  );
};

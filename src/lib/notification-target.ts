import type { InboxItem } from './inbox';

const ITEM_LINKS = ['expenses', 'approvals', 'requests'];

export type NotificationTarget =
  | { to: 'inbox'; refId: string }
  | { to: 'tab'; link: string; focusId?: string };

/**
 * Where a notification goes. An approver on the committee Home (Approve mode) opens the item itself
 * when the notification is about one; everyone else goes to the tab, and a bill is also focused.
 */
export function targetFor(link: string, refId: string | null | undefined, approverHome: boolean): NotificationTarget {
  if (refId && ITEM_LINKS.includes(link)) {
    if (approverHome) return { to: 'inbox', refId };
    if (link === 'expenses') return { to: 'tab', link, focusId: refId };
  }
  return { to: 'tab', link };
}

/** The waiting item a notification is about (a bill, a vendor bank change or a request), or none when it is already decided. */
export function findInboxItem(items: InboxItem[], refId: string): InboxItem | undefined {
  return items.find(i => i.id === refId);
}

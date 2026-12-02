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

/**
 * A notification can belong to another society than the one on screen.
 * here: stay. switch: a committee or Manager seat there, open that society's dashboard. resident: only a flat there, go to the resident page.
 * no-access: no membership there, just open the tab in the current society.
 */
export function societyRoute(
  notificationSociety: string | null | undefined, activeSociety: string | undefined,
  memberships: { society_id: string; committee: boolean }[],
): 'here' | 'switch' | 'resident' | 'no-access' {
  if (!notificationSociety || notificationSociety === activeSociety) return 'here';
  const mine = memberships.filter(m => m.society_id === notificationSociety);
  if (mine.length === 0) return 'no-access';
  return mine.some(m => m.committee) ? 'switch' : 'resident';
}

/** A queued notification may be routed only when that society is the active one and its mode (worker / plan) has been read for it. */
export const queuedReady = (queuedSociety: string, activeSociety: string | undefined, modeSociety: string | null) =>
  queuedSociety === activeSociety && modeSociety === queuedSociety;

/** Only a bill (or a bank change) always has its id in the inbox while waiting, so only there a miss means "already done". */
export const missMeansDone = (link: string) => link === 'expenses';

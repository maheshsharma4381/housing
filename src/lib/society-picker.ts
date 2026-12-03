// "Choose a society": one row per society for a person who works in several (Manager, Accountant, CA grants).
// Pure: no React, no database.
import type { SocietyRole } from '../types/database';
import { APPROVER_ROLES } from './committee-mode.ts';

export interface PickerEntry {
  societyId: string;
  name: string;
  portal: '/society' | '/resident' | '/professional';
  ended: boolean;
}

export type PickerMembership = {
  society_id: string;
  role: string;
  is_active?: boolean;
  is_accountant?: boolean;
  ended?: boolean;
  society: { name: string };
};
export type PickerGrant = { society_id: string; society: { name: string } };

export const ENDED_LABEL = 'Plan ended — ask the committee';

const isCommitteeSide = (role: string) =>
  APPROVER_ROLES.includes(role as SocietyRole) || role === 'committee_member' || role === 'manager';

const byName = (a: PickerEntry, b: PickerEntry) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.societyId.localeCompare(b.societyId);

function sortEntries(entries: PickerEntry[]): PickerEntry[] {
  return [...entries.filter(e => !e.ended).sort(byName), ...entries.filter(e => e.ended).sort(byName)];
}

export function pickerEntries(memberships: PickerMembership[], grants: PickerGrant[]): PickerEntry[] {
  const rows = memberships.filter(m => m.is_active !== false);
  const ids = new Set<string>([...rows.map(m => m.society_id), ...grants.map(g => g.society_id)]);
  const out: PickerEntry[] = [];
  for (const societyId of ids) {
    const mine = rows.filter(m => m.society_id === societyId);
    const live = mine.filter(m => !m.ended);
    const grant = grants.find(g => g.society_id === societyId);
    if (live.length > 0) {
      const side = live.find(m => isCommitteeSide(m.role));
      out.push({ societyId, name: (side ?? live[0]).society.name, portal: side ? '/society' : '/resident', ended: false });
    } else if (grant) {
      // no live membership row (none, or only ended ones): a CA grant still opens the CA portal
      out.push({ societyId, name: grant.society.name, portal: '/professional', ended: false });
    } else {
      out.push({ societyId, name: ENDED_LABEL, portal: '/society', ended: true });
    }
  }
  return sortEntries(out);
}

export function needsPicker(memberships: PickerMembership[], grants: PickerGrant[]): boolean {
  if (pickerEntries(memberships, grants).length < 2) return false;
  const rows = memberships.filter(m => m.is_active !== false);
  return grants.length > 0 || rows.some(m => m.role === 'manager' || m.is_accountant === true);
}

export function filterEntries(entries: PickerEntry[], query: string): PickerEntry[] {
  const q = query.trim().toLowerCase();
  const hit = q ? entries.filter(e => e.name.toLowerCase().includes(q)) : entries;
  return [...hit.filter(e => !e.ended), ...hit.filter(e => e.ended)];
}

// "Add own flat": a committee member who also lives in the society gets an invite for their flat, which they
// accept in their own login (nobody is joined to a flat without saying yes). Accepting adds a resident membership
// beside the committee one, so "My flat" appears in their menu.
import { normalizeMobile } from './mobile.ts';

export type OwnFlatRole = 'resident_owner' | 'resident_tenant';

export interface OwnFlatInviteRow {
  society_id: string;
  email: string | null;
  mobile: string | null;
  full_name: null;
  role: OwnFlatRole;
  unit_id: string;
  invited_by: string;
}

/** The member_invites row for the person's own flat, or what stops it. */
export function ownFlatInvite(
  person: { email?: string | null; phone?: string | null },
  o: { societyId: string; unitId: string; role: OwnFlatRole; invitedBy: string; heldUnitIds: string[]; phoneLoginOn: boolean },
): { row: OwnFlatInviteRow } | { error: string } {
  if (!o.unitId) return { error: 'Choose the flat.' };
  if (o.heldUnitIds.includes(o.unitId)) return { error: 'They already have this flat.' };
  const email = (person.email ?? '').trim().toLowerCase() || null;
  // a mobile alone is no way in until mobile login is switched on
  const mobile = email ? null : o.phoneLoginOn ? normalizeMobile(person.phone) : null;
  if (!email && !mobile) return { error: 'This member has no email to send the invite to.' };
  return {
    row: { society_id: o.societyId, email, mobile, full_name: null, role: o.role, unit_id: o.unitId, invited_by: o.invitedBy },
  };
}

// A society_memberships row (with its society joined) as the app keeps it.
import type { Society, SocietyMembership } from '../types/database';

export type MembershipRow = SocietyMembership & { societies: Society | null };

/** Every field the app reads, including the Accountant switch (Phase 2D) */
export function toMembership(m: MembershipRow): SocietyMembership & { society: Society } {
  // An ended Manager can no longer read the society (has_society_membership is false), so the join comes back
  // empty: keep the row, marked ended, so the app can show "Plan ended" instead of sending them to onboarding.
  const ended = !m.societies && m.role === 'manager';
  const society = ended
    ? ({ id: m.society_id, name: 'Society', is_active: true } as Society)
    : (m.societies as Society);
  return {
    ended,
    id: m.id,
    society_id: m.society_id,
    user_id: m.user_id,
    role: m.role,
    unit_id: m.unit_id,
    is_primary_contact: m.is_primary_contact,
    is_accountant: Boolean(m.is_accountant),
    access_until: m.access_until ?? null,
    is_active: m.is_active,
    joined_date: m.joined_date,
    created_at: m.created_at,
    updated_at: m.updated_at,
    society,
  };
}

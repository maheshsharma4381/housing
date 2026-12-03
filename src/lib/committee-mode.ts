// Who may do what inside a society (spec "Who can do what"): the Manager and a ticked member do the
// work, the Secretary / Chairman / Treasurer / Society Admin approve and pay, a plain member only looks.
import type { SocietyRole } from '../types/database';

export const APPROVER_ROLES: SocietyRole[] = ['society_admin', 'secretary', 'chairman', 'treasurer'];

export interface ModeInput {
  role: SocietyRole;
  /** the "Does the society's work" tick on this person's committee row */
  ticked: boolean;
  /** society_has_worker(): a valid Manager or a ticked member exists */
  societyHasWorker: boolean;
  /** for a Manager: is_valid_manager() (access not ended, plan Basic or Pro) */
  planHasManager: boolean;
}

export interface CommitteeMode {
  landing: 'inbox' | 'dashboard';
  canWork: boolean;
  canApprove: boolean;
  /** show the Approve / Work toggle */
  showSwitch: boolean;
  /** the dashboard opens read-only */
  viewOnly: boolean;
}

export function committeeMode({ role, ticked, societyHasWorker, planHasManager }: ModeInput): CommitteeMode {
  if (role === 'manager') {
    // access ended or plan not Basic / Pro: the page shows "Plan ended" and nothing else
    return { landing: 'dashboard', canWork: planHasManager, canApprove: false, showSwitch: false, viewOnly: false };
  }
  if (APPROVER_ROLES.includes(role)) {
    // no worker yet: today's full rights stay (nobody is locked out); a worker exists: approve and pay only
    const works = ticked || !societyHasWorker;
    return { landing: 'inbox', canWork: works, canApprove: true, showSwitch: works, viewOnly: !works };
  }
  if (role === 'committee_member') {
    return { landing: 'dashboard', canWork: ticked, canApprove: false, showSwitch: false, viewOnly: !ticked };
  }
  return { landing: 'dashboard', canWork: false, canApprove: false, showSwitch: false, viewOnly: true };
}

/** Governance (approve, pay, plan, settings, committee roles) follows the role, never the Approve / Work switch. */
export const canGovern = (role: SocietyRole | undefined | null): boolean => Boolean(role && APPROVER_ROLES.includes(role));

/** Who may change committee roles: matches change_committee_role in 050_audit_fixes_2.sql (Treasurer is refused there). */
export const canChangeCommitteeRoles = (role: SocietyRole | undefined | null): boolean =>
  role === 'society_admin' || role === 'secretary' || role === 'chairman';

const COMMITTEE_SIDE: SocietyRole[] = [...APPROVER_ROLES, 'committee_member', 'manager'];

/** Any role that works on the committee side: approvers, a committee member or the Manager. */
export const isCommitteeSide = (role: string): boolean => COMMITTEE_SIDE.includes(role as SocietyRole);

/** The person's committee-side row in this society: a Secretary who also owns a flat has two rows. */
export function committeeRow<T extends { society_id: string; role: SocietyRole; is_active?: boolean }>(
  memberships: T[], societyId: string | null | undefined,
): T | undefined {
  if (!societyId) return undefined;
  return memberships.find(m => m.society_id === societyId && m.is_active !== false && COMMITTEE_SIDE.includes(m.role));
}

type Row = { role: SocietyRole; ended?: boolean };

/** Portal after sign-in. An ended Manager row is a committee row only when it is all the user has. */
export function portalFor(memberships: Row[]): '/society' | '/resident' {
  if (memberships.some(m => COMMITTEE_SIDE.includes(m.role) && !m.ended)) return '/society';
  return memberships.length > 0 && memberships.every(m => m.ended) ? '/society' : '/resident';
}

/** Societies in the order the app should pick from: ended Manager rows never come before a live one. */
export function liveFirst<T extends Row>(memberships: T[]): T[] {
  return [...memberships.filter(m => !m.ended), ...memberships.filter(m => m.ended)];
}

export type WorkMode = 'approve' | 'work';
const modeKey = (societyId: string) => `sahvaas.committeeMode.${societyId}`;

/** The remembered Approve / Work choice for a society; Approve unless chosen otherwise. */
export function readWorkMode(societyId: string): WorkMode {
  try {
    return window.localStorage.getItem(modeKey(societyId)) === 'work' ? 'work' : 'approve';
  } catch {
    return 'approve';
  }
}

export function saveWorkMode(societyId: string, mode: WorkMode) {
  try {
    window.localStorage.setItem(modeKey(societyId), mode);
  } catch {
    // storage unavailable (private mode): the choice lasts until reload
  }
}

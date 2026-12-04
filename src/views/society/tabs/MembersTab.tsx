'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../../lib/supabase/client';
import { EmptyState } from '../../../components/EmptyState';
import { MemberInvite, SocietyRole, Unit } from '../../../types/database';
import { inviteText, whatsappLink } from '../../../lib/messages';
import { describeNotify, notify } from '../../../lib/notify';
import { JoinLinkCard } from '../../../components/JoinLinkCard';
import { normalizeMobile, formatMobile, contactLine } from '../../../lib/mobile';
import { ownFlatInvite, type OwnFlatRole } from '../../../lib/own-flat';
import { Users, UserPlus, Mail, AlertCircle, CheckCircle2, Loader2, XCircle, MessageCircle, Home, MoreHorizontal } from 'lucide-react';
import { PHONE_LOGIN_ON } from '../../../lib/phone-login';
import { confirmDialog, toast } from '../../../components/ui/feedback';
import { fieldClass } from '../../../components/ui/Field';
import { cn } from '../../../components/ui/cn';

const ROLE_OPTIONS: { value: SocietyRole; label: string }[] = [
  { value: 'resident_owner', label: 'Resident (Owner)' },
  { value: 'resident_tenant', label: 'Resident (Tenant)' },
  { value: 'committee_member', label: 'Committee member' },
  { value: 'treasurer', label: 'Treasurer' },
  { value: 'secretary', label: 'Secretary' },
  { value: 'chairman', label: 'Chairman' },
  { value: 'society_admin', label: 'Society admin' },
];

const roleLabel = (role: string) => (role === 'manager' ? 'Manager' : ROLE_OPTIONS.find(r => r.value === role)?.label ?? role);

interface MemberRow {
  id: string;
  role: SocietyRole;
  unit_id: string | null;
  user_id: string;
  is_active: boolean;
  is_accountant: boolean;
  access_until?: string | null;
  profiles: { full_name: string; email: string; phone?: string | null } | null;
}

interface MembersTabProps {
  societyId: string;
  societyName?: string;
  currentUserId?: string;
  units: Unit[];
  /** secretary / chairman / treasurer / society admin may switch a committee member's Accountant role */
  canChooseAccountant?: boolean;
  /** the committee's admins (not a read-only committee member) may make a new joining link */
  canManage?: boolean;
  /** the Secretary, Chairman or society admin may change committee roles (045) */
  canChangeRoles?: boolean;
  /** the join code and who does the society's work: approver roles only */
  canGovern?: boolean;
  /** open the Plan page (a Manager needs the Basic or Pro plan) */
  onGoPlan?: () => void;
  /** the society's plan has ended (054): joining is closed */
  planEnded?: boolean;
  /** may remove a resident from a flat; stays on while the plan has ended (ruling N3). Default: canManage */
  canRemoveMembers?: boolean;
  /** may remove the Manager; stays on while the plan has ended (ruling N3). Default: canGovern */
  canRemoveManager?: boolean;
  /** called after an Accountant switch or a role change, so the menu can refresh */
  onAccountantChanged?: (userId: string) => void;
}

/** posts held by one person at a time (045) */
const SINGLE_POSTS: SocietyRole[] = ['secretary', 'chairman', 'treasurer'];
const REMOVE = '__remove';

interface Term { user_id: string; name: string; role: SocietyRole; from_date: string; to_date: string | null }
const fmtDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const COMMITTEE_ROLES: SocietyRole[] = ['society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member'];

/** the ticks on each person's row */
const POSTS: { value: SocietyRole; label: string }[] = [
  { value: 'secretary', label: 'Secretary' },
  { value: 'chairman', label: 'Chairman' },
  { value: 'treasurer', label: 'Treasurer' },
  { value: 'committee_member', label: 'Committee' },
];
const POST_ORDER: SocietyRole[] = ['secretary', 'chairman', 'treasurer', 'society_admin', 'committee_member'];

interface Person {
  user_id: string;
  name: string;
  profile: MemberRow['profiles'];
  rows: MemberRow[];
  committee: MemberRow | undefined;
  /** the society's Manager row (staff or an agency); no posts, no flats */
  manager: MemberRow | undefined;
  flats: { unit_id: string; tenant: boolean }[];
}

/** One person per user, with their committee row and their flats (a flat may sit on the committee row) */
function groupPeople(members: MemberRow[]): Person[] {
  const byUser = new Map<string, MemberRow[]>();
  for (const m of members) byUser.set(m.user_id, [...(byUser.get(m.user_id) ?? []), m]);
  const people = [...byUser.entries()].map(([user_id, rows]): Person => {
    const committee = rows.find(r => COMMITTEE_ROLES.includes(r.role));
    const manager = rows.find(r => r.role === 'manager');
    const flats = [...new Map(rows.filter(r => r.unit_id).map(r => [r.unit_id as string, { unit_id: r.unit_id as string, tenant: r.role === 'resident_tenant' }])).values()];
    const profile = rows.find(r => r.profiles)?.profiles ?? null;
    return { user_id, name: profile?.full_name || profile?.email || 'Unknown', profile, rows, committee, manager, flats };
  });
  const rank = (p: Person) => (p.committee ? POST_ORDER.indexOf(p.committee.role) : POST_ORDER.length);
  return people.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export const MembersTab: React.FC<MembersTabProps> = ({ societyId, societyName, currentUserId, units, canChooseAccountant = false, canManage = false, canChangeRoles = false, canGovern = false, onGoPlan, onAccountantChanged, planEnded = false, canRemoveMembers, canRemoveManager }) => {
  const removesMembers = canRemoveMembers ?? canManage;
  const removesManager = canRemoveManager ?? canGovern;
  const [history, setHistory] = useState<Term[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invites, setInvites] = useState<MemberInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<SocietyRole>('resident_owner');
  const [unitId, setUnitId] = useState('');
  const [sending, setSending] = useState(false);
  // "Add own flat" for a committee member: the membership row it is open on, and the choice
  const [ownFlatFor, setOwnFlatFor] = useState<string | null>(null);
  const [ownFlatUnit, setOwnFlatUnit] = useState('');
  const [ownFlatRole, setOwnFlatRole] = useState<OwnFlatRole>('resident_owner');
  const [ownFlatBusy, setOwnFlatBusy] = useState(false);
  // the invite form opens on demand; one person's "More" panel at a time
  const [showInvite, setShowInvite] = useState(false);
  const [moreFor, setMoreFor] = useState<string | null>(null);
  // Invite a Manager (052): the committee's approvers only, and only on a plan that has the feature
  const [planHasManager, setPlanHasManager] = useState<boolean | null>(null);
  const [showManager, setShowManager] = useState(false);
  const [mgrEmail, setMgrEmail] = useState('');
  const [mgrName, setMgrName] = useState('');
  const [mgrUntil, setMgrUntil] = useState('');
  const [mgrBusy, setMgrBusy] = useState(false);

  const unitLabel = (id: string | null | undefined) => units.find(u => u.id === id)?.unit_number ?? '—';
  const isResidentRole = role === 'resident_owner' || role === 'resident_tenant';

  const load = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    const [mRes, iRes] = await Promise.all([
      supabase
        .from('society_memberships')
        .select('id, role, unit_id, user_id, is_active, is_accountant, access_until, profiles:user_id (full_name, email, phone)')
        .eq('society_id', societyId)
        .eq('is_active', true),
      supabase
        .from('member_invites')
        .select('*')
        .eq('society_id', societyId)
        .eq('status', 'pending')
        .order('created_at', { ascending: false }),
    ]);
    setMembers(((mRes.data ?? []) as unknown) as MemberRow[]);
    setInvites((iRes.data ?? []) as MemberInvite[]);
    if (mRes.error || iRes.error) setError((mRes.error ?? iRes.error)!.message);
    setLoading(false);
  }, [societyId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!supabase || !canGovern) return;
    supabase.rpc('society_has_feature', { p_society_id: societyId, p_key: 'manager' }).then(({ data }) => setPlanHasManager(data === true));
  }, [societyId, canGovern]);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !currentUserId) return;
    setError(null);
    setNotice(null);

    if (isResidentRole && !unitId) {
      setError('Select the flat this resident belongs to.');
      return;
    }
    const mobileDigits = mobile.trim() ? normalizeMobile(mobile) : null;
    if (mobile.trim() && !mobileDigits) {
      setError(`Mobile ${mobile} is not a valid number`);
      return;
    }
    if (!mobileDigits && !email.trim()) {
      setError('Enter their mobile or email — they log in with it.');
      return;
    }
    // Until mobile login is on, a mobile alone is no way in
    if (!PHONE_LOGIN_ON && !email.trim()) {
      setError('Enter their email — logging in with a mobile is not switched on yet.');
      return;
    }

    setSending(true);
    const { data: created, error: insertError } = await supabase.from('member_invites').insert({
      society_id: societyId,
      email: email.trim().toLowerCase() || null,
      mobile: mobileDigits,
      full_name: fullName.trim() || null,
      role,
      unit_id: unitId || null,
      invited_by: currentUserId,
    }).select('id').single();

    if (insertError) {
      setSending(false);
      setError(
        insertError.code === '23505'
          ? 'This person already has a pending invite for that flat.'
          : insertError.message
      );
      return;
    }

    const emailed = email.trim() ? await notify('member_invite', created.id) : null;
    setSending(false);
    setNotice(
      mobileDigits && PHONE_LOGIN_ON
        ? `Invite saved for ${formatMobile(mobileDigits)}. They log in with this mobile and tap Accept on the invitation. Use "WhatsApp" below to send them the link.`
        : `Invite saved for ${email.trim()}.${describeNotify(emailed, 'person')} ` +
          'They sign up at Hisho with this email, verify it and tap Accept on the invitation. Use "WhatsApp" below to send them the link.'
    );
    setEmail('');
    setMobile('');
    setFullName('');
    setUnitId('');
    load();
  };

  const inviteManager = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !currentUserId) return;
    setError(null);
    setNotice(null);
    const to = mgrEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return setError('Enter their email — they log in with it.');
    if (mgrUntil && mgrUntil < new Date().toISOString().slice(0, 10)) return setError('Pick an end date that is not in the past, or leave it empty.');
    setMgrBusy(true);
    const { data: created, error: insertError } = await supabase.from('member_invites').insert({
      society_id: societyId, email: to, full_name: mgrName.trim() || null, role: 'manager',
      access_until: mgrUntil || null, invited_by: currentUserId,
    }).select('id').single();
    if (insertError) {
      setMgrBusy(false);
      return setError(insertError.code === '23505' ? 'This person already has a pending invite.' : insertError.message);
    }
    const emailed = await notify('member_invite', created.id);
    setMgrBusy(false);
    setNotice(`Manager invite saved for ${to}.${describeNotify(emailed, 'person')} They sign up at Hisho with this email, verify it and tap Accept on the invitation.`);
    setMgrEmail(''); setMgrName(''); setMgrUntil(''); setShowManager(false);
    load();
  };

  const openOwnFlat = (m: MemberRow) => {
    setOwnFlatFor(ownFlatFor === m.id ? null : m.id);
    setOwnFlatUnit('');
    setOwnFlatRole('resident_owner');
  };

  // An invite for the committee member's own flat; they accept it in their login and get "My flat"
  const sendOwnFlatInvite = async (m: MemberRow) => {
    if (!supabase || !currentUserId) return;
    setError(null);
    const held = members.filter(x => x.user_id === m.user_id && x.unit_id).map(x => x.unit_id as string);
    const r = ownFlatInvite({ email: m.profiles?.email, phone: m.profiles?.phone }, {
      societyId, unitId: ownFlatUnit, role: ownFlatRole, invitedBy: currentUserId, heldUnitIds: held, phoneLoginOn: PHONE_LOGIN_ON,
    });
    if ('error' in r) return setError(r.error);
    setOwnFlatBusy(true);
    const { data: created, error: insertError } = await supabase.from('member_invites').insert(r.row).select('id').single();
    if (insertError) {
      setOwnFlatBusy(false);
      return setError(insertError.code === '23505' ? 'They already have a pending invite for that flat.' : insertError.message);
    }
    if (r.row.email) await notify('member_invite', created.id);
    setOwnFlatBusy(false);
    const name = m.profiles?.full_name ?? 'The member';
    const flat = unitLabel(ownFlatUnit);
    setOwnFlatFor(null);
    setNotice(m.user_id === currentUserId
      ? `Invite saved for your flat ${flat}. Reload the page and accept it at the top to get "My flat".`
      : `Invite saved for ${name}'s flat ${flat}. When they accept it in their login, "My flat" appears in their menu.`);
    load();
  };

  const revokeInvite = async (id: string) => {
    if (!supabase) return;
    // a function (054, ruling N3): it still works while the society's plan has ended
    const { error: updErr } = await supabase.rpc('cancel_member_invite', { p_invite_id: id });
    if (updErr) setError(updErr.message);
    load();
  };

  const setAccountant = async (m: MemberRow, on: boolean) => {
    if (!supabase) return;
    const { error: rpcErr } = await supabase.rpc('set_accountant', { p_society_id: societyId, p_user_id: m.user_id, p_on: on });
    if (rpcErr) return setError(rpcErr.message);
    setError(null);
    setNotice(on ? `${m.profiles?.full_name ?? 'The member'} now does the society's work in Hisho.` : `${m.profiles?.full_name ?? 'The member'} no longer does the society's work.`);
    await load();
    onAccountantChanged?.(m.user_id);
  };

  // 045: move a member to another post, bring a resident onto the committee, or take someone off it
  const changeRole = async (m: MemberRow, next: string) => {
    if (!supabase || !next) return;
    const name = m.profiles?.full_name ?? 'This member';
    const role = next === REMOVE ? null : (next as SocietyRole);
    const holder = role && SINGLE_POSTS.includes(role) ? members.find(x => x.role === role && x.user_id !== m.user_id) : undefined;
    const ok = await confirmDialog(role === null
      ? { title: `Take ${name} off the committee?`, body: 'Their committee access ends today. If they own or rent a flat, that stays as it is.', confirmText: 'Take off committee', tone: 'danger' }
      : {
          title: `Make ${name} ${roleLabel(role)}?`,
          body: holder
            ? `${holder.profiles?.full_name ?? 'The current ' + roleLabel(role)} is ${roleLabel(role)} now and becomes a Committee member. Both are told, and the change is kept in the committee history.`
            : 'They are told, and the change is kept in the committee history.',
          confirmText: `Make ${roleLabel(role)}`,
        });
    if (!ok) return;
    const { error: rpcErr } = await supabase.rpc('change_committee_role', { p_society_id: societyId, p_user_id: m.user_id, p_role: role });
    if (rpcErr) return setError(rpcErr.message);
    setError(null);
    toast.success(role === null ? `${name} is off the committee.` : `${name} is now ${roleLabel(role)}.`);
    setHistory(null);
    await load();
    onAccountantChanged?.(m.user_id);
    if (holder) onAccountantChanged?.(holder.user_id);
  };

  const openHistory = async () => {
    setHistoryOpen(v => !v);
    if (history || !supabase) return;
    const { data, error: rpcErr } = await supabase.rpc('committee_history', { p_society_id: societyId });
    if (rpcErr) return setError(rpcErr.message);
    setHistory((data ?? []) as Term[]);
  };

  const deactivateMember = async (m: MemberRow) => {
    if (!supabase) return;
    if (!(await confirmDialog({ title: `Remove ${m.profiles?.full_name ?? 'this member'} from the society?`, body: 'They lose access to this society in Hisho.', confirmText: 'Remove member', tone: 'danger' }))) return;
    // 049: memberships change only through functions (a committee admin can no longer write the table)
    const { error: rpcErr } = await supabase.rpc('remove_member', { p_membership_id: m.id });
    if (rpcErr) setError(rpcErr.message);
    load();
  };

  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';
  const sortedUnits = [...units].sort((a, b) => a.unit_number.localeCompare(b.unit_number, undefined, { numeric: true }));

  // One row per person: their committee post (if any) and their flats, from all their memberships
  const people = groupPeople(members);
  const inviteOpen = showInvite || (members.length === 0 && !loading);

  return (
    <div className="space-y-6 text-sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-fg">Members</h2>
          <p className="text-fg-muted">{people.length} people • {invites.length} pending invites</p>
        </div>
        <button type="button" onClick={() => setShowInvite(v => !v)} aria-expanded={inviteOpen}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand text-xs font-semibold cursor-pointer">
          {inviteOpen ? <XCircle className="w-3.5 h-3.5" /> : <UserPlus className="w-3.5 h-3.5" />} {inviteOpen ? 'Close' : 'Invite a member'}
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-danger-soft border border-danger/30 text-danger flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-xl bg-success-soft border border-success/30 text-success flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {/* Invite form */}
      {inviteOpen && (
      <form onSubmit={handleInvite} className="p-5 rounded-xl bg-surface border border-border space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-fg">
          <UserPlus className="w-4 h-4 text-brand" />
          <span>Invite a member</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Mobile</span>
            <input inputMode="tel" value={mobile} onChange={e => setMobile(e.target.value)} placeholder="98765 43210" className={inputClass} />
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Email {mobile.trim() && PHONE_LOGIN_ON ? '(optional)' : ''}</span>
            <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="resident@gmail.com" className={inputClass} />
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Name</span>
            <input value={fullName} onChange={e => setFullName(e.target.value)} placeholder="Optional" className={inputClass} />
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Role *</span>
            <select value={role} onChange={e => setRole(e.target.value as SocietyRole)} className={inputClass}>
              {/* 049: only the Secretary, Chairman or society admin invites into a committee role */}
              {ROLE_OPTIONS.filter(r => canChangeRoles || r.value === 'resident_owner' || r.value === 'resident_tenant')
                .map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Flat {isResidentRole ? '*' : '(optional)'}</span>
            <select value={unitId} onChange={e => setUnitId(e.target.value)} className={inputClass}>
              <option value="">{units.length === 0 ? 'Add flats first' : 'Select flat'}</option>
              {sortedUnits.map(u => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
            </select>
          </label>
        </div>

        <button
          type="submit"
          disabled={sending}
          className="w-full py-2.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
        >
          {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
          <span>{sending ? 'Saving…' : 'Save invite'}</span>
        </button>
      </form>
      )}

      {/* Invite a Manager (052): approvers only */}
      {canGovern && (
        planHasManager === false ? (
          <div className="p-3 rounded-xl bg-surface border border-border flex flex-wrap items-center justify-between gap-2">
            <span className="text-fg-muted">A Manager needs the Basic or Pro plan.</span>
            {onGoPlan && <button type="button" onClick={onGoPlan} className="text-brand font-semibold hover:underline cursor-pointer">See plans</button>}
          </div>
        ) : planHasManager === true && (
          showManager ? (
            <form onSubmit={inviteManager} className="p-5 rounded-xl bg-surface border border-border space-y-4">
              <div className="flex items-center gap-2 font-semibold text-fg"><UserPlus className="w-4 h-4 text-brand" /> Invite a Manager</div>
              <p className="text-fg-muted">Society staff or an agency. They do the day-to-day work; the committee approves what they make.</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="space-y-1"><span className="block text-fg-muted font-medium">Email *</span>
                  <input type="email" value={mgrEmail} onChange={e => setMgrEmail(e.target.value)} placeholder="manager@gmail.com" className={inputClass} /></label>
                <label className="space-y-1"><span className="block text-fg-muted font-medium">Name</span>
                  <input value={mgrName} onChange={e => setMgrName(e.target.value)} placeholder="Optional" className={inputClass} /></label>
                <label className="space-y-1"><span className="block text-fg-muted font-medium">Access until</span>
                  <input type="date" value={mgrUntil} onChange={e => setMgrUntil(e.target.value)} className={inputClass} /></label>
              </div>
              <div className="flex gap-2">
                <button type="submit" disabled={mgrBusy} className="px-4 py-2.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-50">
                  {mgrBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />} Save invite
                </button>
                <button type="button" onClick={() => setShowManager(false)} className="px-3 py-2.5 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
              </div>
            </form>
          ) : (
            <button type="button" onClick={() => setShowManager(true)} className="flex items-center gap-1.5 text-brand font-semibold hover:underline cursor-pointer">
              <UserPlus className="w-4 h-4" /> Invite a Manager
            </button>
          )
        )
      )}

      {/* Members: one row per person, with a tick for each post */}
      <div className="space-y-2">
        {people.length === 0 && !loading ? (
          <EmptyState icon={Users} title="No members yet" description="Invite residents and committee members, or share the joining link below." />
        ) : (
          <div className="rounded-xl bg-surface border border-border divide-y divide-border">
            <div className="hidden md:grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_repeat(4,5.5rem)_2.5rem] items-center gap-2 px-4 py-2 text-xs font-medium text-fg-muted">
              <span>Member</span><span>Flat</span>
              {POSTS.map(p => <span key={p.value} className="text-center">{p.label}</span>)}
              <span />
            </div>
            {people.map(person => {
              const post = person.committee?.role;
              const name = person.name;
              const open = moreFor === person.user_id;
              const managerOnly = Boolean(person.manager) && !person.committee;
              // flats only: a Manager row has its own Remove (the committee's), not "Remove from flat"
              const residentRows = person.rows.filter(r => !COMMITTEE_ROLES.includes(r.role) && r.role !== 'manager');
              const hasMore = (person.committee && (canChooseAccountant || (canManage && units.length > 0)))
                || (removesMembers && person.user_id !== currentUserId && residentRows.length > 0);
              return (
                <div key={person.user_id} className="px-4 py-3 space-y-2">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_repeat(4,5.5rem)_2.5rem] items-center gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-fg truncate flex items-center gap-2">
                        {name}
                        {post === 'society_admin' && <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-brand-soft text-brand-ink">Admin</span>}
                        {person.committee?.is_accountant && <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-warning-soft text-warning">Does the society&apos;s work</span>}
                        {person.manager && <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-brand-soft text-brand-ink">Manager · {person.manager.access_until ? `until ${fmtDay(person.manager.access_until)}` : 'no end date'}</span>}
                      </div>
                      <div className="text-fg-muted truncate">{contactLine(person.profile)}</div>
                    </div>
                    <div className="text-fg md:order-none order-first hidden md:block">
                      {person.flats.length === 0 ? <span className="text-fg-subtle">—</span>
                        : person.flats.map(f => <div key={f.unit_id}>{unitLabel(f.unit_id)} <span className="text-fg-muted">· {f.tenant ? 'Tenant' : 'Owner'}</span></div>)}
                    </div>
                    {/* phone: the flat and the More button sit right of the name */}
                    <div className="md:hidden text-right text-fg-muted">
                      {person.flats.map(f => unitLabel(f.unit_id)).join(', ') || '—'}
                    </div>
                    {managerOnly ? POSTS.map(p => <span key={p.value} className="hidden md:block" />) : POSTS.map(p => {
                      const on = post === p.value;
                      return (
                        <label key={p.value} className="hidden md:flex justify-center">
                          <input type="checkbox" checked={on} disabled={!canChangeRoles}
                            aria-label={`${name} is ${p.label}`}
                            onChange={() => changeRole(person.committee ?? person.rows[0], on ? REMOVE : p.value)}
                            className="w-4 h-4 accent-brand cursor-pointer disabled:cursor-default" />
                        </label>
                      );
                    })}
                    <div className="hidden md:flex justify-end">
                      {removesManager && person.manager && (
                        <button type="button" onClick={() => deactivateMember(person.manager!)} aria-label={`Remove Manager ${name}`}
                          className="p-1.5 rounded-lg text-danger hover:bg-danger-soft cursor-pointer"><XCircle className="w-4 h-4" /></button>
                      )}
                      {hasMore && (
                        <button type="button" onClick={() => setMoreFor(open ? null : person.user_id)} aria-expanded={open}
                          aria-label={`More for ${name}`} className="p-1.5 rounded-lg text-fg-muted hover:bg-surface-muted cursor-pointer">
                          <MoreHorizontal className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* phone: the posts as a row of ticks, then More */}
                  <div className="md:hidden flex flex-wrap items-center gap-x-4 gap-y-2">
                    {!managerOnly && POSTS.map(p => {
                      const on = post === p.value;
                      return (
                        <label key={p.value} className="flex items-center gap-1.5 text-fg">
                          <input type="checkbox" checked={on} disabled={!canChangeRoles}
                            onChange={() => changeRole(person.committee ?? person.rows[0], on ? REMOVE : p.value)}
                            className="w-4 h-4 accent-brand" />
                          {p.label}
                        </label>
                      );
                    })}
                    {removesManager && person.manager && (
                      <button type="button" onClick={() => deactivateMember(person.manager!)} className="flex items-center gap-1 text-danger hover:underline cursor-pointer">
                        <XCircle className="w-3.5 h-3.5" /> Remove Manager
                      </button>
                    )}
                    {hasMore && (
                      <button type="button" onClick={() => setMoreFor(open ? null : person.user_id)} className="ml-auto text-brand cursor-pointer">
                        {open ? 'Less' : 'More'}
                      </button>
                    )}
                  </div>

                  {open && (
                    <div className="p-3 rounded-lg bg-surface-muted space-y-3">
                      {person.committee && canChooseAccountant && (
                        <label className="flex items-start gap-2 text-fg cursor-pointer">
                          <input type="checkbox" className="mt-0.5" checked={person.committee.is_accountant}
                            onChange={e => setAccountant(person.committee!, e.target.checked)} />
                          <span><span className="font-medium">Does the society&apos;s work</span>
                            <span className="block text-fg-muted">Gets the Manager&apos;s screens. What they make, the other committee members approve.</span></span>
                        </label>
                      )}
                      {person.committee && canManage && units.length > 0 && (
                        ownFlatFor === person.committee.id ? (
                          <div className="flex flex-wrap items-end gap-2">
                            <p className="w-full text-fg-muted">Lives in the society too? Send {name} an invite for their flat; when they accept it, &quot;My flat&quot; shows its bills and receipts.</p>
                            <select aria-label="Their flat" value={ownFlatUnit} onChange={e => setOwnFlatUnit(e.target.value)} className={cn(fieldClass, 'h-9 w-auto text-sm')}>
                              <option value="">Select flat</option>
                              {sortedUnits.map(u => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
                            </select>
                            <select aria-label="Owner or tenant" value={ownFlatRole} onChange={e => setOwnFlatRole(e.target.value as OwnFlatRole)} className={cn(fieldClass, 'h-9 w-auto text-sm')}>
                              <option value="resident_owner">Owner</option>
                              <option value="resident_tenant">Tenant</option>
                            </select>
                            <button type="button" onClick={() => sendOwnFlatInvite(person.committee!)} disabled={ownFlatBusy}
                              className="h-9 flex items-center gap-1 px-3 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50">
                              {ownFlatBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />} Send invite
                            </button>
                            <button type="button" onClick={() => setOwnFlatFor(null)} className="h-9 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
                          </div>
                        ) : (
                          <button type="button" onClick={() => openOwnFlat(person.committee!)} className="flex items-center gap-1 text-brand hover:underline cursor-pointer">
                            <Home className="w-3.5 h-3.5" /> Add their own flat
                          </button>
                        )
                      )}
                      {removesMembers && person.user_id !== currentUserId && residentRows.map(r => (
                        <button key={r.id} type="button" onClick={() => deactivateMember(r)} className="flex items-center gap-1 text-danger hover:underline cursor-pointer">
                          <XCircle className="w-3.5 h-3.5" /> Remove from flat {unitLabel(r.unit_id)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {canChangeRoles && people.length > 0 && (
          <p className="text-xs text-fg-subtle">Tick a post to give it; the person who held it becomes a Committee member. Untick it to take them off the committee (their flat stays).</p>
        )}
      </div>

      {/* Pending invites */}
      {invites.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold text-fg-muted text-xs">Pending invites</h3>
          {invites.map(inv => (
            <div key={inv.id} className="p-3 rounded-xl bg-surface border border-border flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-fg truncate">{inv.full_name || inv.email || formatMobile(inv.mobile)}</div>
                <div className="text-fg-muted truncate">{[inv.mobile ? formatMobile(inv.mobile) : null, inv.email].filter(Boolean).join(' · ')} • {roleLabel(inv.role)}{inv.role === 'manager' ? (inv.access_until ? ` • until ${fmtDay(inv.access_until)}` : '') : ` • Flat ${unitLabel(inv.unit_id)}`}</div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <a
                  href={whatsappLink(inviteText({
                    societyName: societyName ?? 'Our society',
                    inviteeName: inv.full_name,
                    role: roleLabel(inv.role),
                    email: inv.email,
                    mobile: inv.mobile,
                    flat: inv.unit_id ? unitLabel(inv.unit_id) : null,
                    appUrl: typeof window !== 'undefined' ? window.location.origin : '',
                  }))}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-success hover:text-success"
                >
                  <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                </a>
                <button onClick={() => revokeInvite(inv.id)} className="flex items-center gap-1 text-danger hover:text-danger cursor-pointer">
                  <XCircle className="w-3.5 h-3.5" /> Revoke
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <JoinLinkCard societyId={societyId} societyName={societyName} canChange={canGovern} planEnded={planEnded} />

      {/* Committee history (045) */}
      <div className="rounded-xl bg-surface border border-border">
        <button type="button" onClick={openHistory} aria-expanded={historyOpen}
          className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left font-semibold text-fg cursor-pointer">
          Committee history
          <span className="text-xs font-normal text-fg-subtle">{historyOpen ? 'Hide' : 'Who held which post, and when'}</span>
        </button>
        {historyOpen && (
          <ul className="border-t border-border divide-y divide-border">
            {history === null && <li className="px-4 py-3 text-fg-muted">Loading…</li>}
            {history?.length === 0 && <li className="px-4 py-3 text-fg-muted">No committee changes yet.</li>}
            {history?.map((t, i) => (
              <li key={i} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <span><span className="font-medium text-fg">{roleLabel(t.role)}</span> <span className="text-fg-muted">· {t.name}</span></span>
                <span className="text-xs text-fg-subtle tabular-nums">{fmtDay(t.from_date)} – {t.to_date ? fmtDay(t.to_date) : 'today'}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

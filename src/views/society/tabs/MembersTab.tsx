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
import { Users, UserPlus, Mail, AlertCircle, CheckCircle2, Loader2, XCircle, MessageCircle, Home } from 'lucide-react';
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

const roleLabel = (role: string) => ROLE_OPTIONS.find(r => r.value === role)?.label ?? role;

interface MemberRow {
  id: string;
  role: SocietyRole;
  unit_id: string | null;
  user_id: string;
  is_active: boolean;
  is_accountant: boolean;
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
  /** called after an Accountant switch or a role change, so the menu can refresh */
  onAccountantChanged?: (userId: string) => void;
}

/** posts held by one person at a time (045) */
const SINGLE_POSTS: SocietyRole[] = ['secretary', 'chairman', 'treasurer'];
const COMMITTEE_CHOICES: { value: SocietyRole; label: string }[] = [
  { value: 'secretary', label: 'Secretary' },
  { value: 'chairman', label: 'Chairman' },
  { value: 'treasurer', label: 'Treasurer' },
  { value: 'committee_member', label: 'Committee member' },
  { value: 'society_admin', label: 'Society admin' },
];
const REMOVE = '__remove';

interface Term { user_id: string; name: string; role: SocietyRole; from_date: string; to_date: string | null }
const fmtDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

const COMMITTEE_ROLES: SocietyRole[] = ['society_admin', 'secretary', 'chairman', 'treasurer', 'committee_member'];

export const MembersTab: React.FC<MembersTabProps> = ({ societyId, societyName, currentUserId, units, canChooseAccountant = false, canManage = false, canChangeRoles = false, onAccountantChanged }) => {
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

  const unitLabel = (id: string | null | undefined) => units.find(u => u.id === id)?.unit_number ?? '—';
  const isResidentRole = role === 'resident_owner' || role === 'resident_tenant';

  const load = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    const [mRes, iRes] = await Promise.all([
      supabase
        .from('society_memberships')
        .select('id, role, unit_id, user_id, is_active, is_accountant, profiles:user_id (full_name, email, phone)')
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
          'They sign up at Sahvaas with this email, verify it and tap Accept on the invitation. Use "WhatsApp" below to send them the link.'
    );
    setEmail('');
    setMobile('');
    setFullName('');
    setUnitId('');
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
    const { error: updErr } = await supabase.from('member_invites').update({ status: 'revoked' }).eq('id', id);
    if (updErr) setError(updErr.message);
    load();
  };

  const setAccountant = async (m: MemberRow, on: boolean) => {
    if (!supabase) return;
    const { error: rpcErr } = await supabase.rpc('set_accountant', { p_society_id: societyId, p_user_id: m.user_id, p_on: on });
    if (rpcErr) return setError(rpcErr.message);
    setError(null);
    setNotice(on ? `${m.profiles?.full_name ?? 'The member'} now keeps the books in Sahvaas.` : `${m.profiles?.full_name ?? 'The member'} no longer keeps the books.`);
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
    if (!(await confirmDialog({ title: `Remove ${m.profiles?.full_name ?? 'this member'} from the society?`, body: 'They lose access to this society in Sahvaas.', confirmText: 'Remove member', tone: 'danger' }))) return;
    // 049: memberships change only through functions (a committee admin can no longer write the table)
    const { error: rpcErr } = await supabase.rpc('remove_member', { p_membership_id: m.id });
    if (rpcErr) setError(rpcErr.message);
    load();
  };

  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  return (
    <div className="space-y-6 text-sm">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Members</h2>
        <p className="text-fg-muted">{members.length} active members • {invites.length} pending invites</p>
      </div>

      <JoinLinkCard societyId={societyId} societyName={societyName} canChange={canManage} />

      {/* Invite form */}
      <form onSubmit={handleInvite} className="p-5 rounded-xl bg-surface border border-border space-y-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-fg">
          <UserPlus className="w-4 h-4 text-brand" />
          <span>Invite a Member</span>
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
              <option value="">{units.length === 0 ? 'Import flats first' : 'Select flat'}</option>
              {[...units]
                .sort((a, b) => a.unit_number.localeCompare(b.unit_number, undefined, { numeric: true }))
                .map(u => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
            </select>
          </label>
        </div>

        <button
          type="submit"
          disabled={sending}
          className="w-full py-2.5 rounded-lg bg-brand hover:bg-brand-hover text-on-brand font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
        >
          {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
          <span>{sending ? 'Saving…' : 'Save Invite'}</span>
        </button>
      </form>

      {/* Pending invites */}
      {invites.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-semibold text-fg-muted text-xs">Pending Invites</h3>
          {invites.map(inv => (
            <div key={inv.id} className="p-3 rounded-xl bg-surface border border-border flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-fg truncate">{inv.full_name || inv.email || formatMobile(inv.mobile)}</div>
                <div className="text-fg-muted truncate">{[inv.mobile ? formatMobile(inv.mobile) : null, inv.email].filter(Boolean).join(' · ')} • {roleLabel(inv.role)} • Flat {unitLabel(inv.unit_id)}</div>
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

      {/* Members */}
      <div className="space-y-2">
        <h3 className="font-semibold text-fg-muted text-xs">Active Members</h3>
        {canChooseAccountant && (
          <p className="text-fg-subtle">
            An outside CA or accountant is invited from CA &amp; auditor and never joins the society. If a committee member keeps the books themselves, tick Keeps the books: they get the books screens (ledgers, bill types, opening balance, assets, bank match and year close). Another committee member approves what they submit.
          </p>
        )}
        {members.length === 0 && !loading ? (
          <EmptyState icon={Users} title="No Members Yet" description="Invite residents and committee members using the form above." />
        ) : (
          <div className="rounded-xl bg-surface border border-border divide-y divide-border">
            {members.map(m => (
              <div key={m.id} className="p-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-fg truncate">{m.profiles?.full_name ?? 'Unknown'}</div>
                  <div className="text-fg-muted truncate">{contactLine(m.profiles)}</div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  {canChangeRoles ? (
                    COMMITTEE_ROLES.includes(m.role) ? (
                      <select aria-label={`Role of ${m.profiles?.full_name ?? 'member'}`} value={m.role} onChange={e => changeRole(m, e.target.value)}
                        className={cn(fieldClass, 'h-9 w-auto text-sm')}>
                        {COMMITTEE_CHOICES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                        <option value={REMOVE}>Take off committee</option>
                      </select>
                    ) : (
                      <>
                        <span className="px-2 py-0.5 rounded-lg text-xs font-medium bg-brand-soft text-brand-ink">{roleLabel(m.role)}</span>
                        <select aria-label={`Add ${m.profiles?.full_name ?? 'member'} to the committee`} value="" onChange={e => changeRole(m, e.target.value)}
                          className={cn(fieldClass, 'h-9 w-auto text-sm text-fg-muted')}>
                          <option value="">Add to committee…</option>
                          {COMMITTEE_CHOICES.map(c => <option key={c.value} value={c.value}>As {c.label}</option>)}
                        </select>
                      </>
                    )
                  ) : (
                    <span className="px-2 py-0.5 rounded-lg text-xs font-medium bg-brand-soft text-brand-ink">{roleLabel(m.role)}</span>
                  )}
                  {COMMITTEE_ROLES.includes(m.role) && (canChooseAccountant ? (
                    <label className="flex items-center gap-1 text-fg cursor-pointer" title="Keeps the books in Sahvaas (ledgers, opening balance, bank match, year close)">
                      <input type="checkbox" checked={m.is_accountant} onChange={e => setAccountant(m, e.target.checked)} /> Keeps the books
                    </label>
                  ) : m.is_accountant && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-warning-soft text-warning">Keeps the books</span>
                  ))}
                  <span className="text-fg-muted w-14 text-right">{m.unit_id ? unitLabel(m.unit_id) : '—'}</span>
                  {canManage && COMMITTEE_ROLES.includes(m.role) && units.length > 0 && (
                    <button type="button" onClick={() => openOwnFlat(m)} aria-expanded={ownFlatFor === m.id}
                      className="flex items-center gap-1 text-brand hover:underline cursor-pointer" title="Invite them as the owner or tenant of their own flat">
                      <Home className="w-3.5 h-3.5" /> Add own flat
                    </button>
                  )}
                  {/* committee members leave through "Take off committee", which keeps a Secretary or Chairman */}
                  {m.user_id !== currentUserId && !COMMITTEE_ROLES.includes(m.role) && (
                    <button onClick={() => deactivateMember(m)} className="text-fg-subtle hover:text-danger cursor-pointer" title="Remove member">
                      <XCircle className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
              {ownFlatFor === m.id && (
                <div className="flex flex-wrap items-end gap-2 p-3 rounded-lg bg-surface-muted">
                  <p className="w-full text-fg-muted">
                    {m.profiles?.full_name ?? 'This member'} also lives in the society? Send them an invite for their flat. When they accept it, &quot;My flat&quot; shows their bills, payments and receipts.
                  </p>
                  <label className="space-y-1">
                    <span className="block text-fg-muted font-medium">Flat</span>
                    <select aria-label="Their flat" value={ownFlatUnit} onChange={e => setOwnFlatUnit(e.target.value)} className={cn(fieldClass, 'h-9 w-auto text-sm')}>
                      <option value="">Select flat</option>
                      {[...units]
                        .sort((a, b) => a.unit_number.localeCompare(b.unit_number, undefined, { numeric: true }))
                        .map(u => <option key={u.id} value={u.id}>{u.unit_number}</option>)}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="block text-fg-muted font-medium">As</span>
                    <select aria-label="Owner or tenant" value={ownFlatRole} onChange={e => setOwnFlatRole(e.target.value as OwnFlatRole)} className={cn(fieldClass, 'h-9 w-auto text-sm')}>
                      <option value="resident_owner">Owner</option>
                      <option value="resident_tenant">Tenant</option>
                    </select>
                  </label>
                  <button type="button" onClick={() => sendOwnFlatInvite(m)} disabled={ownFlatBusy}
                    className="h-9 flex items-center gap-1 px-3 rounded-lg bg-brand hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50">
                    {ownFlatBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />} Send invite
                  </button>
                  <button type="button" onClick={() => setOwnFlatFor(null)} className="h-9 px-3 rounded-lg text-fg-muted hover:text-fg cursor-pointer">Cancel</button>
                </div>
              )}
              </div>
            ))}
          </div>
        )}
      </div>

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

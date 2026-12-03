'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useAuth, COMMITTEE_ROLES } from '../../context/AuthContext';
import { supabase } from '../../lib/supabase/client';
import { contactText } from '../../lib/mobile';
import { AuditTrail } from '../../components/AuditTrail';
import { WorkspaceSelector } from '../../components/WorkspaceSelector';
import { EmptyState } from '../../components/EmptyState';
import { UnitsTab } from './tabs/UnitsTab';
import { MembersTab } from './tabs/MembersTab';
import { SettingsTab } from './tabs/SettingsTab';
import { BillingTab } from './tabs/BillingTab';
import { PaymentsTab } from './tabs/PaymentsTab';
import { FinancialReports } from '../../components/FinancialReports';
import { DocumentsVault } from '../../components/DocumentsVault';
import { NoticesTab } from './tabs/NoticesTab';
import { ComplaintsTab } from './tabs/ComplaintsTab';
import { ExpensesTab } from './tabs/ExpensesTab';
import { ProfessionalsTab } from './tabs/ProfessionalsTab';
import { AssetRegister } from '../../components/AssetRegister';
import { BankReconciliation } from '../../components/BankReconciliation';
import { AdjustmentsPanel } from '../../components/AdjustmentsPanel';
import { OpeningBalanceReview } from '../../components/OpeningBalanceReview';
import { BooksImportReview } from '../../components/BooksImportReview';
import { JoinRequests } from '../../components/JoinRequests';
import { NotificationBell } from '../../components/NotificationBell';
import { OpeningBalanceEditor } from '../../components/OpeningBalanceEditor';
import { ChartOfAccounts } from '../../components/ChartOfAccounts';
import { PartyLedgers } from '../../components/PartyLedgers';
import { BillTypes } from '../../components/BillTypes';
import { canChangeCommitteeRoles, canGovern as roleCanGovern, committeeMode, committeeRow, readWorkMode, saveWorkMode, type WorkMode } from '../../lib/committee-mode';
import { societyNav, societyTabFor, GROUP_LABELS, PHONE_BAR, MONEY_TABS, type SocietyTab } from '../../lib/society-nav';
import { HomeCards } from '../../components/HomeCards';
import { toast } from '../../components/ui/feedback';
import { targetFor, societyRoute, queuedReady, missMeansDone } from '../../lib/notification-target';
import { CommitteeHome } from '../../components/committee/CommitteeHome';
import { PollsList } from '../../components/PollsList';
import { StaffRegister } from '../../components/StaffRegister';
import { FlatRequests, RequestsWaiting } from '../../components/FlatRequests';
import { PendingVendorBills } from '../../components/PendingVendorBills';
import { PriorYearEditor } from '../../components/PriorYearEditor';
import { YearClosePanel } from '../../components/year-close/YearClosePanel';
import { FeatureGate, PlanBilling } from '../../components/PlanBilling';
import { featurePlan } from '../../lib/billing';
import { isLapsed, planBanner as planBannerFor } from '../../lib/plan-state';
import { todayIST } from '../../lib/payment-details';
import {
  Unit,
  Bill,
  Expense,
  Notice,
  Complaint,
  SocietyPlan,
} from '../../types/database';
import {
  Home,
  Users,
  Building2,
  CreditCard,
  ReceiptIndianRupee as Receipt,
  Landmark,
  FolderLock,
  FileText,
  MessageSquare,
  Briefcase,
  BarChart3,
  Settings,
  LogOut,
  RefreshCw,
  QrCode,
  ChevronRight,
  Menu,
  Boxes,
  Scale,
  Gem,
  ListChecks,
  ListTree,
  Tags,
  BookOpen,
  Vote,
  IdCard,
  FileSignature,
  Plus,
  ScrollText,
} from 'lucide-react';
import { Link, useRouter } from '../../router/RouterContext';
import { needsPicker } from '../../lib/society-picker';
import { SignOutMenu, LogoutEverywhereButton } from '../../components/SignOutMenu';
import { nextSetupStep, type SetupStatus } from '../../lib/setup';
import { PWAInstallButton } from '../../components/PWAInstallButton';
import { Logo, LogoMark } from '../../components/ui/Logo';
import { Button, IconButton, buttonClass } from '../../components/ui/Button';
import { Card, CardHeader } from '../../components/ui/Card';
import { Badge } from '../../components/ui/Badge';
import { PageHeader } from '../../components/ui/PageHeader';
import { cn } from '../../components/ui/cn';
import { PeriodProvider } from '../../context/PeriodContext';
import { PeriodButton } from '../../components/PeriodButton';
import { PeriodLine } from '../../components/PeriodStrip';

type Tab = SocietyTab;

const ICONS: Record<SocietyTab, React.ComponentType<{ className?: string }>> = {
  home: Home, approvals: ListChecks, flats: Building2, members: Users, billing: CreditCard, payments: QrCode,
  expenses: Receipt, documents: FolderLock, notices: FileText, polls: Vote, staff: IdCard, requests: FileSignature, complaints: MessageSquare, professionals: Briefcase,
  reports: BarChart3, settings: Settings, plan: Gem,
  ledgers: ListTree, billtypes: Tags, opening: BookOpen, assets: Boxes, bank: Landmark, audit: Scale, audittrail: ScrollText,
};

// List screens fetch the latest N rows; totals come from society_summary() (no API row cap)
const LIST_LIMIT = 500;

/** Writes ?tab= without a navigation; Home is the bare /society. */
function writeTabToUrl(tab: string) {
  const url = new URL(window.location.href);
  if (tab === 'home') url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  window.history.replaceState(window.history.state, '', url);
}

const SETUP_LABELS: Record<string, string> = {
  society: 'add the society details', flats: 'add your flats', maintenance: 'set the maintenance charge',
  upi: "add the society's UPI ID so residents can pay", owners: 'add flat owners',
};

const initials = (name?: string | null) => (name ?? '').trim().split(/\s+/).slice(0, 2).map(w => w[0] ?? '').join('') || 'Me';

const PHONE_LABELS: Partial<Record<SocietyTab, string>> = { home: 'Home', billing: 'Bills', payments: 'Payments', complaints: 'Complaints' };

/** "Good morning" by the device clock; set after mount so the server render does not guess the hour. */
function useGreeting() {
  const [g, setG] = useState<{ hello: string; today: string }>({ hello: 'Welcome back', today: '' });
  useEffect(() => {
    const now = new Date();
    const h = now.getHours();
    setG({
      hello: h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening',
      today: now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }),
    });
  }, []);
  return g;
}

interface SocietySummary {
  units: number; members: number; billed: number; collected: number; outstanding: number; overdue_flats: number;
  bills: number; pending_payments: number; pending_expenses: number; open_complaints: number; upi_configured: boolean | null;
}

export const SocietyDashboardPage: React.FC = () => {
  const {
    user,
    profile,
    activeSociety,
    societyMemberships,
    professionalGrants,
    logout,
    refreshUserData,
    isPlatformOwner,
    selectSociety,
  } = useAuth();
  // more than one society or CA workspace: the phone bar keeps the switcher
  const { navigate } = useRouter();
  const picker = needsPicker(societyMemberships, professionalGrants);
  const manyWorkspaces = new Set(societyMemberships.map(m => m.society_id)).size + professionalGrants.length > 1;

  // A secretary who also owns a flat has two memberships: show the committee one here
  const committeeMembership = committeeRow(societyMemberships, activeSociety?.id);
  const societyId = activeSociety?.id;
  const role = committeeMembership?.role;
  const isManager = role === 'manager';
  const managerEnded = Boolean(committeeMembership?.ended);
  const roleName = role?.replace('_', ' ') || 'Member';
  // Phase 2D: the Accountant keeps the books, so the accounting screens appear only for them (and the Manager)
  const isAccountant = Boolean(committeeMembership?.is_accountant) || isManager;

  // What this person may do here (migration 052): asked once per society. A Manager is checked with
  // is_valid_manager; society_has_worker raises for a Manager, so only committee roles call it.
  const [hasWorker, setHasWorker] = useState<boolean | null>(null);
  const [managerValid, setManagerValid] = useState<boolean | null>(null);
  // the society the two answers above belong to (they are reset in an effect, so for one render they can be the last society's)
  const [modeSociety, setModeSociety] = useState<string | null>(null);
  useEffect(() => {
    setHasWorker(null);
    setManagerValid(null);
    setModeSociety(null);
    if (!supabase || !societyId || !role) return;
    let live = true;
    if (role === 'manager') {
      if (managerEnded) { setManagerValid(false); setModeSociety(societyId); return; }
      supabase.rpc('is_valid_manager', { p_society_id: societyId }).then(({ data }) => { if (live) { setManagerValid(data === true); setModeSociety(societyId); } });
    } else {
      supabase.rpc('society_has_worker', { p_society_id: societyId }).then(({ data }) => { if (live) { setHasWorker(data === true); setModeSociety(societyId); } });
    }
    return () => { live = false; };
  }, [societyId, role, managerEnded]);
  const modeReady = !role || (isManager ? managerValid !== null : hasWorker !== null);
  const mode = committeeMode({ role: role ?? 'resident_owner', ticked: Boolean(committeeMembership?.is_accountant), societyHasWorker: hasWorker === true, planHasManager: managerValid === true });
  // Approve (the committee's side) or Work: remembered per society, Approve by default
  const [workPick, setWorkPick] = useState<WorkMode>('approve');
  useEffect(() => { if (societyId) setWorkPick(readWorkMode(societyId)); }, [societyId]);
  // "See the whole society" on the committee Home opens today's dashboard, view only
  const [seeAll, setSeeAll] = useState(false);
  useEffect(() => { setSeeAll(false); }, [societyId]);
  const chooseMode = (m: WorkMode) => { setSeeAll(false); setWorkPick(m); if (societyId) saveWorkMode(societyId, m); };
  // The Sahvaas plan (society_plan). A lapsed society (054: trial or renewal grace over, nothing paid) is view-only:
  // reading, export and download stay, every create / edit control goes, and only Plan & billing still works.
  const [plan, setPlan] = useState<SocietyPlan | null>(null);
  // the platform owner (no committee role) keeps every write control: the database lets the platform admin write
  const planLapsed = isLapsed(plan) && Boolean(role);
  // no committee row (the platform owner looking in): today's full view
  const canDoWork = !role || (mode.showSwitch ? workPick === 'work' : mode.canWork);
  const viewOnly = !canDoWork || planLapsed;
  const canDecide = (!role || mode.canApprove) && !planLapsed;
  // plan, settings, approvals and payments follow the role, not the Approve / Work switch
  const canGovern = !role || roleCanGovern(role);
  // what an approver may change outside Plan & billing: nothing while the plan has ended
  const governWrites = canGovern && !planLapsed;
  // the Accountant's books screens: closed too while the plan has ended
  const keepsBooks = isAccountant && !planLapsed;
  // the committee's simple Home: Secretary, Chairman, Treasurer and Society Admin, unless they chose Work or the whole
  // society. A lapsed society has nothing to approve: approvers land on the dashboard, with the plan banner.
  const showCommitteeHome = Boolean(role) && mode.landing === 'inbox' && !(mode.showSwitch && workPick === 'work') && !seeAll && !planLapsed;
  const navMode: WorkMode = role && canDoWork ? 'work' : 'approve';
  // a Manager whose access ended or whose society is not on Basic / Pro sees only "Plan ended"
  const planEnded = isManager && managerValid === false;
  // A committee member who also lives in a flat can jump to their own flat's page
  const hasFlat = societyMemberships.some(m => activeSociety && m.society_id === activeSociety.id && m.is_active && m.unit_id);
  const NAV_ITEMS = societyNav({ isAccountant, mode: navMode, canGovern }).map(item => ({ ...item, icon: ICONS[item.id] }));

  const [activeTab, setActiveTab] = useState<Tab>('home');
  const greeting = useGreeting();
  // Flats & residents (spec 9.3): flats, members and owner change on one screen
  const [flatsView, setFlatsView] = useState<'flats' | 'members'>('flats');
  const [showMore, setShowMore] = useState(false);

  const [units, setUnits] = useState<Unit[]>([]);
  const [bills, setBills] = useState<Bill[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [complaints, setComplaints] = useState<Complaint[]>([]);
  const [summary, setSummary] = useState<SocietySummary | null>(null);
  const [approvalsCount, setApprovalsCount] = useState(0);
  const [loading, setLoading] = useState<boolean>(true);

  // Fetch real records for the active society
  const loadSocietyData = useCallback(async () => {
    if (!activeSociety || !supabase || !modeReady || planEnded) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const [uRes, bRes, eRes, nRes, cRes, sRes, aRes, oRes, jRes] = await Promise.all([
        supabase.from('units').select('*').eq('society_id', activeSociety.id).order('unit_number').limit(1000),
        supabase.from('bills').select('*').eq('society_id', activeSociety.id).order('bill_date', { ascending: false }).limit(LIST_LIMIT),
        supabase.from('expenses').select('*').eq('society_id', activeSociety.id).order('created_at', { ascending: false }).limit(LIST_LIMIT),
        supabase.from('notices').select('*').eq('society_id', activeSociety.id).order('published_at', { ascending: false }).limit(200),
        supabase.from('complaints').select('*').eq('society_id', activeSociety.id).order('created_at', { ascending: false }).limit(LIST_LIMIT),
        supabase.rpc('society_summary', { p_society_id: activeSociety.id }),
        // Approvals: CA adjustments waiting, and the opening balance once the CA submits it
        supabase.from('adjustment_proposals').select('id', { count: 'exact', head: true }).eq('society_id', activeSociety.id).eq('status', 'pending'),
        supabase.from('opening_balances').select('status').eq('society_id', activeSociety.id).maybeSingle(),
        // ...and people who asked to join through the joining link (031)
        supabase.from('join_requests').select('id', { count: 'exact', head: true }).eq('society_id', activeSociety.id).eq('status', 'pending'),
      ]);

      if (uRes.data) setUnits(uRes.data);
      if (bRes.data) setBills(bRes.data);
      if (eRes.data) setExpenses(eRes.data);
      if (nRes.data) setNotices(nRes.data);
      if (cRes.data) setComplaints(cRes.data);
      setSummary((sRes.data as SocietySummary) ?? null);
      setApprovalsCount((aRes.count ?? 0) + (jRes.count ?? 0) + (oRes.data?.status === 'submitted' ? 1 : 0));
    } catch (err) {
      console.warn('Error querying society records:', err);
    } finally {
      setLoading(false);
    }
  }, [activeSociety, modeReady, planEnded]);

  useEffect(() => {
    loadSocietyData();
  }, [loadSocietyData]);

  const loadPlan = useCallback(async () => {
    if (!supabase || !activeSociety || !modeReady || planEnded) return setPlan(null);
    const { data } = await supabase.rpc('society_plan', { p_society_id: activeSociety.id });
    setPlan((data as SocietyPlan | null) ?? null);
  }, [activeSociety, modeReady, planEnded]);

  useEffect(() => {
    loadPlan();
  }, [loadPlan]);

  // plan ended, renewal unpaid, or the trial's last week; "See plans →" only for those who can choose a plan
  const planBanner = planBannerFor(plan, todayIST(), canGovern);

  const goTo = (tab: Tab) => {
    // "members" is a part of Flats & residents now
    // the menu's Flats & residents opens on Flats; a members link opens Members
    if (tab === 'members') setFlatsView('members');
    else if (tab === 'flats') setFlatsView('flats');
    setActiveTab(tab === 'members' ? 'flats' : tab);
    setShowMore(false);
    // the URL keeps your place: refresh, back and a shared link open this screen (brief section 7)
    writeTabToUrl(tab);
  };

  const showFlatsView = (v: 'flats' | 'members') => {
    setFlatsView(v);
    writeTabToUrl(v);
  };

  // A notification's link names a screen; residents' "bills" is the committee's Maintenance Billing
  const openTabFor = (link: string) => {
    if (link === 'members') return goTo('members');
    const tab = societyTabFor(link);
    if (NAV_ITEMS.some(item => item.id === tab)) goTo(tab);
  };
  // A notification about one item: the approver's Home opens it, a bill in Vendor bills is shown and highlighted
  // (a lapsed society has no committee Home: the notification opens its screen)
  const homeFor = (pick: WorkMode) => Boolean(role) && mode.landing === 'inbox' && !(mode.showSwitch && pick === 'work') && !planLapsed;
  const [pendingOpen, setPendingOpen] = useState<{ link: string; refId: string } | null>(null);
  const [focusBill, setFocusBill] = useState<string | null>(null);
  const [queued, setQueued] = useState<{ link: string; refId?: string | null; society: string } | null>(null);
  const openFromNotification = (link: string, refId?: string | null, notificationSociety?: string | null) => {
    const where = societyRoute(notificationSociety, societyId,
      societyMemberships.filter(m => m.is_active && !m.ended).map(m => ({ society_id: m.society_id, committee: COMMITTEE_ROLES.includes(m.role) })));
    if (where === 'switch' && notificationSociety) {
      // the other society loads first; the same routing then runs there, once its mode is read
      setQueued({ link, refId, society: notificationSociety });
      selectSociety(notificationSociety);
      return;
    }
    if (where === 'resident' && notificationSociety) {
      selectSociety(notificationSociety);
      navigate('/resident');
      return;
    }
    // no access there: the tab in this society, never an inbox lookup
    if (where === 'no-access') return openTabFor(link);
    routeNotification(link, refId, workPick);
  };
  useEffect(() => {
    if (!queued || !queuedReady(queued.society, societyId, modeSociety)) return;
    setQueued(null);
    // the pick is read from storage for that society: the state still holds the last society's until the next render
    routeNotification(queued.link, queued.refId, readWorkMode(queued.society));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, societyId, modeSociety]);
  const routeNotification = (link: string, refId: string | null | undefined, pick: WorkMode) => {
    const target = targetFor(link, refId, homeFor(pick));
    if (target.to === 'inbox') {
      setSeeAll(false);
      setActiveTab('home');
      setShowMore(false);
      setPendingOpen({ link, refId: target.refId });
      return;
    }
    openTabFor(link);
    if (target.focusId) setFocusBill(target.focusId);
  };
  useEffect(() => { if (activeTab !== 'expenses') setFocusBill(null); }, [activeTab]);
  const itemOpened = (found: boolean) => {
    const pending = pendingOpen;
    setPendingOpen(null);
    if (found || !pending) return;
    if (missMeansDone(pending.link)) toast.info('This is already done.');
    openTabFor(pending.link);
  };

  // An old link to an accounting screen goes home for anyone who is not the Accountant
  useEffect(() => {
    if (!NAV_ITEMS.some(item => item.id === activeTab)) setActiveTab('home');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAccountant, activeTab, navMode, canGovern]);

  // A link such as /society?tab=members (from the setup wizard) opens that screen
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    if (wanted === 'members') goTo('members');
    else if (wanted && NAV_ITEMS.some(item => item.id === societyTabFor(wanted))) setActiveTab(societyTabFor(wanted));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What the setup wizard still has to do (034): the same rule the wizard resumes by
  const [setupNext, setSetupNext] = useState<string | null>(null);
  useEffect(() => {
    if (!supabase || !activeSociety || viewOnly || !canGovern || !modeReady) return;
    supabase.rpc('setup_status', { p_society_id: activeSociety.id }).then(({ data }) => {
      if (!data) return;
      const next = nextSetupStep(data as SetupStatus);
      setSetupNext(next === 'done' ? null : next);
    });
  }, [activeSociety, viewOnly, canGovern, modeReady, units.length]);

  const pendingApprovalCount = summary?.pending_expenses ?? expenses.filter(e => e.status === 'pending_approval').length;
  const pendingPayments = summary?.pending_payments ?? 0;

  const approvalsBadge = approvalsCount + pendingApprovalCount;
  const badgeFor = (id: Tab) => id === 'approvals' ? approvalsBadge : id === 'expenses' ? pendingApprovalCount : id === 'payments' ? pendingPayments : 0;
  const activeLabel = NAV_ITEMS.find(i => i.id === activeTab)?.label ?? 'Home';

  // The committee portal is for a society where this person is on the committee. A member of two societies (or a CA
  // with a flat) could land here on one where they are only a resident: move to their committee society.
  const committeeSocietyId = societyMemberships.find(m => m.is_active && !m.ended && COMMITTEE_ROLES.includes(m.role))?.society_id;
  const flatSocietyId = societyMemberships.find(m => m.is_active && !m.ended && !COMMITTEE_ROLES.includes(m.role))?.society_id;
  const wrongSociety = Boolean(activeSociety) && !committeeMembership && !isPlatformOwner;
  useEffect(() => {
    if (!wrongSociety) return;
    if (committeeSocietyId) selectSociety(committeeSocietyId);
    else if (flatSocietyId) navigate('/resident', { replace: true });
  }, [wrongSociety, committeeSocietyId, flatSocietyId, selectSociety, navigate]);
  if (wrongSociety || !modeReady) {
    return <div className="min-h-screen bg-canvas" />;
  }
  if (planEnded) {
    return (
      <div className="min-h-screen bg-canvas text-fg flex flex-col items-center justify-center gap-5 p-6 text-center">
        <LogoMark size={40} />
        <div className="text-[15px] font-semibold">{activeSociety?.name}</div>
        <p role="status" className="text-base">Plan ended — ask the committee</p>
        <div className="flex items-center gap-2">
          {flatSocietyId && (
            <Link href="/resident" onClick={() => selectSociety(flatSocietyId)} className={buttonClass('secondary', 'sm')}>Go to my flat</Link>
          )}
          {picker ? <Link href="/choose-society" className={buttonClass('secondary', 'sm')}>Switch</Link> : manyWorkspaces && <WorkspaceSelector />}
          <SignOutMenu />
        </div>
      </div>
    );
  }

  const modeSwitch = mode.showSwitch ? (
    <div role="group" aria-label="Approve or Work" className="inline-flex rounded-lg bg-surface-muted p-0.5 text-xs">
      {(['approve', 'work'] as const).map(m => (
        <button key={m} type="button" aria-pressed={workPick === m} onClick={() => chooseMode(m)}
          className={cn('px-4 min-h-11 rounded-md font-medium cursor-pointer transition duration-150',
            workPick === m ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg')}>
          {m === 'approve' ? 'Approve' : 'Work'}
        </button>
      ))}
    </div>
  ) : null;

  const showPeriod = Boolean(activeSociety && user) && MONEY_TABS.includes(activeTab);

  const shell = (
    <div className="min-h-screen bg-canvas text-fg flex flex-col md:flex-row pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:pb-0 text-sm">
      {/* Phone top bar */}
      <div className="md:hidden sticky top-0 z-30 bg-surface/95 backdrop-blur-md px-4 py-2.5 border-b border-border flex items-center justify-between gap-3 print:hidden">
        <div className="flex items-center gap-2.5 min-w-0">
          <LogoMark size={32} />
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[15px] font-semibold text-fg truncate">{activeSociety?.name || 'Society'}</span>
              {picker && <Link href="/choose-society" className="shrink-0 text-xs font-semibold text-brand">Switch</Link>}
            </div>
            <div className="text-xs text-fg-subtle capitalize truncate">{roleName}</div>
            {showPeriod && <PeriodButton compact className="mt-1" />}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {/* the installable app (spec: the PWA is the mobile app) */}
          {modeSwitch}
          <PWAInstallButton />
          <NotificationBell onOpen={openFromNotification} />
          {/* the society name is already on the left: with one workspace the chip only shows from tablet width */}
          {!picker && <div className={manyWorkspaces ? '' : 'hidden sm:block'}><WorkspaceSelector /></div>}
          <SignOutMenu />
        </div>
      </div>

      {/* Desktop sidebar */}
      <aside className="hidden md:flex w-[248px] shrink-0 flex-col gap-5 bg-surface border-r border-border px-3 py-5 print:hidden md:sticky md:top-0 md:h-screen md:overflow-y-auto">
        <div className="px-2"><Logo /></div>

        <div className="px-1 space-y-2">
          <div className="px-2 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-semibold text-fg truncate">{activeSociety?.name || 'My society'}</div>
              <div className="text-xs text-fg-subtle capitalize">{roleName}</div>
            </div>
            {picker && <Link href="/choose-society" className="shrink-0 text-xs font-semibold text-brand hover:underline">Switch</Link>}
          </div>
          {!picker && <WorkspaceSelector />}
        </div>

        <nav aria-label="Society" className="flex-1 flex flex-col gap-0.5">
          {NAV_ITEMS.map((tab, index) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            const badge = badgeFor(tab.id);
            // a heading where each group starts: Money, Society, Settings (and Accounts for the Accountant)
            const firstOfGroup = tab.group !== 'top' && NAV_ITEMS[index - 1]?.group !== tab.group;
            return (
              <React.Fragment key={tab.id}>
                {firstOfGroup && <div className="px-3 pt-4 pb-1 text-xs font-medium text-fg-subtle">{GROUP_LABELS[tab.group]}</div>}
                <button
                  onClick={() => goTo(tab.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition duration-150 cursor-pointer text-left',
                    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
                    isActive ? 'bg-brand-soft text-brand-ink font-semibold' : 'text-fg-muted font-medium hover:bg-surface-muted hover:text-fg',
                  )}
                >
                  <Icon className="w-5 h-5 shrink-0" />
                  <span className="flex-1 truncate">{tab.label}</span>
                  {badge > 0 && (
                    <span className="min-w-5 h-5 px-1.5 rounded-full bg-warning-soft text-warning text-xs font-semibold flex items-center justify-center tabular-nums">{badge}</span>
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </nav>

        <div className="pt-4 border-t border-border space-y-2 px-1">
          {hasFlat && (
            <Link href="/resident" className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium text-fg-muted hover:bg-surface-muted hover:text-fg">
              <Home className="w-5 h-5 shrink-0" aria-hidden="true" /> My flat
            </Link>
          )}
          <div className="flex items-center gap-2.5 px-2">
            <span className="w-8 h-8 shrink-0 rounded-full bg-surface-muted text-fg-muted text-xs font-semibold flex items-center justify-center uppercase">
              {initials(profile?.full_name)}
            </span>
            <div className="min-w-0">
              <div className="text-sm font-medium text-fg truncate">{profile?.full_name || 'My profile'}</div>
              <div className="text-xs text-fg-subtle truncate">{contactText(profile)}</div>
            </div>
          </div>
          <Button variant="ghost" size="sm" className="w-full justify-start text-danger hover:text-danger" leftIcon={<LogOut className="w-4 h-4" />} onClick={() => logout()}>
            Sign out
          </Button>
          <LogoutEverywhereButton />
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Desktop top bar */}
        <header className="hidden md:flex sticky top-0 z-20 h-16 items-center justify-between gap-4 px-6 lg:px-8 bg-surface/95 backdrop-blur-md border-b border-border print:hidden">
          <div className="text-[13px] text-fg-subtle flex items-center gap-2 min-w-0">
            <span className="truncate">{activeSociety?.name}</span>
            <span aria-hidden="true">/</span>
            <span className="text-fg font-medium truncate">{activeLabel}</span>
          </div>
          <div className="flex items-center gap-2">
            {modeSwitch}
            <PWAInstallButton />
            {showPeriod && <PeriodButton />}
            <NotificationBell onOpen={openFromNotification} />
          </div>
        </header>

      {/* Main Content Workspace */}
      <main className="flex-1 w-full max-w-[1200px] mx-auto px-4 py-5 md:px-6 md:py-6 lg:px-8 lg:py-8">
        {viewOnly && role === 'committee_member' && (
          <div role="note" className="mb-4 p-3 rounded-xl bg-warning-soft border border-warning/20 text-[13px] text-warning">
            <strong>Read-only committee access.</strong> As a Committee Member you can view everything, but issuing bills, verifying payments,
            approving expenses and publishing notices need the Secretary, Treasurer, Chairman or Society Admin.
          </div>
        )}
        {!canDoWork && role !== undefined && role !== 'committee_member' && !mode.showSwitch && (
          <div role="note" className="mb-4 p-3 rounded-xl bg-warning-soft border border-warning/20 text-[13px] text-warning">
            <strong>View only.</strong> The society&apos;s Manager does the work here. You approve and pay; everything else is for viewing.
          </div>
        )}
        {showPeriod && <PeriodLine />}
        {planBanner && activeTab !== 'plan' && (planBanner.showLink ? (
          <button type="button" onClick={() => goTo('plan')} className={cn('mb-4 w-full text-left p-3 rounded-xl border text-[13px] cursor-pointer print:hidden',
            planBanner.tone === 'rose' ? 'bg-danger-soft border-danger/20 text-danger' : 'bg-info-soft border-info/20 text-info')}>
            {planBanner.text} <span className="underline font-semibold">See plans →</span>
          </button>
        ) : (
          <div role="note" className={cn('mb-4 p-3 rounded-xl border text-[13px] print:hidden',
            planBanner.tone === 'rose' ? 'bg-danger-soft border-danger/20 text-danger' : 'bg-info-soft border-info/20 text-info')}>
            {planBanner.text} <span className="font-semibold">Ask the Secretary to upgrade</span>
          </div>
        ))}

        {/* HOME */}
        {activeTab === 'home' && showCommitteeHome && activeSociety && (
          <CommitteeHome key={activeSociety.id} societyId={activeSociety.id} showSwitch={mode.showSwitch}
            onSeeAll={() => setSeeAll(true)} onReview={goTo} onDecided={loadSocietyData}
            openItemId={pendingOpen?.refId ?? null} onOpened={itemOpened} />
        )}
        {activeTab === 'home' && !showCommitteeHome && (
          <div className="space-y-6">
            {seeAll && mode.landing === 'inbox' && !planLapsed && (
              <button type="button" onClick={() => setSeeAll(false)} className="min-h-11 text-brand font-semibold cursor-pointer print:hidden">← Back to what is waiting for you</button>
            )}
            <PageHeader
              title={greeting.hello}
              description={[activeSociety?.name, greeting.today].filter(Boolean).join(' · ')}
              actions={
                <>
                  <IconButton label="Refresh" onClick={loadSocietyData}>
                    <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} />
                  </IconButton>
                  {!viewOnly && <Button variant="secondary" onClick={() => goTo('payments')}>Verify payments</Button>}
                  {!viewOnly && <Button onClick={() => goTo('billing')} leftIcon={<Plus className="w-4 h-4" />}>Issue bills</Button>}
                </>
              }
            />

            {/* Home cards (spec 9.4): KPIs and what needs you */}
            {activeSociety && (
              <HomeCards
                societyId={activeSociety.id}
                canManage={!viewOnly}
                onOpen={goTo}
                aside={!loading && !viewOnly && canGovern && setupNext ? (
                  <Card className="p-5 space-y-3">
                    <h2 className="text-base font-semibold">Finish setting up</h2>
                    <p className="text-fg-muted">Next: {SETUP_LABELS[setupNext] ?? setupNext}.</p>
                    <a href="/setup" className={buttonClass('secondary', 'sm')}>Continue setup <ChevronRight className="w-4 h-4" /></a>
                  </Card>
                ) : null}
              />
            )}

            {/* Latest notices */}
            <Card>
              <CardHeader title="Latest notices" actions={<Button variant="link" size="sm" onClick={() => goTo('notices')}>All notices</Button>} />
              {notices.length > 0 ? (
                <ul className="divide-y divide-border">
                  {notices.slice(0, 3).map(n => (
                    <li key={n.id} className="px-4 sm:px-5 py-4 space-y-1">
                      <div className="flex items-center gap-2 text-xs text-fg-subtle">
                        <Badge tone="brand">{n.category}</Badge>
                        <span>{new Date(n.published_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                      </div>
                      <h3 className="font-semibold text-fg">{n.title}</h3>
                      <p className="text-fg-muted leading-relaxed line-clamp-2">{n.content}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  icon={FileText}
                  title="No notices yet"
                  description="Residents see notices on their phone and get a notification. Post the first one, like the water tank cleaning date."
                  actionText={viewOnly ? undefined : 'Post a notice'}
                  onAction={viewOnly ? undefined : () => goTo('notices')}
                  bare
                />
              )}
            </Card>
          </div>
        )}

        {/* FLATS & RESIDENTS */}
        {activeTab === 'flats' && activeSociety && (
          <div className="space-y-4">
            <div role="tablist" aria-label="Flats and residents" className="inline-flex rounded-lg bg-surface-muted p-1 text-sm">
              {(['flats', 'members'] as const).map(v => (
                <button key={v} role="tab" aria-selected={flatsView === v} onClick={() => showFlatsView(v)}
                  className={cn('px-4 h-8 rounded-md font-medium cursor-pointer transition duration-150',
                    flatsView === v ? 'bg-surface text-fg shadow-card' : 'text-fg-muted hover:text-fg')}>
                  {v === 'flats' ? 'Flats' : 'Members'}
                </button>
              ))}
            </div>
            {flatsView === 'flats' ? (
              <UnitsTab
                societyId={activeSociety.id}
                societyName={activeSociety.name}
                units={units}
                loading={loading}
                onChanged={loadSocietyData}
                canManage={!viewOnly}
                canGovern={governWrites}
              />
            ) : (
              <MembersTab societyId={activeSociety.id} societyName={activeSociety.name} currentUserId={user?.id} units={units}
                canChooseAccountant={governWrites} canGovern={governWrites} canManage={!viewOnly} onGoPlan={canGovern ? () => goTo('plan') : undefined}
                canChangeRoles={canChangeCommitteeRoles(role) && !planLapsed} planEnded={planLapsed}
                canRemoveMembers={canDoWork} canRemoveManager={canGovern} onAccountantChanged={(id) => { if (id === user?.id) refreshUserData(activeSociety.id); }} />
            )}
          </div>
        )}
        {/* SETTINGS */}
        {activeTab === 'settings' && activeSociety && (
          <SettingsTab societyId={activeSociety.id} viewOnly={planLapsed} />
        )}

        {/* TAB 3: BILLING */}
        {activeTab === 'billing' && activeSociety && (
          <BillingTab
            societyId={activeSociety.id}
            bills={bills}
            totalsOverride={summary ? { billed: Number(summary.billed), collected: Number(summary.collected), due: Number(summary.outstanding) } : null}
            units={units}
            loading={loading}
            onChanged={loadSocietyData}
            viewOnly={planLapsed}
          />
        )}

        {/* PAYMENTS */}
        {activeTab === 'payments' && activeSociety && (
          <PaymentsTab societyId={activeSociety.id} societyName={activeSociety.name} units={units} onChanged={loadSocietyData} canVerify={!viewOnly || keepsBooks} />
        )}

        {/* TAB 4: EXPENSES */}
        {activeTab === 'expenses' && activeSociety && (
          <ExpensesTab societyId={activeSociety.id} currentUserId={user?.id} expenses={expenses} onChanged={loadSocietyData} canManage={!viewOnly} canGovern={governWrites} focusId={focusBill} viewOnly={planLapsed} />
        )}

        {activeTab === 'assets' && activeSociety && (
          <FeatureGate plan={plan} feature="asset_register" label="The asset register" planName={featurePlan('asset_register')} onUpgrade={canGovern ? () => goTo('plan') : undefined}>
            <AssetRegister societyId={activeSociety.id} canManage={keepsBooks || !viewOnly} />
          </FeatureGate>
        )}

        {activeTab === 'plan' && activeSociety && (
          <PlanBilling societyId={activeSociety.id} canManage={canGovern} onPlanChanged={() => { loadPlan(); loadSocietyData(); }} />
        )}

        {/* TAB 5: COMPLAINTS */}
        {activeTab === 'complaints' && activeSociety && (
          <ComplaintsTab societyId={activeSociety.id} currentUserId={user?.id} complaints={complaints} units={units} onChanged={loadSocietyData} viewOnly={planLapsed} />
        )}

        {/* NOTICES */}
        {activeTab === 'notices' && activeSociety && (
          <NoticesTab societyId={activeSociety.id} currentUserId={user?.id} notices={notices} onChanged={loadSocietyData} viewOnly={planLapsed} />
        )}

        {/* POLLS (Phase 10) */}
        {activeTab === 'polls' && activeSociety && (
          <PollsList societyId={activeSociety.id} isCommittee canManage={!viewOnly} readOnly={planLapsed} />
        )}

        {/* STAFF (Phase 10) */}
        {activeTab === 'staff' && activeSociety && (
          <StaffRegister societyId={activeSociety.id} isCommittee canManage={!viewOnly} myUnitIds={[]} planEnded={planLapsed} />
        )}

        {/* REQUESTS & NOCs (Phase 11A) */}
        {activeTab === 'requests' && activeSociety && (
          <FlatRequests societyId={activeSociety.id} canManage={governWrites} readOnly={canGovern && planLapsed} />
        )}

        {/* DOCUMENTS */}
        {activeTab === 'documents' && activeSociety && (
          <DocumentsVault societyId={activeSociety.id} canManage={!planLapsed} />
        )}

        {/* REPORTS */}
        {activeTab === 'reports' && activeSociety && (
          <FinancialReports societyId={activeSociety.id} societyName={activeSociety.name} features={plan?.features} />
        )}

        {activeTab === 'approvals' && activeSociety && (
          <div className="space-y-6">
            <PageHeader title="Approvals" description="Everything that waits for a committee decision, in one place." />
            <RequestsWaiting societyId={activeSociety.id} onOpen={() => goTo('requests')} />
            <PendingVendorBills societyId={activeSociety.id} currentUserId={user?.id} canDecide={canDecide} onDecided={loadSocietyData} />
            <JoinRequests societyId={activeSociety.id} units={units} canDecide={canDecide} onDecided={loadSocietyData} />
            <OpeningBalanceReview societyId={activeSociety.id} canDecide={canDecide} onDecided={loadSocietyData} />
            <BooksImportReview societyId={activeSociety.id} canDecide={canDecide} onDecided={loadSocietyData} />
            <AdjustmentsPanel societyId={activeSociety.id} currentUserId={user?.id} canDecide={canDecide} canPropose={false} planEnded={planLapsed} />
          </div>
        )}

        {activeTab === 'audit' && activeSociety && (
          <div className="space-y-8">
            <AdjustmentsPanel societyId={activeSociety.id} currentUserId={user?.id} canDecide={canDecide && navMode === 'approve'} canPropose={keepsBooks || !viewOnly} planEnded={planLapsed} />
            <YearClosePanel societyId={activeSociety.id} portal="society" readOnly={!(keepsBooks || !viewOnly)} planEnded={planLapsed} onOpenTab={t => goTo(t as Tab)}
              currentTab="audit" />
            <PriorYearEditor societyId={activeSociety.id} canEdit={keepsBooks || !viewOnly} />
          </div>
        )}

        {/* AUDIT TRAIL (051) */}
        {activeTab === 'audittrail' && activeSociety && <AuditTrail societyId={activeSociety.id} />}

        {/* PROFESSIONALS */}
        {activeTab === 'professionals' && activeSociety && (
          <FeatureGate plan={plan} feature="ca_portal" label="CA & auditor access" planName={featurePlan('ca_portal')} onUpgrade={canGovern ? () => goTo('plan') : undefined}>
            <ProfessionalsTab societyId={activeSociety.id} currentUserId={user?.id} viewOnly={planLapsed} />
          </FeatureGate>
        )}

        {activeTab === 'bank' && activeSociety && (
          <FeatureGate plan={plan} feature="bank_match" label="Bank statement match" planName={featurePlan('bank_match')} onUpgrade={canGovern ? () => goTo('plan') : undefined}>
            <BankReconciliation societyId={activeSociety.id} canManage={keepsBooks || !viewOnly} canVerify={!viewOnly || keepsBooks} canSetupAccounts={!isManager && navMode === 'approve' && !planLapsed} />
          </FeatureGate>
        )}

        {/* ACCOUNTS (the Accountant only) */}
        {activeTab === 'ledgers' && activeSociety && isAccountant && (
          <div className="space-y-6">
            <ChartOfAccounts societyId={activeSociety.id} canManage={!planLapsed} />
            <PartyLedgers societyId={activeSociety.id} />
          </div>
        )}
        {activeTab === 'billtypes' && activeSociety && isAccountant && <BillTypes societyId={activeSociety.id} canManage={!planLapsed} />}
        {activeTab === 'opening' && activeSociety && isAccountant && <OpeningBalanceEditor societyId={activeSociety.id} canManage={!planLapsed} />}
      </main>
      </div>

      {/* Phone bottom bar: Home · Bills · Payments · Complaints · More */}
      <nav aria-label="Society" className="md:hidden print:hidden fixed bottom-0 left-0 right-0 z-30 bg-surface/95 backdrop-blur-md border-t border-border px-1 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] grid grid-cols-5">
        {PHONE_BAR.map(id => {
          const Icon = ICONS[id];
          const isActive = activeTab === id && !showMore;
          const badge = badgeFor(id);
          return (
            <button
              key={id}
              onClick={() => goTo(id)}
              aria-current={isActive ? 'page' : undefined}
              className={cn('relative min-h-12 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] cursor-pointer',
                isActive ? 'text-brand font-semibold' : 'text-fg-subtle font-medium')}
            >
              <Icon className="w-[22px] h-[22px]" />
              <span>{PHONE_LABELS[id]}</span>
              {badge > 0 && (
                <span className="absolute top-0.5 left-1/2 ml-2 min-w-4 h-4 px-1 rounded-full bg-danger-solid text-on-brand text-[10px] font-semibold flex items-center justify-center">{badge}</span>
              )}
            </button>
          );
        })}
        <button
          onClick={() => setShowMore(v => !v)}
          aria-expanded={showMore}
          className={cn('min-h-12 flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] cursor-pointer',
            showMore ? 'text-brand font-semibold' : 'text-fg-subtle font-medium')}
        >
          <Menu className="w-[22px] h-[22px]" />
          <span>More</span>
        </button>
      </nav>

      {/* Phone "More" sheet: every module reachable on a phone */}
      {showMore && (
        <div className="md:hidden fixed inset-0 z-20 bg-fg/40" onClick={() => setShowMore(false)}>
          <div
            role="dialog"
            aria-label="All screens"
            className="absolute bottom-[calc(3.75rem+env(safe-area-inset-bottom))] left-0 right-0 max-h-[70vh] overflow-y-auto rounded-t-2xl bg-surface border-t border-border shadow-pop px-3 pt-2 pb-3"
            onClick={e => e.stopPropagation()}
          >
            <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-border-strong" aria-hidden="true" />
            {NAV_ITEMS.filter(item => !PHONE_BAR.includes(item.id)).map((item, index, list) => {
              const Icon = item.icon;
              const heading = item.group !== 'top' && list[index - 1]?.group !== item.group ? GROUP_LABELS[item.group] : null;
              const badge = badgeFor(item.id);
              return (
                <React.Fragment key={item.id}>
                  {heading && <div className="px-3 pt-3 pb-1 text-xs font-medium text-fg-subtle">{heading}</div>}
                  <button
                    onClick={() => goTo(item.id)}
                    className={cn('w-full min-h-12 flex items-center gap-3 px-3 rounded-lg text-left text-[15px] cursor-pointer',
                      activeTab === item.id ? 'bg-brand-soft text-brand-ink font-semibold' : 'text-fg font-medium active:bg-surface-muted')}
                  >
                    <Icon className="w-5 h-5 text-fg-muted" />
                    <span className="flex-1">{item.label}</span>
                    {badge > 0 && <span className="min-w-5 h-5 px-1.5 rounded-full bg-warning-soft text-warning text-xs font-semibold flex items-center justify-center">{badge}</span>}
                    <ChevronRight className="w-4 h-4 text-fg-subtle" />
                  </button>
                </React.Fragment>
              );
            })}
            {hasFlat && (
              <Link href="/resident" className="w-full min-h-12 flex items-center gap-3 px-3 rounded-lg text-[15px] font-medium text-fg active:bg-surface-muted">
                <Home className="w-5 h-5 text-fg-muted" aria-hidden="true" />
                <span className="flex-1">My flat</span>
                <ChevronRight className="w-4 h-4 text-fg-subtle" />
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
  return <PeriodProvider societyId={activeSociety?.id ?? null} userId={user?.id ?? null}>{shell}</PeriodProvider>;
};

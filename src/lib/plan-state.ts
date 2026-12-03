// The committee's view of the Sahvaas plan (054: no Free plan). A society whose trial or renewal grace has ended is
// 'lapsed': view-only until the committee chooses and pays a plan. Pure: the node tests import it directly.
import type { SocietyPlan } from '../types/database.ts';

/** Shown to residents of a lapsed society (spec goal 7). */
export const RESIDENT_LAPSED_TEXT = "The society's Sahvaas plan has ended — you can view your bills but not pay through Sahvaas right now.";

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isLapsed(plan: Pick<SocietyPlan, 'status'> | null): boolean {
  return plan?.status === 'lapsed';
}

/** '2027-01-05' → '05 Jan 2027'; '—' when there is no date. */
export function planDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  if (!m) return '—';
  return `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** Whole days from `today` to `iso` (both YYYY-MM-DD), or null. */
function daysBetween(today: string, iso: string | null | undefined): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(today);
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  if (!a || !b) return null;
  const utc = (x: RegExpExecArray) => Date.UTC(Number(x[1]), Number(x[2]) - 1, Number(x[3]));
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

export interface PlanBannerInfo { tone: 'rose' | 'sky'; text: string; showLink: boolean }

/** The dashboard banner: plan ended, then renewal unpaid, then the trial's last week. `showLink` ("See plans →") only
 *  for the people who can choose a plan. */
export function planBanner(plan: SocietyPlan | null, today: string, canGovern: boolean): PlanBannerInfo | null {
  if (!plan) return null;
  if (isLapsed(plan)) {
    return { tone: 'rose', text: "This society's plan has ended. Sahvaas is view-only until the committee chooses a plan.", showLink: canGovern };
  }
  if (plan.status === 'past_due') {
    // the date comes from the unpaid renewal (society_plan); without one there is nothing to warn about
    const on = plan.open_invoice?.view_only_on;
    return on ? { tone: 'rose', text: `Sahvaas renewal is unpaid — the society becomes view-only on ${planDate(on)}.`, showLink: canGovern } : null;
  }
  if (plan.plan_code === 'trial') {
    const left = daysBetween(today, plan.trial_ends_on);
    if (left != null && left >= 0 && left <= 7) {
      const when = left === 0 ? 'today' : `in ${left} day${left === 1 ? '' : 's'}`;
      return { tone: 'sky', text: `Trial ends ${when}. Choose a plan to keep using Sahvaas.`, showLink: canGovern };
    }
  }
  return null;
}

/** The plan to mark "Current plan" in Plan & billing. None when lapsed (the plan it had can be chosen again, from
 *  today), and none in a trial unless a plan was already paid during it. */
export function currentPlanCode(plan: SocietyPlan | null): string | null {
  if (!plan || isLapsed(plan)) return null;
  if (plan.in_trial) return plan.plan_code === 'trial' ? null : plan.plan_code;
  return plan.paid_plan_code;
}

/** Shown in the platform plan editor when Basic or Pro has no price (choose_plan refuses a plan without one). */
export const PAID_PLAN_RATE_TEXT = 'Basic and Pro need a price of at least ₹1 a flat a month.';

/** Basic and Pro are paid plans: a price of at least ₹1 a flat a month. */
export function paidPlanRateOk(rate: number): boolean {
  return Number.isFinite(rate) && rate >= 1;
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentPlanCode, isLapsed, PAID_PLAN_RATE_TEXT, paidPlanRateOk, planBanner, planDate, RESIDENT_LAPSED_TEXT } from '../../src/lib/plan-state.ts';
import type { SocietyPlan } from '../../src/types/database.ts';

const base: SocietyPlan = {
  plan_code: 'basic', paid_plan_code: 'basic', plan_name: 'Basic', status: 'active', in_trial: false,
  trial_ends_on: null, term: 'annual', period_start: '2026-04-01', period_end: '2027-03-31',
  next_plan_code: null, features: [], show_ads: false, open_invoice: null,
};
const plan = (p: Partial<SocietyPlan>): SocietyPlan => ({ ...base, ...p });
const lapsed = plan({ plan_code: 'lapsed', plan_name: 'Plan ended', status: 'lapsed' });
const invoice = (view_only_on: string | null): SocietyPlan['open_invoice'] => ({
  id: 'i', invoice_number: 'SV-1', total: 100, kind: 'renewal', issued_on: '2027-01-05', due_on: '2027-01-20',
  period_start: '2027-04-01', period_end: '2028-03-31', overdue: true, view_only_on,
});

test('view-only banner wins and links only for approvers', () => {
  const text = "This society's plan has ended. Sahvaas is view-only until the committee chooses a plan.";
  assert.deepEqual(planBanner(lapsed, '2027-01-10', true), { tone: 'rose', text, showLink: true });
  assert.deepEqual(planBanner(lapsed, '2027-01-10', false), { tone: 'rose', text, showLink: false });
  // lapsed wins over an unpaid renewal invoice still on the books
  assert.equal(planBanner({ ...lapsed, open_invoice: invoice('2027-02-05') }, '2027-03-01', true)?.text, text);
  assert.equal(isLapsed(lapsed), true);
  assert.equal(isLapsed(base), false);
  assert.equal(isLapsed(null), false);
});

test('renewal unpaid names the view-only date', () => {
  const b = planBanner(plan({ status: 'past_due', open_invoice: invoice('2027-02-05') }), '2027-01-10', false);
  assert.deepEqual(b, { tone: 'rose', text: 'Sahvaas renewal is unpaid — the society becomes view-only on 05 Feb 2027.', showLink: false });
});

test('renewal banner only with an unpaid renewal (never "view-only on —")', () => {
  assert.equal(planBanner(plan({ status: 'past_due', open_invoice: invoice(null) }), '2027-01-10', true), null);
  assert.equal(planBanner(plan({ status: 'past_due', open_invoice: null }), '2027-01-10', true), null);
  // a newer invoice (a plan chosen in grace) still carries the renewal's date
  const chosen = { ...invoice('2027-02-05')!, kind: 'new' as const };
  assert.equal(planBanner(plan({ status: 'past_due', open_invoice: chosen }), '2027-01-10', false)?.text,
    'Sahvaas renewal is unpaid — the society becomes view-only on 05 Feb 2027.');
});

test('a paid plan needs a price of at least 1', () => {
  assert.equal(paidPlanRateOk(1), true);
  assert.equal(paidPlanRateOk(12.5), true);
  for (const bad of [0, 0.5, -3, Number.NaN]) assert.equal(paidPlanRateOk(bad), false, String(bad));
  assert.equal(PAID_PLAN_RATE_TEXT, 'Basic and Pro need a price of at least ₹1 a flat a month.');
});

test('trial banner from 7 days down to today', () => {
  const trial = (ends: string) => plan({ plan_code: 'trial', plan_name: 'Trial', status: 'trial', in_trial: true, trial_ends_on: ends });
  assert.deepEqual(planBanner(trial('2027-01-17'), '2027-01-10', true),
    { tone: 'sky', text: 'Trial ends in 7 days. Choose a plan to keep using Sahvaas.', showLink: true });
  assert.equal(planBanner(trial('2027-01-11'), '2027-01-10', true)?.text, 'Trial ends in 1 day. Choose a plan to keep using Sahvaas.');
  assert.equal(planBanner(trial('2027-01-10'), '2027-01-10', true)?.text, 'Trial ends today. Choose a plan to keep using Sahvaas.');
  assert.equal(planBanner(trial('2027-01-18'), '2027-01-10', true), null);
  // across a month end
  assert.equal(planBanner(trial('2027-02-02'), '2027-01-30', false)?.text, 'Trial ends in 3 days. Choose a plan to keep using Sahvaas.');
  // nothing for an active paid plan or no plan
  assert.equal(planBanner(base, '2027-01-10', true), null);
  assert.equal(planBanner(null, '2027-01-10', true), null);
});

test('a lapsed society has no current plan, so the old plan can be chosen again', () => {
  assert.equal(currentPlanCode({ ...lapsed, paid_plan_code: 'basic', in_trial: false }), null);
  assert.equal(currentPlanCode(base), 'basic');
  assert.equal(currentPlanCode(plan({ plan_code: 'trial', paid_plan_code: 'pro', status: 'trial', in_trial: true })), null);
  assert.equal(currentPlanCode(plan({ plan_code: 'basic', paid_plan_code: 'basic', status: 'active', in_trial: true })), 'basic');
  assert.equal(currentPlanCode(null), null);
});

test('planDate', () => {
  assert.equal(planDate('2027-01-05'), '05 Jan 2027');
  assert.equal(planDate('2026-12-31T10:00:00Z'), '31 Dec 2026');
  assert.equal(planDate(null), '—');
  assert.equal(planDate(undefined), '—');
  assert.equal(planDate(''), '—');
});

test('resident text', () => {
  assert.equal(RESIDENT_LAPSED_TEXT, "The society's Sahvaas plan has ended — you can view your bills but not pay through Sahvaas right now.");
});

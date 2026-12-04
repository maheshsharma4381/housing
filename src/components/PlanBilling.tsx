'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { formatINR } from '../lib/inr';
import { daysUntil, payInvoiceOnline } from '../lib/billing';
import { currentPlanCode, isLapsed, planDate } from '../lib/plan-state';
import { Banner } from './Banner';
import { InvoiceView } from './InvoiceView';
import { PlanQuote, PlatformInvoice, SocietyPlan, SubscriptionPlan } from '../types/database';
import { Loader2, Printer, Sparkles, X } from 'lucide-react';

interface BankDetails { bank_name?: string; bank_account?: string; bank_ifsc?: string; bank_upi?: string; seller_name?: string }

const d = planDate;

/** Committee screen: trial / plan status, choose a plan, pay Hisho invoices. */
export const PlanBilling: React.FC<{ societyId: string; canManage: boolean; onPlanChanged?: () => void }> = ({ societyId, canManage, onPlanChanged }) => {
  const [plan, setPlan] = useState<SocietyPlan | null>(null);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [quotes, setQuotes] = useState<Record<string, PlanQuote>>({});
  const [term, setTerm] = useState<'annual' | 'monthly'>('annual');
  const [invoices, setInvoices] = useState<PlatformInvoice[]>([]);
  const [bank, setBank] = useState<BankDetails>({});
  const [viewing, setViewing] = useState<PlatformInvoice | null>(null);
  const [showBank, setShowBank] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const [pRes, plRes, iRes, sRes] = await Promise.all([
      supabase.rpc('society_plan', { p_society_id: societyId }),
      supabase.from('subscription_plans').select('*').eq('is_active', true).order('sort_order'),
      supabase.from('platform_invoices').select('*').eq('society_id', societyId).order('issued_on', { ascending: false }).limit(50),
      supabase.from('platform_settings').select('value').eq('key', 'billing').maybeSingle(),
    ]);
    if (pRes.error) setError(pRes.error.message);
    setPlan(pRes.data as SocietyPlan | null);
    // only the paid plans (054: there is no Free plan; a rate-0 row is never offered)
    setPlans(((plRes.data ?? []) as SubscriptionPlan[]).filter(p => Number(p.monthly_rate_per_unit_inr) > 0));
    setInvoices((iRes.data ?? []) as PlatformInvoice[]);
    setBank((sRes.data?.value ?? {}) as BankDetails);
  }, [societyId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!supabase || plans.length === 0) return;
    const client = supabase;
    Promise.all(plans.map(p => client.rpc('subscription_quote', { p_society_id: societyId, p_plan_code: p.tier_code, p_term: term })))
      .then(results => setQuotes(Object.fromEntries(results.map((r, i) => [plans[i].tier_code, r.data as PlanQuote]))));
  }, [plans, term, societyId]);

  const refresh = (msg: string) => {
    setError(null);
    setNotice(msg);
    load();
    onPlanChanged?.();
  };

  const choose = async (code: string) => {
    if (!supabase) return;
    setBusy(code);
    const { data, error: rpcErr } = await supabase.rpc('choose_plan', { p_society_id: societyId, p_plan_code: code, p_term: term });
    setBusy(null);
    if (rpcErr) return setError(rpcErr.message);
    const r = data as { scheduled: boolean; effective_on?: string; invoice_number?: string; total?: number };
    refresh(r.scheduled ? `You will move to ${code} on ${d(r.effective_on)}, when the current period ends.`
      : `Invoice ${r.invoice_number} for ${formatINR(r.total)} is ready — pay it below.`);
  };

  const pay = async (inv: PlatformInvoice) => {
    setBusy(inv.id);
    setError(null);
    try {
      const r = await payInvoiceOnline(inv.id);
      if (r.kind === 'not_configured') setShowBank(true);
      else if (r.kind === 'paid') refresh(`Thank you — ${inv.invoice_number} is paid. A draft bill was added to your books for approval.`);
      else if (r.kind === 'pending') refresh(r.message);
      else if (r.kind === 'error') setError(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const open = invoices.find(i => i.status === 'issued');
  const trialLeft = daysUntil(plan?.trial_ends_on);
  // A plan paid for during the trial is the current plan already (its period starts after the trial). Choosing again
  // in the trial would bill the same period twice, or drop the paid plan with no credit: plan changes wait until the
  // paid period has started, when upgrades are prorated and downgrades scheduled.
  const paidInTrial = Boolean(plan?.in_trial && plan.plan_code !== 'trial');
  // a lapsed society has no current plan: the plan it had before is chosen again, from today
  const currentPaid = currentPlanCode(plan);
  const lapsed = isLapsed(plan);

  return (
    <div className="space-y-5 text-sm">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Plan &amp; billing</h2>
        <p className="text-fg-muted">Priced per flat per month. Yearly billing charges 10 months for 12. Nothing is charged automatically.</p>
      </div>
      <Banner tone="error">{error}</Banner>
      <Banner tone="success">{notice}</Banner>

      {plan && (
        <section className={`p-4 rounded-xl border ${lapsed || plan.status === 'past_due' ? 'bg-danger-soft border-danger/40' : plan.in_trial ? 'bg-brand-soft border-brand' : 'bg-surface border-border'}`}>
          {lapsed && (
            <><div className="text-xl font-semibold text-fg">Plan ended</div>
              <div className="text-fg">Hisho is view-only until the committee chooses a plan. Nothing has been deleted — choose Basic or Pro below and pay the invoice to open everything again.</div></>
          )}
          {plan.in_trial && plan.plan_code === 'trial' && (
            <><div className="text-brand font-semibold text-xs">Trial · all features</div>
              <div className="text-xl font-semibold text-fg">{trialLeft} day{trialLeft === 1 ? '' : 's'} left</div>
              <div className="text-brand-ink">Ends {d(plan.trial_ends_on)}. Pick a plan any time — the paid period starts after the trial.</div></>
          )}
          {plan.in_trial && plan.plan_code !== 'trial' && (
            <><div className="text-xl font-semibold text-fg">{plan.plan_name}{plan.period_start ? ` from ${d(plan.period_start)}` : ''}</div>
              <div className="text-brand-ink">Your trial (all features) continues until {d(plan.trial_ends_on)}. You can change plan once the paid period starts.</div></>
          )}
          {!plan.in_trial && !lapsed && (
            <><div className="text-xl font-semibold text-fg">{plan.plan_name}</div>
              <div className="text-fg">
                {`${plan.term === 'annual' ? 'Yearly' : 'Monthly'} · paid till ${d(plan.period_end)}`}
                {plan.next_plan_code && ` · moves to ${plan.next_plan_code} after ${d(plan.period_end)}`}
              </div>
              {plan.status === 'past_due' && plan.open_invoice?.view_only_on && <div className="text-danger font-semibold mt-1">Renewal unpaid — the society becomes view-only on {d(plan.open_invoice?.view_only_on)}. Everything keeps working until then.</div>}</>
          )}
        </section>
      )}

      {open && (
        <section className="p-4 rounded-xl bg-surface border border-warning space-y-3">
          <div className="flex flex-wrap justify-between gap-2">
            <div>
              <div className="font-semibold text-fg">{open.invoice_number} · {formatINR(open.total)}</div>
              <div className="text-fg-muted">{open.kind === 'renewal' ? 'Renewal' : open.kind === 'upgrade' ? 'Upgrade (prorated)' : 'New plan'} · {d(open.period_start)} – {d(open.period_end)} · due {d(open.due_on)}</div>
            </div>
            <div className="flex gap-2">
              <button onClick={() => setViewing(open)} className="px-3 py-2 rounded-lg bg-surface-muted text-fg cursor-pointer">View invoice</button>
              {canManage && (
                <button onClick={() => pay(open)} disabled={busy !== null} className="px-4 py-2 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer disabled:opacity-50 flex items-center gap-1">
                  {busy === open.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : `Pay ${formatINR(open.total)}`}
                </button>
              )}
            </div>
          </div>
          <div className="text-fg-subtle">Pay from the society&apos;s account (UPI / card / netbanking). Or <button onClick={() => setShowBank(s => !s)} className="text-brand hover:underline cursor-pointer">pay by bank transfer</button>.</div>
          {showBank && (
            <div className="p-3 rounded-xl bg-canvas border border-border space-y-1 text-fg">
              {bank.bank_account ? (
                <>
                  <div>Account name: <strong className="text-fg">{bank.seller_name || 'Hisho'}</strong></div>
                  <div>Bank: {bank.bank_name} · A/c <span className="font-mono">{bank.bank_account}</span> · IFSC <span className="font-mono">{bank.bank_ifsc}</span></div>
                  {bank.bank_upi && <div>UPI: <span className="font-mono">{bank.bank_upi}</span></div>}
                  <div className="text-fg-subtle">Put {open.invoice_number} in the remarks. The plan starts once Hisho confirms the transfer (usually 1 working day).</div>
                </>
              ) : <div>Bank details will be shared by Hisho support. Reply to the invoice email with the UTR after paying.</div>}
            </div>
          )}
        </section>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold text-fg">Plans</div>
        <div role="radiogroup" className="flex gap-1 p-1 rounded-xl bg-surface border border-border">
          {([['annual', 'Yearly · 2 months free'], ['monthly', 'Monthly']] as const).map(([t, label]) => (
            <button key={t} role="radio" aria-checked={term === t} onClick={() => setTerm(t)}
              className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer ${term === t ? 'bg-border text-fg' : 'text-fg-muted'}`}>{label}</button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {plans.map(p => {
          const qt = quotes[p.tier_code];
          const current = currentPaid === p.tier_code;
          return (
            <div key={p.id} className={`p-4 rounded-xl border flex flex-col gap-2 ${current ? 'border-brand bg-brand-soft' : 'border-border bg-surface'}`}>
              <div className="flex justify-between items-baseline">
                <div className="text-base font-semibold text-fg">{p.name}</div>
                <div className="text-fg-muted">{formatINR(qt?.rate ?? p.monthly_rate_per_unit_inr)} / flat / month</div>
              </div>
              {p.description && <div className="text-fg-muted">{p.description}</div>}
              <ul className="space-y-1 text-fg flex-1">
                {(p.features_included ?? []).map(f => <li key={f}>✓ {f}</li>)}
                {(p.tier_code === 'basic' || p.tier_code === 'pro') && !(p.features_included ?? []).includes('Manager login (staff or agency)') && <li>✓ Manager login (staff or agency)</li>}
              </ul>
              {qt && Number(qt.total) > 0 && (
                <div className="p-2 rounded-xl bg-canvas text-fg">
                  {qt.billable_units} flats{qt.billable_units > qt.units ? ` (minimum ${qt.min_billable})` : ''} × {formatINR(qt.rate)} × {qt.months_charged} = {formatINR(qt.gross)}
                  {Number(qt.discount) > 0 && <> − {formatINR(qt.discount)} discount</>} + GST {formatINR(qt.gst)}
                  <div className="text-fg font-semibold">{formatINR(qt.total)} {term === 'annual' ? 'a year' : 'a month'}</div>
                  {Number(qt.savings_vs_monthly) > 0 && <div className="text-success">Saves {formatINR(qt.savings_vs_monthly)} vs monthly</div>}
                  {qt.free_months > 0 && <div className="text-success">+ {qt.free_months} free months on your first plan</div>}
                </div>
              )}
              {canManage && (
                <button onClick={() => choose(p.tier_code)} disabled={busy !== null || paidInTrial || current}
                  title={paidInTrial && !current ? `You can change plan once your paid period starts on ${d(plan?.period_start)}` : undefined}
                  className="py-2 rounded-lg font-semibold cursor-pointer disabled:opacity-50 bg-brand-strong hover:bg-brand-hover text-on-brand">
                  {busy === p.tier_code ? <Loader2 className="w-3.5 h-3.5 animate-spin mx-auto" /> : current ? 'Current plan' : `Choose ${p.name}`}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {invoices.length > 0 && (
        <section className="space-y-2">
          <div className="font-semibold text-fg">Invoices</div>
          <div className="rounded-xl bg-surface border border-border divide-y divide-border">
            {invoices.map(i => (
              <button key={i.id} onClick={() => setViewing(i)} className="w-full p-3 flex justify-between gap-3 text-left hover:bg-surface-muted/50 cursor-pointer">
                <span><span className="font-mono text-fg">{i.invoice_number}</span> <span className="text-fg-muted">· {i.plan_code} · {d(i.period_start)} – {d(i.period_end)}</span></span>
                <span className="text-right"><span className="text-fg font-semibold">{formatINR(i.total)}</span> <span className={`ml-2 text-xs font-semibold uppercase ${i.status === 'paid' ? 'text-success' : i.status === 'void' ? 'text-fg-subtle' : 'text-warning'}`}>{i.status}</span></span>
              </button>
            ))}
          </div>
        </section>
      )}

      {viewing && (
        <div className="fixed inset-0 z-50 bg-canvas/80 flex items-start justify-center p-4 overflow-y-auto print:static print:bg-white print:p-0" role="dialog" aria-label="Invoice">
          <div className="w-full max-w-2xl space-y-2">
            <div className="flex justify-end gap-2 print:hidden">
              <button onClick={() => window.print()} className="flex items-center gap-1 px-3 py-2 rounded-lg bg-surface-muted text-fg cursor-pointer"><Printer className="w-3.5 h-3.5" /> Print / PDF</button>
              <button onClick={() => setViewing(null)} className="p-2 rounded-xl bg-surface-muted text-fg cursor-pointer" aria-label="Close"><X className="w-4 h-4" /></button>
            </div>
            <InvoiceView invoice={viewing} />
          </div>
        </div>
      )}
    </div>
  );
};

/** Shown in place of a module the current plan does not include. */
export const FeatureGate: React.FC<{ plan: SocietyPlan | null; feature: string; label: string; planName: string; onUpgrade?: () => void; children: React.ReactNode }> =
  ({ plan, feature, label, planName, onUpgrade, children }) => {
    if (!plan || plan.features.includes(feature as SocietyPlan['features'][number])) return <>{children}</>;
    return (
      <div className="max-w-lg mx-auto mt-8 p-6 rounded-xl bg-surface border border-border text-center space-y-3 text-xs">
        <div className="w-12 h-12 mx-auto rounded-xl bg-warning-soft flex items-center justify-center"><Sparkles className="w-6 h-6 text-warning" /></div>
        <div className="text-lg font-semibold text-fg">{label} is on {planName}</div>
        <p className="text-fg-muted">{isLapsed(plan) ? "The society's plan has ended." : `You are on the ${plan.plan_name} plan.`} Anything recorded earlier is kept and comes back as soon as you upgrade.</p>
        {onUpgrade
          ? <button onClick={onUpgrade} className="px-5 py-2.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer">See plans</button>
          : <p className="text-fg-muted font-semibold">Ask the Secretary to upgrade</p>}
      </div>
    );
  };

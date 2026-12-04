# No Free plan — design

Date: 2026-12-03 · Status: decided by the owner ("free wala pura hi hata do", "mujhe free plan dena hi
nahi hai", "u decide the best") · Migration: 054_no_free_plan.sql (after 053 year close; Gate Lite → 055; now 056, after 055 Hisho names)

## Intent

Sahvaas is a paid product. Today a new society gets a 30-day Pro trial and then falls to a Free plan
(with local ads shown to residents) for ever; an unpaid renewal also falls to Free after a grace
period. The owner wants no Free plan at all: a society either pays (Basic / Pro), is in its trial, or
is **view-only** until the committee chooses a plan.

## Goals

1. **No Free plan anywhere.** The `free` plan cannot be chosen, is not shown on the pricing page,
   the Plan & billing screen, the platform console's plan pickers or the signup copy. The plan row
   stays in the database (inactive) only for history.
2. **Trial stays** (builder call, see below): a new society gets the existing trial (setting
   `trial_days`, today 30, Pro features). The platform admin can change the number of days, including
   0 (then a new society starts view-only until it pays).
3. **View-only ("Plan ended") instead of Free.** When the trial ends without a paid plan, or a paid
   period ends and the renewal stays unpaid past the existing grace (`downgrade_days` after the
   renewal invoice), the society becomes **view-only**:
   - everyone keeps seeing everything they could see (committee, Manager, CA / auditor, residents),
     and can download / print / export;
   - nothing new can be written: the database refuses inserts and updates to the society's working
     data (bills, payments, vendor bills, journal entries, notices, complaints, polls, flats, members,
     vendors, documents, bank statements, assets …) with the message
     "This society's Sahvaas plan has ended. The committee can choose a plan in Plan & billing.";
   - the only things that still work: choosing a plan and paying for it (committee approvers), sign-in,
     profile / notification settings, reading;
   - a Manager sees today's "Plan ended — ask the committee" screen (Part 1), unchanged.
4. **Back on payment:** as soon as a plan is paid (the existing invoice-paid path), the society is
   active again with that plan's features. No data is lost or deleted, ever, because of the plan.
5. **Existing Free societies** at migration time get a fresh trial of `trial_days` from the migration
   date (owner call delegated; the live data was wiped on 2026-12-02, so this is mostly the owner's
   test society).
6. **Ads:** the "local offers" (SponsoredCard) existed only for Free societies; with no Free plan they
   are shown nowhere. The ads console stays (dormant) for the platform admin.
7. **Banners:** the committee dashboard banners change:
   - trial ending: "Trial ends in N days. Choose a plan to keep using Sahvaas." (≤ 7 days);
   - renewal unpaid: "Sahvaas renewal is unpaid — the society becomes view-only on <date>.";
   - view-only: "This society's plan has ended. Sahvaas is view-only until the committee chooses a
     plan." + "See plans →" for approvers; residents see "The society's Sahvaas plan has ended —
     you can view your bills but not pay through Sahvaas right now."

## Non-goals

- Changing prices, the Basic / Pro feature lists, invoices or the payment flow.
- Deleting a lapsed society's data, or any automatic data retention rule.
- Removing the ads console code.

## Anti-goals

- A society keeps working for free after its trial / grace ends.
- A lapsed society loses data or cannot see its own books.
- A society that pays is not restored at once.

## Approaches considered

1. **Lapsed state + one database guard (chosen).** A society without a paid, current plan and
   outside its trial is "lapsed"; a single function `society_is_writable(society_id)` is checked by
   BEFORE INSERT / UPDATE triggers on the working tables (and by `society_has_feature`, which returns
   false when lapsed). The lifecycle moves societies to `lapsed` instead of the Free plan.
2. Keep a hidden zero-feature plan and rely on feature gates. Rejected: most writes (bills, payments,
   notices) are not feature-gated, so a lapsed society would keep working.
3. App-only view-only mode. Rejected: a direct API call would still write.

## Builder calls (mine)

- **Trial kept** at 30 days: the owner said "no Free plan"; a time-limited trial is not a Free plan,
  and the existing setting lets the platform admin set it to 0 if they want no trial at all. Flagged
  for the owner.
- **Residents in a lapsed society** can view but not submit payments through Sahvaas (they pay the
  society directly); the committee can record those payments once the plan is renewed.
- `subscriptions.status` gains `lapsed` (or the builder's equivalent); `societies.subscription_status`
  mirrors it. The platform console's counts show "Lapsed" instead of "Free".
- The platform admin keeps full write access (support), and the plan-choice / invoice / payment
  functions are exempt from the guard.
- Notifications and the audit trail still record events in a lapsed society (system writes exempt).

## Left to the builder

- The exact list of guarded tables (everything a society user can write), trigger names, how the
  lifecycle and `choose_plan` change, app copy placement, and DB tests: trial → lapsed, renewal unpaid
  → lapsed after grace, a write refused when lapsed, choosing and paying a plan restores writes,
  `free` cannot be chosen, existing Free societies get a fresh trial, Manager plan-ended rule still
  holds, platform admin unaffected.

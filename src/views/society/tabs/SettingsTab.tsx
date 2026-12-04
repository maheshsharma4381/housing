'use client';

import React, { useEffect, useState } from 'react';
import { supabase } from '../../../lib/supabase/client';
import { SocietySetting } from '../../../types/database';
import { QrCode, AlertCircle, CheckCircle2, Loader2, Save } from 'lucide-react';

import { isValidUpiId } from '../../../lib/setup';
import { SocietyProfile } from '../../../components/SocietyProfile';

interface SettingsTabProps {
  societyId: string;
  /** The society's plan has ended (054): the settings can be read, not changed */
  viewOnly?: boolean;
}

type EditableSettings = Pick<
  SocietySetting,
  'upi_id' | 'upi_payee_name' | 'due_day_of_month' | 'late_fee_type' | 'late_fee_amount' | 'require_two_step_expense_approval'
>;

export const SettingsTab: React.FC<SettingsTabProps> = ({ societyId, viewOnly = false }) => {
  const [settings, setSettings] = useState<EditableSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;
    setLoading(true);
    supabase
      .from('society_settings')
      .select('upi_id, upi_payee_name, due_day_of_month, late_fee_type, late_fee_amount, require_two_step_expense_approval')
      .eq('society_id', societyId)
      .maybeSingle()
      .then(({ data, error: loadErr }) => {
        if (cancelled) return;
        if (loadErr) setError(loadErr.message);
        setSettings((data as EditableSettings) ?? null);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [societyId]);

  const update = <K extends keyof EditableSettings>(key: K, value: EditableSettings[K]) => {
    setSaved(false);
    setSettings(s => (s ? { ...s, [key]: value } : s));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !settings) return;
    setError(null);

    const upi = settings.upi_id?.trim() ?? '';
    if (upi && !isValidUpiId(upi)) {
      setError('UPI ID looks invalid. It should look like name@bank (e.g. palmheights@icici).');
      return;
    }
    if (settings.due_day_of_month < 1 || settings.due_day_of_month > 28) {
      setError('Due day must be between 1 and 28.');
      return;
    }

    setSaving(true);
    const { error: saveErr } = await supabase
      .from('society_settings')
      .update({
        upi_id: upi || null,
        upi_payee_name: settings.upi_payee_name?.trim() || null,
        due_day_of_month: settings.due_day_of_month,
        late_fee_type: settings.late_fee_type,
        late_fee_amount: settings.late_fee_amount,
        require_two_step_expense_approval: settings.require_two_step_expense_approval,
        updated_at: new Date().toISOString(),
      })
      .eq('society_id', societyId);
    setSaving(false);

    if (saveErr) {
      setError(saveErr.message);
      return;
    }
    setSaved(true);
  };

  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  if (loading) {
    return <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="w-4 h-4 animate-spin" /> Loading settings…</div>;
  }

  if (!settings) {
    return (
      <div className="p-4 rounded-xl bg-danger-soft border border-danger/30 text-xs text-danger">
        {error ?? 'Settings not found for this society.'}
      </div>
    );
  }

  return (
    <div className="space-y-6">
    <form onSubmit={handleSave} className="space-y-6 text-sm">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Society settings</h2>
        <p className="text-fg-muted">Collection account, due dates and late fee policy.</p>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-danger-soft border border-danger/30 text-danger flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {saved && (
        <div className="p-3 rounded-xl bg-success-soft border border-success/30 text-success flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          <span>Settings saved.</span>
        </div>
      )}

      <fieldset disabled={viewOnly} className="space-y-6 min-w-0">
      <section className="p-5 rounded-xl bg-surface border border-border space-y-4">
        <div className="flex items-center gap-2 font-semibold text-fg text-sm"><QrCode className="w-4 h-4 text-success" /> UPI Collection Account</div>
        <p className="text-fg-muted">
          Residents see a QR code for this UPI ID with the exact due amount. Use the society&apos;s bank account VPA, never a personal one.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Society UPI ID</span>
            <input value={settings.upi_id ?? ''} onChange={e => update('upi_id', e.target.value)} placeholder="palmheights@icici" className={inputClass} />
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Payee Name (as per bank)</span>
            <input value={settings.upi_payee_name ?? ''} onChange={e => update('upi_payee_name', e.target.value)} placeholder="Palm Heights CHS Ltd" className={inputClass} />
          </label>
        </div>
      </section>

      <section className="p-5 rounded-xl bg-surface border border-border space-y-4">
        <div className="font-semibold text-fg text-sm">Billing Rules</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Due Day of Month</span>
            <input type="number" min={1} max={28} value={settings.due_day_of_month} onChange={e => update('due_day_of_month', Number(e.target.value))} className={inputClass} />
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">Late Fee Type</span>
            <select value={settings.late_fee_type} onChange={e => update('late_fee_type', e.target.value as EditableSettings['late_fee_type'])} className={inputClass}>
              <option value="percentage">% of due per month</option>
              <option value="flat">Flat ₹ amount</option>
              <option value="none">No late fee</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-fg-muted font-medium">{settings.late_fee_type === 'flat' ? 'Late Fee (₹)' : 'Late Fee (%)'}</span>
            <input type="number" min={0} step="0.01" disabled={settings.late_fee_type === 'none'} value={settings.late_fee_amount} onChange={e => update('late_fee_amount', Number(e.target.value))} className={`${inputClass} disabled:opacity-50`} />
          </label>
        </div>
        <label className="flex items-center gap-2 text-fg cursor-pointer">
          <input type="checkbox" checked={settings.require_two_step_expense_approval} onChange={e => update('require_two_step_expense_approval', e.target.checked)} />
          <span>Require two committee approvals for every expense</span>
        </label>
      </section>
      </fieldset>

      {!viewOnly && <button
        type="submit"
        disabled={saving}
        className="w-full py-2.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
      >
        {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
        <span>{saving ? 'Saving…' : 'Save Settings'}</span>
      </button>}
    </form>
    <ReminderSchedule societyId={societyId} viewOnly={viewOnly} />
    <SocietyProfile societyId={societyId} viewOnly={viewOnly} />
    </div>
  );
};

/** Dues reminders (Phase 3A): the committee decides when unpaid bills are reminded; a nightly job sends them. */
const ReminderSchedule: React.FC<{ societyId: string; viewOnly: boolean }> = ({ societyId, viewOnly }) => {
  const [first, setFirst] = useState('3');
  const [every, setEvery] = useState('7');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!supabase) return;
    supabase.from('society_settings').select('reminder_first_days, reminder_every_days').eq('society_id', societyId).maybeSingle()
      .then(({ data }) => {
        if (data) {
          setFirst(String(data.reminder_first_days));
          setEvery(String(data.reminder_every_days));
        }
      });
  }, [societyId]);

  const save = async () => {
    if (!supabase) return;
    const { error } = await supabase.rpc('set_reminder_schedule', { p_society_id: societyId, p_first: Number(first), p_every: Number(every) });
    setMessage(error ? { ok: false, text: error.message } : { ok: true, text: 'Reminder schedule saved.' });
  };

  const box = 'w-16 bg-surface border border-border-strong rounded-lg px-2 py-1 text-fg outline-none focus:border-brand text-center';
  return (
    <section className="mt-4 p-4 rounded-xl bg-surface border border-border space-y-2 text-xs">
      <h3 className="font-semibold text-fg">Dues reminders</h3>
      <p className="text-fg-muted">Owners with unpaid bills get a reminder in the app (and on their phone, if they turned it on).</p>
      <fieldset disabled={viewOnly} className="flex flex-wrap items-center gap-2 text-fg min-w-0">
        Remind <input type="number" min={1} max={60} value={first} onChange={e => setFirst(e.target.value)} className={box} /> days after the due date,
        then every <input type="number" min={1} max={60} value={every} onChange={e => setEvery(e.target.value)} className={box} /> days.
        {!viewOnly && <button onClick={save} className="px-3 py-1.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold cursor-pointer">Save</button>}
      </fieldset>
      {message && <p className={message.ok ? 'text-success' : 'text-danger'}>{message.text}</p>}
    </section>
  );
};

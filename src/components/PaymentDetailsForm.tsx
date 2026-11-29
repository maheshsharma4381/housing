'use client';

import React, { useState } from 'react';
import { Smartphone } from 'lucide-react';
import { Field, fieldClass } from './ui/Field';
import { buttonClass } from './ui/Button';
import { cn } from './ui/cn';
import { PAYMENT_METHODS, emptyPaymentForm, type PaymentForm, type PaymentMethod } from '../lib/payment-details';

const SOMEONE_ELSE = '__someone_else';

export interface PaymentDetailsFormProps {
  value: PaymentForm;
  onChange: (f: PaymentForm) => void;
  methods: PaymentMethod[];
  committee: { user_id: string; name: string }[];
  /** UPI: a button that opens the UPI app with the amount filled in */
  showUpiButton?: { upiLink: string };
  /** shown under the amount, for example the advance note */
  amountNote?: string | null;
  /** the latest date a payment may carry (India's today) */
  today: string;
  /** committee entry: the person recording the cash is the receiver, so "Handed to" is not asked */
  hideHandedTo?: boolean;
}

/** The method choice, amount, date and the fields of that method; shared by the member and committee dialogs. */
export const PaymentDetailsForm: React.FC<PaymentDetailsFormProps> = ({ value, onChange, methods, committee, showUpiButton, amountNote, today, hideHandedTo }) => {
  const set = (patch: Partial<PaymentForm>) => onChange({ ...value, ...patch });
  const [someoneElse, setSomeoneElse] = useState(false);
  const handedTo = someoneElse ? SOMEONE_ELSE : value.receivedByUserId;

  const pickMethod = (method: PaymentMethod) => {
    if (method === value.method) return;
    // a method's details do not carry over to another one
    onChange({ ...emptyPaymentForm(method, value.amount, today), date: value.date });
    setSomeoneElse(false);
  };

  return (
    <div className="space-y-3.5">
      <div role="radiogroup" aria-label="How did you pay?" className="grid grid-cols-2 gap-2">
        {PAYMENT_METHODS.filter(m => methods.includes(m.key)).map(m => {
          const on = value.method === m.key;
          return (
            <button
              key={m.key}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => pickMethod(m.key)}
              className={cn(
                'min-h-11 rounded-lg border px-3 py-2 text-[13px] text-left cursor-pointer transition',
                on ? 'border-brand bg-brand-soft text-brand-ink font-semibold' : 'border-border-strong bg-surface text-fg hover:border-brand',
              )}
            >
              {m.label}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount (₹)" className="col-span-2 sm:col-span-1">
          <input type="text" inputMode="decimal" autoComplete="off" value={value.amount}
            onChange={e => set({ amount: e.target.value.replace(/[^\d.]/g, '') })} className={cn(fieldClass, 'tabular-nums')} />
        </Field>
        <Field label="Date paid" className="col-span-2 sm:col-span-1">
          <input type="date" max={today} value={value.date} onChange={e => set({ date: e.target.value })} className={fieldClass} />
        </Field>
      </div>
      {amountNote && <p className="text-xs text-fg-muted -mt-1.5">{amountNote}</p>}

      {value.method === 'upi' && (
        <>
          {showUpiButton && (
            <a href={showUpiButton.upiLink} className={buttonClass('secondary', 'md', 'w-full gap-2 md:hidden')}>
              <Smartphone className="w-4 h-4" aria-hidden="true" /> Pay via UPI
            </a>
          )}
          <Field label="UTR" hint="The 12-digit number in your UPI app after you pay">
            <input type="text" inputMode="numeric" autoComplete="off" placeholder="12-digit UTR" value={value.reference}
              onChange={e => set({ reference: e.target.value.replace(/\D/g, '').slice(0, 12) })} className={cn(fieldClass, 'font-mono tracking-wide')} />
          </Field>
        </>
      )}

      {value.method === 'neft_rtgs' && (
        <Field label="UTR / reference no." hint="6 to 22 letters or digits, from your bank's confirmation">
          <input type="text" autoComplete="off" value={value.reference}
            onChange={e => set({ reference: e.target.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 22) })} className={cn(fieldClass, 'font-mono tracking-wide')} />
        </Field>
      )}

      {value.method === 'cheque' && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Cheque number" className="col-span-2 sm:col-span-1">
              <input type="text" inputMode="numeric" autoComplete="off" placeholder="6 digits" value={value.chequeNumber}
                onChange={e => set({ chequeNumber: e.target.value.replace(/\D/g, '').slice(0, 6) })} className={cn(fieldClass, 'font-mono')} />
            </Field>
            <Field label="Cheque date" className="col-span-2 sm:col-span-1">
              <input type="date" value={value.chequeDate} onChange={e => set({ chequeDate: e.target.value })} className={fieldClass} />
            </Field>
          </div>
          <Field label="Bank the cheque is drawn on">
            <input type="text" autoComplete="off" maxLength={80} value={value.chequeBank}
              onChange={e => set({ chequeBank: e.target.value })} className={fieldClass} />
          </Field>
        </>
      )}

      {value.method === 'cash' && !hideHandedTo && (
        <>
          <Field label="Handed to">
            <select
              value={handedTo}
              onChange={e => {
                if (e.target.value === SOMEONE_ELSE) { setSomeoneElse(true); set({ receivedByUserId: '' }); }
                else { setSomeoneElse(false); set({ receivedByUserId: e.target.value, receivedByName: '' }); }
              }}
              className={fieldClass}
            >
              <option value="">Choose…</option>
              {committee.map(c => <option key={c.user_id} value={c.user_id}>{c.name}</option>)}
              <option value={SOMEONE_ELSE}>Someone else</option>
            </select>
          </Field>
          {someoneElse && (
            <Field label="Name of the person who received the cash">
              <input type="text" autoComplete="off" maxLength={120} value={value.receivedByName}
                onChange={e => set({ receivedByName: e.target.value })} className={fieldClass} />
            </Field>
          )}
        </>
      )}
    </div>
  );
};

// Payment details: the form says what the database says, and the receipt line and status labels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PAYMENT_METHODS, paymentFormProblem, paymentDetails, methodLine, paymentStatusLabel, extraNote, todayIST, emptyPaymentForm,
  verifiableFromRecord, comesThroughBank, lateFeeRemovedNote,
  type PaymentForm,
} from '../../src/lib/payment-details.ts';

const today = '2026-11-30';
const base: PaymentForm = {
  method: 'upi', amount: '5000', date: '2026-11-29', reference: '123456789012',
  chequeNumber: '', chequeBank: '', chequeDate: '', receivedByUserId: '', receivedByName: '',
};
const f = (o: Partial<PaymentForm>): PaymentForm => ({ ...base, ...o });
const cheque = f({ method: 'cheque', reference: '', chequeNumber: '004512', chequeBank: 'HDFC Bank', chequeDate: '2026-11-29' });
const cash = f({ method: 'cash', reference: '', receivedByName: 'Asha Secretary' });

test('methods and labels', () => {
  assert.deepEqual(PAYMENT_METHODS, [
    { key: 'upi', label: 'UPI' },
    { key: 'neft_rtgs', label: 'Net banking (NEFT / RTGS / IMPS)' },
    { key: 'cheque', label: 'Cheque' },
    { key: 'cash', label: 'Cash' },
  ]);
});

test('amount and date rules', () => {
  assert.equal(paymentFormProblem(base, today), null);
  assert.equal(paymentFormProblem(f({ amount: '' }), today), 'The amount must be more than 0');
  assert.equal(paymentFormProblem(f({ amount: '0' }), today), 'The amount must be more than 0');
  assert.equal(paymentFormProblem(f({ amount: '0.004' }), today), 'The amount must be more than 0');
  assert.equal(paymentFormProblem(f({ amount: 'abc' }), today), 'The amount must be more than 0');
  assert.equal(paymentFormProblem(f({ date: '' }), today), 'Enter the date paid');
  assert.equal(paymentFormProblem(f({ date: '2026-12-01' }), today), 'The date paid cannot be in the future');
  assert.equal(paymentFormProblem(f({ date: '2026-11-30' }), today), null);
  assert.equal(paymentFormProblem(f({ date: '2025-11-30' }), today), null);
  assert.equal(paymentFormProblem(f({ date: '2025-11-29' }), today), 'The date paid cannot be more than 365 days ago');
});

test('UPI and net banking references', () => {
  assert.equal(paymentFormProblem(f({ reference: '12345678901' }), today), 'The UTR must be exactly 12 digits');
  assert.equal(paymentFormProblem(f({ reference: '1234567890123' }), today), 'The UTR must be exactly 12 digits');
  assert.equal(paymentFormProblem(f({ reference: '12345678901a' }), today), 'The UTR must be exactly 12 digits');
  assert.equal(paymentFormProblem(f({ reference: '  123456789012 ' }), today), null);
  const nb = (reference: string) => f({ method: 'neft_rtgs', reference });
  const msg = 'The UTR / reference no. must be 6 to 22 letters or digits';
  assert.equal(paymentFormProblem(nb('hdfc12'), today), null);
  assert.equal(paymentFormProblem(nb('H'.repeat(22)), today), null);
  assert.equal(paymentFormProblem(nb('HDFC1'), today), msg);
  assert.equal(paymentFormProblem(nb('H'.repeat(23)), today), msg);
  assert.equal(paymentFormProblem(nb('HDFC-123456'), today), msg);
  assert.equal(paymentFormProblem(nb(''), today), msg);
});

test('cheque rules', () => {
  assert.equal(paymentFormProblem(cheque, today), null);
  assert.equal(paymentFormProblem({ ...cheque, chequeNumber: '12345' }, today), 'Cheque number must be 6 digits');
  assert.equal(paymentFormProblem({ ...cheque, chequeNumber: '12345a' }, today), 'Cheque number must be 6 digits');
  const bank = 'Enter the bank the cheque is drawn on (2 to 80 characters)';
  assert.equal(paymentFormProblem({ ...cheque, chequeBank: 'H' }, today), bank);
  assert.equal(paymentFormProblem({ ...cheque, chequeBank: ' ' }, today), bank);
  assert.equal(paymentFormProblem({ ...cheque, chequeBank: 'H'.repeat(81) }, today), bank);
  assert.equal(paymentFormProblem({ ...cheque, chequeBank: 'H'.repeat(80) }, today), null);
  assert.equal(paymentFormProblem({ ...cheque, chequeDate: '' }, today), 'Enter the cheque date');
  // post-dated is fine; 3 months back from the date paid (29 Nov) is 29 Aug
  assert.equal(paymentFormProblem({ ...cheque, chequeDate: '2026-12-15' }, today), null);
  assert.equal(paymentFormProblem({ ...cheque, chequeDate: '2026-08-29' }, today), null);
  assert.equal(paymentFormProblem({ ...cheque, chequeDate: '2026-08-28' }, today), 'The cheque date cannot be more than 3 months before the date paid');
  // month-end clamp, as in Postgres: 31 May minus 3 months is 28 Feb
  assert.equal(paymentFormProblem({ ...cheque, date: '2026-05-31', chequeDate: '2026-02-28' }, today), null);
  assert.equal(paymentFormProblem({ ...cheque, date: '2026-05-31', chequeDate: '2026-02-27' }, today), 'The cheque date cannot be more than 3 months before the date paid');
});

test('cash rules', () => {
  assert.equal(paymentFormProblem(cash, today), null);
  assert.equal(paymentFormProblem(f({ method: 'cash', receivedByUserId: 'u1' }), today), null);
  assert.equal(paymentFormProblem(f({ method: 'cash' }), today), 'Choose who received the cash');
  assert.equal(paymentFormProblem({ ...cash, receivedByName: 'A' }, today), 'Enter the name of the person who received the cash (2 to 120 characters)');
  assert.equal(paymentFormProblem({ ...cash, receivedByName: 'A'.repeat(121) }, today), 'Enter the name of the person who received the cash (2 to 120 characters)');
});

test('paymentDetails leaves out empty keys', () => {
  assert.deepEqual(paymentDetails(base), { reference: '123456789012' });
  assert.deepEqual(paymentDetails({ ...cheque, reference: 'ignored' }), {
    cheque_number: '004512', cheque_bank: 'HDFC Bank', cheque_date: '2026-11-29',
  });
  assert.deepEqual(paymentDetails(cash), { received_by_name: 'Asha Secretary' });
  assert.deepEqual(paymentDetails(f({ method: 'cash', reference: '', receivedByUserId: 'u1', receivedByName: ' ' })), { received_by_user_id: 'u1' });
  assert.deepEqual(paymentDetails(f({ method: 'neft_rtgs', reference: ' hdfc12 ' })), { reference: 'hdfc12' });
});

test('methodLine', () => {
  const p = { payment_method: 'upi' as const, transaction_reference_utr: '123456789012', cheque_number: null, cheque_bank: null, cheque_date: null, received_by_name: null };
  assert.equal(methodLine(p), 'UPI · UTR 123456789012');
  assert.equal(methodLine({ ...p, payment_method: 'neft_rtgs', transaction_reference_utr: 'HDFC…' }), 'Net banking · UTR HDFC…');
  assert.equal(methodLine({ ...p, payment_method: 'cheque', cheque_number: '004512', cheque_bank: 'HDFC Bank', cheque_date: '2026-11-29' }),
    'Cheque no. 004512 · HDFC Bank · dated 29-11-2026');
  assert.equal(methodLine({ ...p, payment_method: 'cash', received_by_name: 'Asha Secretary' }), 'Cash · received by Asha Secretary');
  assert.equal(methodLine({ ...p, payment_method: 'cash', received_by_name: null, receivedBy: 'Ravi Treasurer' }), 'Cash · received by Ravi Treasurer');
  assert.equal(methodLine({ ...p, payment_method: 'cash' }), 'Cash');
});

test('paymentStatusLabel', () => {
  const s = (status: string, payment_method: string, verification_notes?: string) =>
    paymentStatusLabel({ status, payment_method, verification_notes } as never);
  assert.equal(s('pending_verification', 'cheque'), 'Waiting to clear');
  assert.equal(s('pending_verification', 'upi'), 'Waiting for verification');
  assert.equal(s('verified', 'cash'), 'Verified');
  assert.equal(s('rejected', 'cheque', 'Cheque bounced: insufficient funds'), 'Cheque bounced');
  assert.equal(s('rejected', 'cheque', 'Withdrawn by member'), 'Withdrawn');
  assert.equal(s('rejected', 'upi', 'UTR not in statement'), 'Rejected');
  assert.equal(s('rejected', 'upi'), 'Rejected');
});

test('extraNote', () => {
  assert.equal(extraNote(6000, 5000), '₹1,000 more than due will be kept as an advance for future bills');
  assert.equal(extraNote(5000, 5000), null);
  assert.equal(extraNote(4000, 5000), null);
  assert.equal(extraNote(5000.5, 5000), '₹0.50 more than due will be kept as an advance for future bills');
});

test('todayIST is the date in India, not in UTC', () => {
  assert.equal(todayIST(new Date('2026-11-30T20:00:00Z')), '2026-12-01');
  assert.equal(todayIST(new Date('2026-11-30T10:00:00Z')), '2026-11-30');
});

test('emptyPaymentForm starts dated today', () => {
  const e = emptyPaymentForm('cheque', '100', '2026-11-30');
  assert.equal(e.date, '2026-11-30');
  assert.equal(e.chequeDate, '2026-11-30');
  assert.equal(e.method, 'cheque');
});

test('Record payment: only cash, UPI and net banking can be verified there; a cheque waits to clear (I2)', () => {
  assert.equal(verifiableFromRecord('cash'), true);
  assert.equal(verifiableFromRecord('upi'), true);
  assert.equal(verifiableFromRecord('neft_rtgs'), true);
  assert.equal(verifiableFromRecord('cheque'), false);
});

test('cash never comes through the bank (I3)', () => {
  assert.deepEqual((['upi', 'neft_rtgs', 'cheque', 'cash'] as const).filter(comesThroughBank), ['upi', 'neft_rtgs', 'cheque']);
});

test('lateFeeRemovedNote (M2)', () => {
  assert.equal(lateFeeRemovedNote(268.5), 'Late fee of ₹268.50 removed');
  assert.equal(lateFeeRemovedNote('1000'), 'Late fee of ₹1,000 removed');
  assert.equal(lateFeeRemovedNote(0), null);
  assert.equal(lateFeeRemovedNote(undefined), null);
});

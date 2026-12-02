import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasBankChange, vendorForm, vendorPatch, type VendorForm } from '../../src/lib/vendor-edit.ts';

const vendor = {
  id: 'v1', name: 'S Securities', phone: '9876543210', pan: 'AWAPS3214H', gstin: null, contact_person: null, email: null,
  bank_name: null, account_number: null, ifsc: null, tds_override_rate: null, tds_certificate_no: null, tds_override_valid_till: null,
};
const others = [vendor, { id: 'v2', name: 'Clean Co' }];
const form = (over: Partial<VendorForm> = {}): VendorForm => ({ ...vendorForm(vendor), ...over });

test('only the changed fields are saved; blanks clear a field', () => {
  assert.deepEqual(vendorPatch(form(), vendor, others), { patch: {} });
  assert.deepEqual(vendorPatch(form({ contactPerson: ' Ravi ', email: 'ravi@guards.in', ifsc: 'hdfc0001234', accountNumber: '50100123456789', bankName: 'HDFC Bank' }), vendor, others),
    { patch: { contact_person: 'Ravi', email: 'ravi@guards.in', ifsc: 'HDFC0001234', account_number: '50100123456789', bank_name: 'HDFC Bank' } });
  assert.deepEqual(vendorPatch(form({ pan: '' }), vendor, others), { patch: { pan: null } });
  assert.deepEqual(vendorPatch(form({ gstin: '27awaps3214h1zo' }), vendor, others), { patch: { gstin: '27AWAPS3214H1ZO' } });
});

test('a new vendor gets every filled field', () => {
  assert.deepEqual(vendorPatch({ ...vendorForm(null), name: 'Lift Care', phone: '98765 43211' }, null, others),
    { patch: { name: 'Lift Care', phone: '98765 43211' } });
});

test('wrong details are refused with a clear message', () => {
  const err = (over: Partial<VendorForm>) => (vendorPatch(form(over), vendor, others) as { error: string }).error;
  assert.equal(err({ name: ' ' }), 'Enter the vendor name.');
  assert.equal(err({ name: 'clean co' }), 'A vendor named clean co is already there.');
  assert.equal(err({ phone: '12345' }), 'Enter a 10-digit phone number.');
  assert.equal(err({ email: 'ravi@' }), 'The email does not look right.');
  assert.equal(err({ pan: 'AWAPS3214' }), 'The PAN should look like ABCDE1234F.');
  assert.equal(err({ gstin: '27AWAPS3214H1ZA' }), 'The GSTIN does not look right; check it on the invoice.');
  assert.equal(err({ pan: 'BBBPS3214H', gstin: '27AWAPS3214H1ZO' }), 'The PAN does not match the GSTIN (its characters 3 to 12).');
  assert.equal(err({ ifsc: 'HDFC1234' }), 'The IFSC should look like HDFC0001234.');
  assert.equal(err({ accountNumber: '12ab' }), 'The account number should be 6 to 18 digits.');
  assert.equal(err({ tdsRate: '150' }), 'The certificate TDS rate must be between 0 and 100.');
  assert.equal(err({ tdsRate: '0.5' }), 'For a lower-TDS certificate, enter its number and the date it is valid till.');
});

test('a lower-TDS certificate is saved with its number and date', () => {
  assert.deepEqual(vendorPatch(form({ tdsRate: '0.5', tdsCertificateNo: ' LDC123 ', tdsValidTill: '2027-03-31' }), vendor, others),
    { patch: { tds_override_rate: 0.5, tds_certificate_no: 'LDC123', tds_override_valid_till: '2027-03-31' } });
});

test('a patch that touches the bank details is reported', () => {
  const patch = (over: Partial<VendorForm>) => (vendorPatch(form(over), vendor, others) as { patch: object }).patch;
  assert.equal(hasBankChange(patch({ ifsc: 'HDFC0001234' })), true);
  assert.equal(hasBankChange(patch({ accountNumber: '50100123456789' })), true);
  assert.equal(hasBankChange(patch({ bankName: 'HDFC Bank' })), true);
  assert.equal(hasBankChange(patch({ email: 'ravi@guards.in' })), false);
  assert.equal(hasBankChange({}), false);
});

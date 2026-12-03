import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEADS, TALLY_GROUPS, flatsInName, headForGroup, headForRow, ledgerHead, ledgerKey } from '../../src/lib/ledger-groups.ts';

test('every Sahvaas head label is a group, any case', () => {
  for (const h of HEADS) {
    assert.equal(headForGroup(h.label), h.key, h.label);
    assert.equal(headForGroup(h.label.toUpperCase()), h.key, h.label.toUpperCase());
  }
});

test("Tally's predefined groups map to the plan's heads", () => {
  const want: [string, string][] = [
    ['Capital Account', 'fund'], ['Reserves & Surplus', 'fund'],
    ['Current Liabilities', 'other_liability'], ['Provisions', 'other_liability'], ['Loans (Liability)', 'other_liability'],
    ['Secured Loans', 'other_liability'], ['Unsecured Loans', 'other_liability'], ['Suspense A/c', 'other_liability'],
    ['Duties & Taxes', 'duties_taxes'], ['Sundry Creditors', 'vendor'],
    ['Bank Accounts', 'bank'], ['Bank OD A/c', 'bank'], ['Cash-in-Hand', 'cash'],
    ['Current Assets', 'other_asset'], ['Deposits (Asset)', 'other_asset'], ['Stock-in-Hand', 'other_asset'], ['Misc. Expenses (ASSET)', 'other_asset'],
    ['Loans & Advances (Asset)', 'loans_advances'], ['Sundry Debtors', 'member'], ['Fixed Assets', 'fixed_asset'], ['Investments', 'investment'],
    ['Direct Incomes', 'income'], ['Indirect Incomes', 'income'], ['Sales Accounts', 'income'],
    ['Direct Expenses', 'expense'], ['Indirect Expenses', 'expense'], ['Purchase Accounts', 'expense'],
  ];
  assert.equal(Object.keys(TALLY_GROUPS).length, want.length);
  for (const [group, head] of want) {
    assert.equal(headForGroup(group), head, group);
    assert.equal(headForGroup(group.toLowerCase()), head, group.toLowerCase());
  }
  // spaces and punctuation do not matter
  assert.equal(headForGroup('Cash in hand'), 'cash');
  assert.equal(headForGroup('  bank od a/c '), 'bank');
});

test('custom groups go by keyword, first match in the plan order', () => {
  const want: [string, string][] = [
    ['Depreciation Reserve', 'acc_dep'], // depreciation before fund
    ['Members Dues', 'member'], ['Other Debtors', 'member'],
    ['Creditors for Expenses', 'vendor'], ['Vendors', 'vendor'], ['Suppliers', 'vendor'],
    ['Member Creditors', 'member'], // member before creditor
    ['HDFC Bank', 'bank'], ['Petty Cash', 'cash'], ['Bank cash deposits', 'bank'], // bank before cash
    ['TDS', 'duties_taxes'], ['GST Input', 'duties_taxes'], ['CGST', 'duties_taxes'], ['Income Tax', 'duties_taxes'], ['Other duties', 'duties_taxes'],
    ['Fixed Asset Block', 'fixed_asset'], ['Society Fixed Asset', 'fixed_asset'],
    ['Investment in FD', 'investment'], ['Fixed Deposits', 'investment'],
    ['Sinking Fund', 'fund'], ['Repair Reserve', 'fund'], ['Share Capital', 'fund'], ['Surplus', 'fund'],
    ['Maintenance Income', 'income'], ['Other Receipts', 'income'],
    ['Society Expenses', 'expense'], ['Expenditure', 'expense'],
    ['Staff Advances', 'loans_advances'], ['Loans to members', 'loans_advances'], ['Loan to staff', 'loans_advances'],
    ['Other Assets', 'other_asset'],
    ['Other Liabilities', 'other_liability'], ['Bills Payable', 'other_liability'], ['Provision for audit fee', 'other_liability'],
    ['Loans payable', 'other_liability'], // a loan with a liability word is not on the asset side
  ];
  for (const [group, head] of want) assert.equal(headForGroup(group), head, group);
});

test('keywords match whole words or word starts only', () => {
  assert.equal(headForGroup('Refund Receivable'), null); // "fund" inside Refund is not a fund
  assert.equal(headForGroup('Refunds'), null);
  assert.equal(headForGroup('Other Receipts'), 'income');
  assert.equal(headForGroup("Members' Dues"), 'member');
  assert.equal(headForGroup('Other Incomes'), 'income'); // a word start: income in Incomes
  assert.equal(headForGroup('Syntax Fees'), null); // tax inside a word is not tax
  // GST's parts are words of their own
  for (const g of ['CGST Payable', 'SGST Input', 'IGST', 'UTGST']) assert.equal(headForGroup(g), 'duties_taxes', g);
});

test('common society groups do not misfire on member, income, expense, bank or loan', () => {
  const want: [string, string][] = [
    ['Members Share Capital', 'fund'],
    ["Members' Deposits", 'other_liability'],
    ['Security Deposit from Members', 'other_liability'],
    ['Advance from Members', 'other_liability'],
    ['Unsecured Loans from Members', 'other_liability'],
    ['Loan from Bank', 'other_liability'],
    ['Bank Loan', 'other_liability'],
    ['Outstanding Expenses', 'other_liability'],
    ['Expenses Payable', 'other_liability'],
    ['Prepaid Expenses', 'other_asset'],
    ['Income Received in Advance', 'other_liability'],
    ['Accrued Income', 'other_asset'],
    ['Income & Expenditure A/c', 'fund'],
    ['Income and Expenditure Account', 'fund'],
    ['Maintenance Received in Advance', 'other_liability'],
    ['Rates & Taxes', 'expense'],
    ['Loans from Directors', 'other_liability'],
    // the plain ones still read as before
    ['Members Dues', 'member'], ['Maintenance Income', 'income'], ['Society Expenses', 'expense'], ['HDFC Bank', 'bank'], ['Staff Advances', 'loans_advances'],
  ];
  for (const [group, head] of want) assert.equal(headForGroup(group), head, group);
});

test('the depreciation rule also applies to a head chosen for a group', () => {
  assert.equal(headForRow('fixed_asset', 'Lift', 1000), 'fixed_asset');
  assert.equal(headForRow('fixed_asset', 'Lift', -1000), 'acc_dep');
  assert.equal(headForRow('fixed_asset', 'Depreciation on lift', 0), 'acc_dep');
  assert.equal(headForRow('expense', 'Depreciation', 0), 'expense');
  assert.equal(headForRow(null, 'X', 0), null);
});

test('ledger and group names are keyed by their letters and digits', () => {
  assert.equal(ledgerKey(' A-101  Sharma '), 'a101sharma');
  assert.equal(ledgerKey('Sundry Debtors'), ledgerKey('sundry-debtors'));
  assert.equal(ledgerKey(null), '');
});

test('groups Sahvaas does not know, and a blank group, are asked', () => {
  for (const g of ['Primary', 'Branch / Divisions', 'Misc', '', null, undefined, '   ']) assert.equal(headForGroup(g), null, String(g));
});

test('a fixed-asset row in credit, or named depreciation, is accumulated depreciation', () => {
  assert.equal(ledgerHead('Fixed Assets', 'Lift', 300000), 'fixed_asset');
  assert.equal(ledgerHead('Fixed Assets', 'Lift', 0), 'fixed_asset');
  assert.equal(ledgerHead('Fixed Assets', 'Acc. dep. on lift', -100000), 'acc_dep');
  assert.equal(ledgerHead('Fixed asset', 'Accumulated Depreciation', 0), 'acc_dep');
  assert.equal(ledgerHead('Fixed Assets', 'Lift DEPRECIATION fund', 5), 'acc_dep');
  // only fixed-asset rows: an expense named depreciation stays an expense
  assert.equal(ledgerHead('Indirect Expenses', 'Depreciation', 0), 'expense');
  assert.equal(ledgerHead('Current Assets', 'Advance', -5), 'other_asset');
  assert.equal(ledgerHead('Primary', 'X', 0), null);
});

test('a flat is found in the ledger name ignoring spaces, "-", "/" and case', () => {
  const flats = ['A-101', 'A-102', 'B-101', '201'];
  for (const name of ['A-101 Sharma', 'Sharma A101', 'sharma a 101', 'Flat A/101', 'a-101']) assert.deepEqual(flatsInName(name, flats), ['A-101'], name);
  assert.deepEqual(flatsInName('Flat 201 (Gupta)', flats), ['201']);
  // none
  assert.deepEqual(flatsInName('Mr. Gupta', flats), []);
  // a wing letter starts a word: the "a" ending Sharma is not wing A
  assert.deepEqual(flatsInName('Sharma 101', flats), []);
  assert.deepEqual(flatsInName('Gupta-101', flats), []);
  // several
  assert.deepEqual(flatsInName('A-101 and B-101 Joint', flats), ['A-101', 'B-101']);
  // a flat number inside a longer number is not that flat
  assert.deepEqual(flatsInName('Flat 2015', flats), []);
  assert.deepEqual(flatsInName('Flat 1201', ['1', '12', '1201', '120']), ['1201']);
  assert.deepEqual(flatsInName('Flat 12', ['1', '2', '12']), ['12']);
  assert.deepEqual(flatsInName('Anything', []), []);
});

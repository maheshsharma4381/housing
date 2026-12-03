// Books import v2: what Sahvaas works out from a ledger list copied out of Tally or similar software (name, group
// and opening only). The group gives the head; a member's flat is found in its name. Pure functions.

export type HeadKey =
  | 'income'
  | 'expense'
  | 'bank'
  | 'cash'
  | 'fund'
  | 'duties_taxes'
  | 'other_liability'
  | 'investment'
  | 'loans_advances'
  | 'other_asset'
  | 'member'
  | 'vendor'
  | 'fixed_asset'
  | 'acc_dep';

export const HEADS: { key: HeadKey; label: string }[] = [
  { key: 'income', label: 'Income' },
  { key: 'expense', label: 'Expense' },
  { key: 'bank', label: 'Bank' },
  { key: 'cash', label: 'Cash' },
  { key: 'fund', label: 'Fund / Reserve' },
  { key: 'duties_taxes', label: 'Duties & taxes' },
  { key: 'other_liability', label: 'Other liability' },
  { key: 'investment', label: 'Investment' },
  { key: 'loans_advances', label: 'Loans & advances' },
  { key: 'other_asset', label: 'Other asset' },
  { key: 'member', label: 'Member' },
  { key: 'vendor', label: 'Vendor' },
  { key: 'fixed_asset', label: 'Fixed asset' },
  { key: 'acc_dep', label: 'Accumulated depreciation' },
];

/** Tally's predefined groups and the head each one is */
export const TALLY_GROUPS: Record<string, HeadKey> = {
  'Capital Account': 'fund',
  'Reserves & Surplus': 'fund',
  'Current Liabilities': 'other_liability',
  Provisions: 'other_liability',
  'Loans (Liability)': 'other_liability',
  'Secured Loans': 'other_liability',
  'Unsecured Loans': 'other_liability',
  'Suspense A/c': 'other_liability',
  'Duties & Taxes': 'duties_taxes',
  'Sundry Creditors': 'vendor',
  'Bank Accounts': 'bank',
  'Bank OD A/c': 'bank',
  'Cash-in-Hand': 'cash',
  'Current Assets': 'other_asset',
  'Deposits (Asset)': 'other_asset',
  'Stock-in-Hand': 'other_asset',
  'Misc. Expenses (ASSET)': 'other_asset',
  'Loans & Advances (Asset)': 'loans_advances',
  'Sundry Debtors': 'member',
  'Fixed Assets': 'fixed_asset',
  Investments: 'investment',
  'Direct Incomes': 'income',
  'Indirect Incomes': 'income',
  'Sales Accounts': 'income',
  'Direct Expenses': 'expense',
  'Indirect Expenses': 'expense',
  'Purchase Accounts': 'expense',
};

/** Letters and digits only, lower case (as the database's import_norm): "Cash-in-Hand" = "cash in hand" */
export const ledgerKey = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const key = ledgerKey;

const EXACT = new Map<string, HeadKey>([
  ...HEADS.map(h => [key(h.label), h.key] as const),
  ...Object.entries(TALLY_GROUPS).map(([g, h]) => [key(g), h] as const),
]);

const LIABILITY_WORDS = ['liabilit', 'payable', 'provision'];

// has: a keyword at the start of a word ("income" in "Incomes", "tax" in "Taxes", not "fund" in "Refund");
// word: a whole word ("to", "from")
type Words = { has: (w: string) => boolean; word: (w: string) => boolean };
const any = (t: Words, words: string[]) => words.some(t.has);

// an income or expense group that is really a balance: outstanding or received in advance is owed, prepaid or
// accrued is held
function accrual(t: Words, words: string[], head: HeadKey): HeadKey | null {
  if (!any(t, words)) return null;
  if (any(t, ['prepaid', 'accrued'])) return 'other_asset';
  if (any(t, ['outstanding', 'payable', 'advance'])) return 'other_liability';
  return head;
}

// Custom groups: the first rule that gives a head wins, in the plan's keyword order, with guards for the groups a
// society often keeps (members' capital and deposits, loans from the bank, outstanding and prepaid expenses)
const RULES: ((t: Words) => HeadKey | null)[] = [
  t => (t.has('depreciation') ? 'acc_dep' : null),
  t => (t.has('income') && t.has('expenditure') ? 'fund' : null), // the Income & Expenditure account
  t => (t.has('rates') && t.has('tax') ? 'expense' : null), // Rates & Taxes, the municipal tax
  t => {
    if (!any(t, ['member', 'debtor'])) return null;
    if (any(t, ['capital', 'share'])) return 'fund';
    if (t.has('deposit')) return 'other_liability';
    if (any(t, ['loan', 'advance'])) return t.word('to') ? 'loans_advances' : 'other_liability';
    return 'member';
  },
  t => (any(t, ['creditor', 'vendor', 'supplier']) ? 'vendor' : null),
  t => (t.has('bank') ? (t.has('loan') ? 'other_liability' : 'bank') : null),
  t => (t.has('cash') ? 'cash' : null),
  // CGST, SGST, IGST and UTGST are words of their own
  t => (any(t, ['tds', 'gst', 'cgst', 'sgst', 'igst', 'utgst', 'tax', 'duties']) ? 'duties_taxes' : null),
  t => (t.has('fixed asset') ? 'fixed_asset' : null),
  t => (any(t, ['investment', 'fixed deposit']) ? 'investment' : null),
  t => (any(t, ['fund', 'reserve', 'capital', 'surplus']) ? 'fund' : null),
  t => accrual(t, ['income', 'receipt'], 'income'),
  t => accrual(t, ['expense', 'expenditure'], 'expense'),
  t => (t.has('received') && t.has('advance') ? 'other_liability' : null), // Maintenance Received in Advance
  // a loan or advance on the asset side; one taken (from someone, or with a liability word) is owed
  t => (any(t, ['advance', 'loan']) ? (any(t, LIABILITY_WORDS) || t.word('from') ? 'other_liability' : 'loans_advances') : null),
  t => (t.has('asset') ? 'other_asset' : null),
  t => (any(t, LIABILITY_WORDS) ? 'other_liability' : null),
];

/** The head a group names: a Sahvaas head label, a Tally group, or keywords in a custom group; null when not known */
export function headForGroup(group: string | null | undefined): HeadKey | null {
  if (!group) return null;
  const exact = EXACT.get(key(group));
  if (exact) return exact;
  // words kept apart by single spaces, so "Fixed-Assets" holds "fixed asset"
  const text = ` ${group.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  if (!text.trim()) return null;
  const t: Words = { has: w => text.includes(` ${w}`), word: w => text.includes(` ${w} `) };
  for (const rule of RULES) {
    const head = rule(t);
    if (head) return head;
  }
  return null;
}

/** A row's head from its group's: a fixed-asset row in credit, or named "depreciation", is accumulated depreciation */
export function headForRow(head: HeadKey | null, name: string, opening: number): HeadKey | null {
  if (head === 'fixed_asset' && (opening < 0 || name.toLowerCase().includes('depreciation'))) return 'acc_dep';
  return head;
}

/** The head of a Ledgers row by its group (see headForGroup and headForRow) */
export function ledgerHead(group: string | null | undefined, name: string, opening: number): HeadKey | null {
  return headForRow(headForGroup(group), name, opening);
}

// ---------------------------------------------------------------- flats in a name

const SEPARATORS = /[\s\-/]+/g;
const escape = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Finds the society's flat labels inside a ledger name, ignoring spaces, "-", "/" and case (A-101 = A101 = a 101).
 * A label that starts with a letter (a wing) must start a word, so the "a" ending "Sharma 101" is not wing A; a
 * number must not run on into more digits, so 101 is not found in 1012.
 */
export function flatMatcher(flats: string[]): (name: string) => string[] {
  const tests = flats.flatMap(label => {
    const chars = [...label.toLowerCase().replace(SEPARATORS, '')];
    if (!chars.length) return [];
    const first = chars[0];
    const last = chars[chars.length - 1];
    const before = /\p{N}/u.test(first) ? '(?<!\\p{N})' : '(?<![\\p{L}\\p{N}])';
    const after = /\p{N}/u.test(last) ? '(?!\\p{N})' : '(?![\\p{L}\\p{N}])';
    return [{ label, re: new RegExp(before + chars.map(escape).join('[\\s\\-/]*') + after, 'iu') }];
  });
  return (name: string) => [...new Set(tests.filter(t => t.re.test(name)).map(t => t.label))];
}

/** The flat labels found in one name (see flatMatcher) */
export function flatsInName(name: string, flats: string[]): string[] {
  return flatMatcher(flats)(name);
}

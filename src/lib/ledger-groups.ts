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

// Letters and digits only, lower case: "Cash-in-Hand" = "cash in hand", "Fund / Reserve" = "fund reserve"
const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const EXACT = new Map<string, HeadKey>([
  ...HEADS.map(h => [key(h.label), h.key] as const),
  ...Object.entries(TALLY_GROUPS).map(([g, h]) => [key(g), h] as const),
]);

const LIABILITY_WORDS = ['liabilit', 'payable', 'provision'];

// Custom groups: the first keyword found wins, in this order
const KEYWORDS: { words: string[]; head: HeadKey; unless?: string[] }[] = [
  { words: ['depreciation'], head: 'acc_dep' },
  { words: ['member', 'debtor'], head: 'member' },
  { words: ['creditor', 'vendor', 'supplier'], head: 'vendor' },
  { words: ['bank'], head: 'bank' },
  { words: ['cash'], head: 'cash' },
  // CGST, SGST, IGST and UTGST are words of their own (keywords match word starts only)
  { words: ['tds', 'gst', 'cgst', 'sgst', 'igst', 'utgst', 'tax', 'duties'], head: 'duties_taxes' },
  { words: ['fixed asset'], head: 'fixed_asset' },
  { words: ['investment', 'fixed deposit'], head: 'investment' },
  { words: ['fund', 'reserve', 'capital', 'surplus'], head: 'fund' },
  { words: ['income', 'receipt'], head: 'income' },
  { words: ['expense', 'expenditure'], head: 'expense' },
  // a loan or advance on the asset side: one with a liability word is a loan taken
  { words: ['advance', 'loan'], head: 'loans_advances', unless: LIABILITY_WORDS },
  { words: ['asset'], head: 'other_asset' },
  { words: LIABILITY_WORDS, head: 'other_liability' },
];

/** The head a group names: a Sahvaas head label, a Tally group, or a keyword in a custom group; null when not known */
export function headForGroup(group: string | null | undefined): HeadKey | null {
  if (!group) return null;
  const exact = EXACT.get(key(group));
  if (exact) return exact;
  // words kept apart by single spaces, so "Fixed-Assets" holds "fixed asset"; a keyword matches only at the start
  // of a word ("income" in "Incomes", "tax" in "Taxes"), so the "fund" in "Refund" is not a fund
  const text = ` ${group.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  if (!text.trim()) return null;
  const has = (w: string) => text.includes(` ${w}`);
  const hit = KEYWORDS.find(k => k.words.some(has) && !(k.unless ?? []).some(has));
  return hit ? hit.head : null;
}

/** The head of a Ledgers row: its group's, with a fixed-asset row in credit or named "depreciation" as accumulated depreciation */
export function ledgerHead(group: string | null | undefined, name: string, opening: number): HeadKey | null {
  const head = headForGroup(group);
  if (head === 'fixed_asset' && (opening < 0 || name.toLowerCase().includes('depreciation'))) return 'acc_dep';
  return head;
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

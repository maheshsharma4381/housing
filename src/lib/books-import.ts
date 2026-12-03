// Books import: builds the three-sheet Excel template a society fills from its
// old accounting software, and parses the filled workbook into rows. Pure
// functions; the row interfaces are the JSON the import RPCs accept.

import type { Cell, Sheet, WriteSheet } from './xlsx.ts';
import { HEADS, flatMatcher, headForGroup, headForRow, ledgerKey, type HeadKey } from './ledger-groups.ts';

// v2: the Ledgers sheet is Ledger, Group, Opening debit, Opening credit (as a ledger list copied out of Tally) and the
// flat and asset details are asked after upload. v1 files (eight columns) still parse.
export const TEMPLATE_VERSION = 'books-import-v2';
const TEMPLATE_V1 = 'books-import-v1';
export const LINE_LIMIT = 50000;
export const CHUNK_SIZE = 5000;

export { HEADS, type HeadKey } from './ledger-groups.ts';

export const VOUCHER_TYPES = ['Bill', 'Receipt', 'Payment', 'Journal', 'Contra'];

export interface LedgerRow {
  row: number;
  name: string;
  head: HeadKey;
  flat: string | null;
  asset_type: string | null;
  put_to_use: string | null;
  acc_dep: number;
  opening: number; // debit - credit
}

export interface LineRow {
  row: number;
  date: string;
  voucher_type: string | null;
  voucher_no: string;
  ledger: string;
  amount: number; // debit - credit
  narration: string | null;
  reference: string | null;
}

export interface TbRow {
  row: number;
  name: string;
  amount: number;
}

export interface ImportProblem {
  sheet: 'File' | 'Ledgers' | 'Transactions' | 'Trial Balance';
  row: number | null;
  message: string;
}

/** A v2 Ledgers row as read: its group (the head is decided per group) and the flats found in its name */
export interface LedgerDraft {
  row: number;
  name: string;
  key: string; // ledgerKey(name): answers are kept by it, so they outlive a re-upload
  group: string | null;
  groupKey: string; // ledgerKey(group)
  flats: string[];
  exactFlat: boolean; // the name is "Flat <label>" of its one flat, as the template writes it
  opening: number; // debit - credit
}

/** What the "Complete the details" step enters for one ledger */
export interface LedgerAnswer {
  flat?: string | null; // a flat label, or NOT_A_FLAT
  asset_type?: string | null;
  put_to_use?: string | null; // YYYY-MM-DD
  acc_dep?: number | null;
}

/** The step's answers: a head per group, and a ledger's flat or asset details, by ledgerKey of the group or name */
export interface DetailAnswers {
  groups: Record<string, HeadKey>;
  ledgers: Record<string, LedgerAnswer>;
}

/** A member row kept as an ordinary ledger (head Other asset) */
export const NOT_A_FLAT = '__not_a_flat__';

export type LedgerNeed = 'flat' | 'asset_type' | 'put_to_use' | 'acc_dep';

/** One group of the file and the head its ledgers take: Sahvaas's reading (auto) unless one was chosen */
export interface GroupRead {
  key: string;
  group: string | null; // as first written in the file
  count: number;
  auto: HeadKey | null;
  head: HeadKey | null; // null: not known yet, so missing
}

/** A row that takes a detail of its own: a member whose name gives no single flat, or a fixed asset */
export interface RowDetail {
  row: number;
  key: string;
  name: string;
  group: string | null;
  opening: number;
  head: 'member' | 'fixed_asset';
  needs: LedgerNeed[];
  why: string[]; // what to fix, one line per need
  flatChoices: string[]; // the flats found in the name when there are several
}

/** A member row whose flat was found in its name: not missing, but shown to check (a wrong flat moves its dues) */
export interface MatchedFlat {
  row: number;
  key: string;
  name: string;
  opening: number;
  flat: string; // found in the name
  chosen: string; // the flat it will take, or NOT_A_FLAT
  exact: boolean; // the name is "Flat <label>"
}

export interface Completion {
  /** The rows that are complete, as the LedgerRow JSON save_books_import takes: all of them once `ready` */
  ledgers: LedgerRow[];
  groups: GroupRead[];
  details: RowDetail[];
  matched: MatchedFlat[];
  missing: number; // groups without a head + rows that still need a detail
  accDep: { file: number; entered: number };
  blocker: string | null; // the accumulated depreciation totals differ
  ready: boolean;
}

export interface ParsedImport {
  version: 1 | 2 | null;
  asOf: string | null;
  /** v1 only: a v2 file's rows come from completeLedgers(drafts, answers) */
  ledgers: LedgerRow[];
  drafts: LedgerDraft[]; // v2 only
  lines: LineRow[];
  tb: TbRow[];
  problems: ImportProblem[];
}

export interface TemplateData {
  society_name: string;
  ledgers: { name: string; head: HeadKey }[];
  flats: string[];
  vendors: string[];
  asset_types: string[];
}

const LEDGER_HEADERS = ['Ledger', 'Group', 'Opening debit', 'Opening credit'];
const LEDGER_HEADERS_V1 = ['Ledger name', 'Head', 'Flat', 'Asset type', 'Put-to-use date', 'Accumulated depreciation', 'Opening debit', 'Opening credit'];
const TXN_HEADERS = ['Date', 'Voucher type', 'Voucher no', 'Ledger', 'Debit', 'Credit', 'Narration', 'Reference'];
const TB_HEADERS = ['Name', 'Debit', 'Credit'];

const LEDGER_LIST_ROWS = 2000;
const NOT_TEMPLATE = 'This is not the Sahvaas import template: download it again from Sahvaas';
const BAD_DATE = 'is not a date (use DD-MM-YYYY)';

// ---------------------------------------------------------------- cells

function isBlank(v: Cell | undefined): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

function text(v: Cell | undefined): string | null {
  if (isBlank(v)) return null;
  return String(v).trim();
}

function norm(s: Cell | undefined): string {
  return String(s ?? '').replace(/\s+/g, '').toLowerCase();
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function ymd(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

export function parseDate(v: Cell): string | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 1 || v > 80000) return null;
    return new Date((Math.floor(v) - 25569) * 86400000).toISOString().slice(0, 10);
  }
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s);
  if (iso) return ymd(+iso[1], +iso[2], +iso[3]);
  const dmy = /^(\d{1,2})[-/. ](\d{1,2}|[A-Za-z]{3,9})[-/. ](\d{4})$/.exec(s);
  if (!dmy) return null;
  const month = /^\d+$/.test(dmy[2]) ? +dmy[2] : MONTHS.indexOf(dmy[2].slice(0, 3).toLowerCase()) + 1;
  return ymd(+dmy[3], month, +dmy[1]);
}

export function parseAmount(v: Cell): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/₹|rs\.?|,|\s/gi, '');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  return Number(s);
}

export function chunks<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------- parser

function findSheet(sheets: Sheet[], name: string): Sheet | undefined {
  return sheets.find(s => norm(s.name) === norm(name));
}

function headKey(v: Cell): HeadKey | null {
  const n = norm(v);
  if (!n) return null;
  const hit = HEADS.find(h => norm(h.label) === n || norm(h.key) === n);
  return hit ? hit.key : null;
}

function voucherType(v: Cell): string | null | undefined {
  if (isBlank(v)) return null;
  return VOUCHER_TYPES.find(t => norm(t) === norm(v));
}

// Debit and credit cells to one signed amount, or a problem message.
function signed(debit: Cell, credit: Cell, label = ''): { amount: number } | { error: string } {
  const d = isBlank(debit) ? null : parseAmount(debit);
  const c = isBlank(credit) ? null : parseAmount(credit);
  if (!isBlank(debit) && d === null) return { error: `${label}debit is not a valid amount`.replace(/^./, ch => ch.toUpperCase()) };
  if (!isBlank(credit) && c === null) return { error: `${label}credit is not a valid amount`.replace(/^./, ch => ch.toUpperCase()) };
  if (d !== null && c !== null && d !== 0 && c !== 0) return { error: 'Enter either a debit or a credit, not both' };
  return { amount: round2((d ?? 0) - (c ?? 0)) };
}

function headersMatch(sheet: Sheet, headerRow: number, expected: string[], problems: ImportProblem[], name: ImportProblem['sheet']): void {
  const row = sheet.rows[headerRow] ?? [];
  expected.forEach((h, i) => {
    if (norm(row[i]) !== norm(h)) problems.push({ sheet: name, row: headerRow + 1, message: `Column ${String.fromCharCode(65 + i)} must be headed "${h}"` });
  });
}

function parseLedgersV1(ledgerSheet: Sheet, out: ParsedImport): void {
  const problems = out.problems;
  headersMatch(ledgerSheet, 0, LEDGER_HEADERS_V1, problems, 'Ledgers');
  ledgerSheet.rows.forEach((r, i) => {
    if (i === 0 || r.every(isBlank)) return;
    const row = i + 1;
    const fail = (message: string) => problems.push({ sheet: 'Ledgers', row, message });
    const name = text(r[0]);
    if (!name) return fail('Enter the ledger name');
    const head = headKey(r[1]);
    if (!head) return fail('Choose a head from the list');
    let putToUse: string | null = null;
    if (!isBlank(r[4])) {
      putToUse = parseDate(r[4]);
      if (!putToUse) return fail(`Put-to-use date ${BAD_DATE}`);
    }
    let accDep = 0;
    if (!isBlank(r[5])) {
      const a = parseAmount(r[5]);
      if (a === null) return fail('Accumulated depreciation is not a valid amount');
      accDep = a;
    }
    const opening = signed(r[6], r[7], 'opening ');
    if ('error' in opening) return fail(opening.error);
    out.ledgers.push({ row, name, head, flat: text(r[2]), asset_type: text(r[3]), put_to_use: putToUse, acc_dep: accDep, opening: opening.amount });
  });
}

function parseLedgersV2(ledgerSheet: Sheet, out: ParsedImport, flats: string[]): void {
  const problems = out.problems;
  headersMatch(ledgerSheet, 0, LEDGER_HEADERS, problems, 'Ledgers');
  const flatsIn = flatMatcher(flats);
  ledgerSheet.rows.forEach((r, i) => {
    if (i === 0 || r.every(isBlank)) return;
    const row = i + 1;
    const fail = (message: string) => problems.push({ sheet: 'Ledgers', row, message });
    const name = text(r[0]);
    if (!name) return fail('Enter the ledger name');
    const opening = signed(r[2] ?? null, r[3] ?? null, 'opening ');
    if ('error' in opening) return fail(opening.error);
    const group = text(r[1]);
    const found = flatsIn(name);
    const key = ledgerKey(name);
    out.drafts.push({
      row, name, key, group, groupKey: ledgerKey(group), flats: found,
      exactFlat: found.length === 1 && key === ledgerKey(`Flat ${found[0]}`), opening: opening.amount,
    });
  });
}

/** The first day of the financial year an import's "As on" date falls in (as the database's fy_start_of) */
export function importYearStart(asOf: string | null): string | null {
  if (!asOf) return null;
  const y = +asOf.slice(0, 4);
  return `${+asOf.slice(5, 7) >= 4 ? y : y - 1}-04-01`;
}

const showDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')}-${MONTHS[m - 1].replace(/^./, c => c.toUpperCase())}-${y}`;
};

const NO_ANSWERS: DetailAnswers = { groups: {}, ledgers: {} };

/**
 * A v2 file's rows with the details entered: the head of each group (its own reading unless one was chosen), each
 * member's flat (found in the name unless changed) and each fixed asset's type, date and accumulated depreciation,
 * refused where save_books_import would refuse them. Answers are keyed by group and ledger name, so the same answers
 * fit a re-uploaded file.
 */
export function completeLedgers(drafts: LedgerDraft[], answers: DetailAnswers = NO_ANSWERS, ctx: { asOf: string | null } = { asOf: null }): Completion {
  const yearStart = importYearStart(ctx.asOf);
  const groups = new Map<string, GroupRead>();
  for (const d of drafts) {
    const g = groups.get(d.groupKey);
    if (g) g.count++;
    else {
      const auto = headForGroup(d.group);
      groups.set(d.groupKey, { key: d.groupKey, group: d.group, count: 1, auto, head: answers.groups[d.groupKey] ?? auto });
    }
  }

  const ledgers: LedgerRow[] = [];
  const details: RowDetail[] = [];
  const matched: MatchedFlat[] = [];
  let fileAccDep = 0;
  let enteredAccDep = 0;
  let missing = [...groups.values()].filter(g => !g.head).length;

  for (const d of drafts) {
    let head = headForRow(groups.get(d.groupKey)!.head, d.name, d.opening);
    if (!head) continue;
    const a = answers.ledgers[d.key] ?? {};
    const needs: LedgerNeed[] = [];
    const why: string[] = [];
    const need = (n: LedgerNeed, message: string) => { needs.push(n); why.push(message); };
    let flat: string | null = null;
    let assetType: string | null = null;
    let putToUse: string | null = null;
    let accDep = 0;

    if (head === 'member') {
      const chosen = a.flat || (d.flats.length === 1 ? d.flats[0] : null);
      if (d.flats.length === 1) {
        matched.push({ row: d.row, key: d.key, name: d.name, opening: d.opening, flat: d.flats[0], chosen: chosen!, exact: d.exactFlat });
      } else if (!chosen) need('flat', 'Choose the flat');
      if (chosen === NOT_A_FLAT) head = 'other_asset';
      else flat = chosen;
      if (d.flats.length !== 1) {
        details.push({ row: d.row, key: d.key, name: d.name, group: d.group, opening: d.opening, head: 'member', needs, why, flatChoices: d.flats.length > 1 ? d.flats : [] });
      }
    } else if (head === 'fixed_asset') {
      assetType = a.asset_type?.trim() || null;
      if (!assetType) need('asset_type', 'Choose the asset type');
      // save_books_import: a date on or before the year's start when the asset has an opening
      if (a.put_to_use) putToUse = parseDate(a.put_to_use);
      if (a.put_to_use && !putToUse) need('put_to_use', 'Enter the put-to-use date');
      else if (d.opening !== 0 && !putToUse) need('put_to_use', 'Enter the put-to-use date');
      else if (d.opening !== 0 && putToUse && yearStart && putToUse >= yearStart) {
        const lastDay = new Date(Date.parse(`${yearStart}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
        need('put_to_use', `The put-to-use date must be on or before ${showDay(lastDay)}`);
      }
      if (a.acc_dep !== undefined && a.acc_dep !== null) {
        if (!Number.isFinite(a.acc_dep) || a.acc_dep < 0) need('acc_dep', 'Accumulated depreciation is not a valid amount');
        else if (round2(a.acc_dep) > d.opening) {
          accDep = round2(a.acc_dep);
          need('acc_dep', `Accumulated depreciation cannot be more than the cost (${rupees(d.opening)})`);
        } else accDep = round2(a.acc_dep);
      }
      enteredAccDep += accDep;
      details.push({ row: d.row, key: d.key, name: d.name, group: d.group, opening: d.opening, head: 'fixed_asset', needs, why, flatChoices: [] });
    } else if (head === 'acc_dep') {
      fileAccDep -= d.opening;
    }

    if (needs.length) missing++;
    else ledgers.push({ row: d.row, name: d.name, head, flat, asset_type: assetType, put_to_use: putToUse, acc_dep: accDep, opening: d.opening });
  }

  const accDep = { file: round2(fileAccDep) || 0, entered: round2(enteredAccDep) || 0 };
  const blocker = accDep.file === accDep.entered ? null
    : `Accumulated depreciation entered on the assets (${rupees(accDep.entered)}) must equal the accumulated depreciation in the file (${rupees(accDep.file)})`;
  return { ledgers, groups: [...groups.values()], details, matched, missing, accDep, blocker, ready: missing === 0 && !blocker };
}

/**
 * Reads a filled template. `flats` (the society's flat labels, as books_import_template_data gives them) lets a v2
 * file find each member's flat in its name; what a v2 file still lacks is listed in `missing`.
 */
export function parseImportWorkbook(sheets: Sheet[], opts: { flats?: string[] } = {}): ParsedImport {
  const out: ParsedImport = { version: null, asOf: null, ledgers: [], drafts: [], lines: [], tb: [], problems: [] };
  const problems = out.problems;

  const versionSheet = findSheet(sheets, '_sahvaas');
  const versionText = versionSheet ? text(versionSheet.rows[0]?.[1]) : null;
  const version = versionText === TEMPLATE_VERSION ? 2 : versionText === TEMPLATE_V1 ? 1 : null;
  if (!version) {
    problems.push({ sheet: 'File', row: null, message: NOT_TEMPLATE });
    return out;
  }
  out.version = version;

  const ledgerSheet = findSheet(sheets, 'Ledgers');
  const txnSheet = findSheet(sheets, 'Transactions');
  const tbSheet = findSheet(sheets, 'Trial Balance');
  for (const [s, name] of [[ledgerSheet, 'Ledgers'], [txnSheet, 'Transactions'], [tbSheet, 'Trial Balance']] as const) {
    if (!s) problems.push({ sheet: 'File', row: null, message: `The "${name}" sheet is missing: download the template again from Sahvaas` });
  }
  if (!ledgerSheet || !txnSheet || !tbSheet) return out;

  // Ledgers
  if (version === 2) parseLedgersV2(ledgerSheet, out, opts.flats ?? []);
  else parseLedgersV1(ledgerSheet, out);

  // Transactions
  headersMatch(txnSheet, 0, TXN_HEADERS, problems, 'Transactions');
  const txnRows = txnSheet.rows.map((r, i) => ({ r, i })).filter(x => x.i > 0 && !x.r.every(isBlank));
  if (txnRows.length > LINE_LIMIT) {
    problems.push({ sheet: 'Transactions', row: null, message: 'More than 50,000 transaction lines: ask Sahvaas support' });
  } else {
    for (const { r, i } of txnRows) {
      const row = i + 1;
      const fail = (message: string) => problems.push({ sheet: 'Transactions', row, message });
      const date = parseDate(r[0] ?? null);
      if (!date) { fail(`Date ${BAD_DATE}`); continue; }
      const vt = voucherType(r[1] ?? null);
      if (vt === undefined) { fail('Choose a voucher type from the list'); continue; }
      const voucherNo = text(r[2]);
      if (!voucherNo) { fail('Enter the voucher no'); continue; }
      const ledger = text(r[3]);
      if (!ledger) { fail('Enter the ledger'); continue; }
      if (isBlank(r[4]) && isBlank(r[5])) { fail('Enter a debit or a credit'); continue; }
      const amt = signed(r[4] ?? null, r[5] ?? null);
      if ('error' in amt) { fail(amt.error); continue; }
      out.lines.push({ row, date, voucher_type: vt, voucher_no: voucherNo, ledger, amount: amt.amount, narration: text(r[6]), reference: text(r[7]) });
    }
  }

  // Trial balance
  const asOn = parseDate(tbSheet.rows[0]?.[1] ?? null);
  if (norm(tbSheet.rows[0]?.[0]) !== norm('As on') || !asOn) {
    problems.push({ sheet: 'Trial Balance', row: 1, message: 'Enter the "As on" date in cell B1' });
  } else {
    out.asOf = asOn;
  }
  headersMatch(tbSheet, 2, TB_HEADERS, problems, 'Trial Balance');
  tbSheet.rows.forEach((r, i) => {
    if (i < 3 || r.every(isBlank)) return;
    const row = i + 1;
    const fail = (message: string) => problems.push({ sheet: 'Trial Balance', row, message });
    const name = text(r[0]);
    if (!name) return fail('Enter the name');
    const amt = signed(r[1] ?? null, r[2] ?? null);
    if ('error' in amt) return fail(amt.error);
    out.tb.push({ row, name, amount: amt.amount });
  });

  return out;
}

// ---------------------------------------------------------------- template

const HOW_TO_FILL: Cell[][] = [
  ['How to fill this workbook'],
  [null],
  ['1. Fill the three sheets: Ledgers, Transactions and Trial Balance. Do not rename or delete any sheet.'],
  ['2. One import covers one financial year: openings as on the 31 March before it, then every voucher from 1 April up to the "As on" date.'],
  ['3. Ledgers: one row per account: its name, its Group and its opening balance, as your old software lists them (a ledger list copied out of Tally fits as it is). The Group can be a Tally group such as Sundry Debtors, Bank Accounts or Duties & Taxes, or a Sahvaas head from the list. After upload Sahvaas shows the head it read for each group, and you can change it. Opening balance goes in Opening debit or Opening credit, never both.'],
  ['4. Flat and asset details are asked after upload. Sahvaas finds each member\'s flat in the ledger name (for example "A-101 Sharma"), shows the flats it found to check, and asks for any it cannot find; for each fixed asset it asks the Asset type, the Put-to-use date and the Accumulated depreciation. Enter a fixed asset\'s cost as its Opening debit, and the accumulated depreciation as one row in the Fixed Assets group with "depreciation" in its name and the total as its Opening credit.'],
  ['   If your books keep only the written-down value, enter that value as the cost and 0 as the accumulated depreciation.'],
  ['5. Transactions: one row per line of a voucher. Lines with the same Voucher no make one voucher, and its debits must equal its credits.'],
  ['6. Trial Balance: type the "As on" date in cell B1, then list every ledger with its closing balance. Put each member and each vendor on its own row, named as in Ledgers; leave out group totals such as Sundry Debtors.'],
  ['7. Type dates as DD-MM-YYYY, for example 01-05-2026 for 1 May 2026: the date cells are text, so Excel keeps them as typed. Amounts are plain numbers.'],
  ['Fund / Reserve covers share capital and the Income & Expenditure account.'],
  [null],
  ['Example 1: a bill'],
  ['Repair bill of 2,000 for the pump. Voucher type "Bill", Voucher no B-1. Debit 2000 on Repairs, Credit 2000 on the vendor.'],
  ['Example 2: a receipt'],
  ['Maintenance of 5,000 received in the bank. Voucher type "Receipt". Debit 5000 on the Bank ledger, Credit 5000 on the member.'],
  ['Example 3: an expense with TDS'],
  ['Fee of 10,000 with 1,000 TDS cut. Voucher type "Payment". Debit 10000 on the expense, Credit 9000 on Bank, Credit 1000 on TDS payable.'],
  ['Example 4: a vendor bill on credit'],
  ['Bill of 8,000 not yet paid. Voucher type "Bill". Debit 8000 on the expense, Credit 8000 on the vendor. Pay it later with a Payment voucher.'],
  ['Example 5: a cash-basis conversion entry'],
  ['If your books do not track dues from members, add each member as a row on Ledgers with Group "Member". Then pass one Journal in Transactions: debit the members, credit the Income & Expenditure account or a fund.'],
];

export function buildImportTemplate(data: TemplateData): WriteSheet[] {
  const headLabel = (k: HeadKey) => HEADS.find(h => h.key === k)!.label;

  // v2: name, group and opening; a member's flat is found in "Flat <label>" after upload
  const ledgerRows: Cell[][] = [LEDGER_HEADERS];
  for (const l of data.ledgers) ledgerRows.push([l.name, headLabel(l.head), null, null]);
  for (const f of data.flats) ledgerRows.push([`Flat ${f}`, headLabel('member'), null, null]);
  for (const v of data.vendors) ledgerRows.push([v, headLabel('vendor'), null, null]);

  // Hidden sheet: version in B1, then the dropdown lists from row 3.
  const listRows = Math.max(HEADS.length, VOUCHER_TYPES.length);
  const hidden: Cell[][] = [
    ['template', TEMPLATE_VERSION],
    ['Groups', 'Voucher types'],
  ];
  for (let i = 0; i < listRows; i++) hidden.push([HEADS[i]?.label ?? null, VOUCHER_TYPES[i] ?? null]);
  const listRef = (col: string, n: number) => `=_sahvaas!$${col}$3:$${col}$${2 + Math.max(n, 1)}`;

  // The date cells are text: a DD-MM-YYYY typed into a General cell is read by the computer's own date order (en-US
  // Excel makes 01-05-2026 the 5th of January); as text it reaches parseDate as typed
  return [
    { name: 'How to fill', rows: [[`Society: ${data.society_name}`], ...HOW_TO_FILL], widths: [120] },
    {
      name: 'Ledgers',
      rows: ledgerRows,
      widths: [36, 26, 16, 16],
      // the Sahvaas heads as a dropdown, but any other group (Tally's own) may be typed or pasted
      lists: [{ range: `B2:B${LEDGER_LIST_ROWS}`, source: listRef('A', HEADS.length), allowOther: true }],
    },
    {
      name: 'Transactions',
      rows: [TXN_HEADERS],
      widths: [14, 14, 14, 30, 14, 14, 36, 16],
      lists: [
        { range: `B2:B${LINE_LIMIT + 1}`, source: listRef('B', VOUCHER_TYPES.length) },
        { range: `D2:D${LINE_LIMIT + 1}`, source: `=Ledgers!$A$2:$A$${LEDGER_LIST_ROWS}` },
      ],
      textColumns: [0],
    },
    { name: 'Trial Balance', rows: [['As on', null], [null], TB_HEADERS], widths: [36, 16, 16], textCells: ['B1'] },
    { name: '_sahvaas', rows: hidden, hidden: true },
  ];
}

// ---------------------------------------------------------------- ledgers card

/**
 * The Ledgers rows the card lists, at most `limit`: rows that need a choice first, then rows Sahvaas will create,
 * then matched rows, each in sheet order (so a row to fix is never past the cut), with how many of each there are
 */
export function ledgerRowsFirst<T extends { row: number; action: string }>(rows: T[], limit: number) {
  const rank = (a: string) => (a === 'problem' ? 0 : a === 'create' ? 1 : 2);
  const shown = [...rows].sort((a, b) => rank(a.action) - rank(b.action) || a.row - b.row).slice(0, limit);
  const count = (a: string) => rows.filter(r => r.action === a).length;
  return { shown, problem: count('problem'), create: count('create'), match: count('match') };
}

// ---------------------------------------------------------------- match screen

/** The trial balance match rows to show: all of them, or only those that do not agree */
export function matchFilter<T extends { status: string }>(rows: T[], mode: 'all' | 'problems'): T[] {
  return mode === 'all' ? rows : rows.filter(r => r.status !== 'match');
}

const HEAD_GROUP: Record<string, string> = {
  income: 'income', expense: 'expenses', bank: 'bank_accounts', cash: 'cash_in_hand', fund: 'capital_funds',
  duties_taxes: 'duties_taxes', other_liability: 'current_liabilities', investment: 'investments',
  loans_advances: 'loans_advances', other_asset: 'current_assets',
};

/** Ledgers a Ledgers row of this head may be pointed at: active, under the head's system group (the server's rule); `keep` stays so a mapped code still shows */
export function ledgersForHead<L extends { code: string; group_id: string; is_active: boolean }>(
  head: string,
  groups: { id: string; parent_id: string | null; system_key: string | null }[],
  ledgers: L[],
  keep?: string | null,
): L[] {
  const want = HEAD_GROUP[head];
  const byId = new Map(groups.map(g => [g.id, g]));
  const systemKey = (id: string): string | null => {
    for (let g = byId.get(id), i = 0; g && i < 50; g = g.parent_id ? byId.get(g.parent_id) : undefined, i++) {
      if (g.system_key) return g.system_key;
    }
    return null;
  };
  return ledgers.filter(l => l.code === keep || (l.is_active && !!want && systemKey(l.group_id) === want));
}

// ---------------------------------------------------------------- corrections

/** The rupee text the database uses in its messages: Indian grouping, two decimals, no sign */
function rupees(n: number): string {
  return `₹${Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Why a correction's lines cannot be sent yet (same text as the database), or null when they balance */
export function correctionProblem(lines: { amount: number }[]): string | null {
  const sum = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  return sum === 0 ? null : `Debits and credits must be equal (difference ${rupees(sum)})`;
}

export interface CorrectionTarget {
  value: string; // L:<code>, F:<unit id> or V:<vendor id>
  label: string;
  group: 'Ledgers' | 'Flats' | 'Vendors';
}

/**
 * What a correction line can point at, as one list the dialog builds once (only the line being changed shows a
 * picker, so an opening of a thousand lines does not render a thousand copies of it), and the name of any target:
 * the list's, else the voucher's own line's (a ledger the list leaves out, such as a fixed-asset one copied unchanged)
 */
export function correctionTargets(
  ledgers: { code: string; name: string }[],
  flats: { unit_id: string; name: string; owner_name?: string | null }[],
  vendors: { vendor_id: string; name: string }[],
  voucherLines: { code: string | null; ledger_name: string | null; unit_id: string | null; vendor_id: string | null; party_name: string | null }[],
): { targets: CorrectionTarget[]; labelOf: (value: string) => string } {
  const targets: CorrectionTarget[] = [
    ...ledgers.map(l => ({ value: `L:${l.code}`, label: `${l.name} (${l.code})`, group: 'Ledgers' as const })),
    ...flats.map(f => ({ value: `F:${f.unit_id}`, label: `Flat ${f.name}${f.owner_name ? ` (${f.owner_name})` : ''}`, group: 'Flats' as const })),
    ...vendors.map(v => ({ value: `V:${v.vendor_id}`, label: v.name, group: 'Vendors' as const })),
  ];
  const labels = new Map(targets.map(t => [t.value, t.label]));
  for (const l of voucherLines) {
    const value = l.unit_id ? `F:${l.unit_id}` : l.vendor_id ? `V:${l.vendor_id}` : `L:${l.code ?? ''}`;
    if (!labels.has(value)) labels.set(value, l.unit_id || l.vendor_id ? (l.party_name ?? value.slice(2)) : `${l.ledger_name ?? l.code} (${l.code})`);
  }
  return { targets, labelOf: (value: string) => labels.get(value) ?? (value.length > 2 ? value.slice(2) : 'Choose…') };
}

/** What the CA may do with an imported voucher: a removed one is done; one with a correction waiting can be withdrawn */
export function voucherActions(v: { status: string; pending_correction_id: string | null }, canManage: boolean) {
  const open = canManage && v.status !== 'removed';
  return { correct: open && !v.pending_correction_id, remove: open && !v.pending_correction_id, withdraw: open && !!v.pending_correction_id };
}

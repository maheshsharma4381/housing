'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Loader2, Send, Undo2 } from 'lucide-react';
import { supabase } from '../lib/supabase/client';
import { formatINR } from '../lib/inr';
import { EMPTY_CHART, type Chart } from '../lib/chart';
import { readXlsx, writeXlsx } from '../lib/xlsx';
import {
  CHUNK_SIZE, HEADS, buildImportTemplate, chunks, ledgerRowsFirst, ledgersForHead, matchFilter, parseImportWorkbook,
  type DetailAnswers, type ImportProblem, type LedgerRow, type LineRow, type ParsedImport, type TemplateData,
} from '../lib/books-import';
import { PRIOR_PERIOD_CODE } from '../lib/year-close';
import { Banner } from './Banner';
import { BooksImportDetails } from './BooksImportDetails';
import { BooksImportVouchers } from './BooksImportVouchers';
import { Card, CardBody, CardHeader } from './ui/Card';
import { Button } from './ui/Button';
import { Badge, type BadgeTone } from './ui/Badge';
import { Field, fieldClass } from './ui/Field';
import { toast } from './ui/feedback';

interface ImportLedger { row: number; name: string; head: string; action: 'match' | 'create' | 'problem'; code: string | null; sahvaas_name: string | null }
interface MatchRow { key: string; name: string; old_names: string[]; theirs: number | null; ours: number | null; difference: number; status: string; hint: string | null }
interface Match {
  rows: MatchRow[]; their_debit: number; their_credit: number; our_debit: number; our_credit: number;
  total_difference: number; can_submit: boolean; blocker: string | null;
}
interface BooksImportState {
  status: string; id: string | null; as_of: string | null; file_name: string | null; problem_count: number;
  problems: { sheet: string; row: number | null; message: string }[]; ledgers: ImportLedger[]; match: Match | null;
  submitted_at: string | null; decided_at: string | null; decision_note: string | null; submitted_by_name: string | null;
}
interface Parsed { ledgers: LedgerRow[]; lines: LineRow[] }
// a v2 file read but not saved, and the society's flats and asset types to pick from
interface Details { fileName: string; result: ParsedImport; flats: string[]; assetTypes: string[] }
const NO_ANSWERS: DetailAnswers = { groups: {}, ledgers: {} };
// the details step's answers (heads per group, flats and asset details per ledger name) for this tab, so an upload
// of the fixed file keeps them
const answersKey = (societyId: string) => `sahvaas:books-import-answers:${societyId}`;
function storedAnswers(societyId: string): DetailAnswers {
  try {
    const raw = typeof window === 'undefined' ? null : window.sessionStorage.getItem(answersKey(societyId));
    const a = raw ? (JSON.parse(raw) as Partial<DetailAnswers>) : null;
    return a && typeof a === 'object' ? { groups: a.groups ?? {}, ledgers: a.ledgers ?? {} } : NO_ANSWERS;
  } catch {
    return NO_ANSWERS;
  }
}

const SHOWN = 200;
// as import_norm: letters and digits of any script, lower case
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const showDate = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const num = (v: number) => v.toLocaleString('en-IN');
const side = (v: number) => `${formatINR(Math.abs(v))} ${v < 0 ? 'Cr' : 'Dr'}`;
const ACTIONS: Record<ImportLedger['action'], { label: string; tone: BadgeTone }> = {
  match: { label: 'Matched', tone: 'success' },
  create: { label: 'Will be created', tone: 'info' },
  problem: { label: 'Needs a choice', tone: 'warning' },
};
const STATUSES: Record<string, { label: string; tone: BadgeTone }> = {
  match: { label: 'Match', tone: 'success' },
  mismatch: { label: 'Mismatch', tone: 'danger' },
  only_theirs: { label: 'Only in the old software', tone: 'warning' },
  only_ours: { label: 'Only in Sahvaas', tone: 'warning' },
};
const th = 'py-1.5 pr-3 font-medium text-fg-subtle';

/**
 * Books import (CA login): the old software's books as an Excel file. Download the template, fill it,
 * upload it, fix what the screen lists, check the trial balance match and submit it to the committee.
 */
export const BooksImport: React.FC<{ societyId: string; canManage: boolean; onChanged?: () => void }> = ({ societyId, canManage, onChanged }) => {
  const [data, setData] = useState<BooksImportState | null>(null);
  const [chart, setChart] = useState<Chart>(EMPTY_CHART);
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [fileProblems, setFileProblems] = useState<ImportProblem[]>([]);
  const [details, setDetails] = useState<Details | null>(null);
  const [answers, setAnswers] = useState<DetailAnswers>(() => storedAnswers(societyId));
  const [progress, setProgress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<'all' | 'problems'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const [iRes, cRes] = await Promise.all([
      supabase.rpc('books_import', { p_society_id: societyId }),
      supabase.rpc('chart_of_accounts', { p_society_id: societyId }),
    ]);
    if (iRes.error) setError(iRes.error.message);
    else setData(iRes.data as BooksImportState);
    setChart((cRes.data as Chart | null) ?? EMPTY_CHART);
  }, [societyId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(answersKey(societyId), JSON.stringify(answers));
    } catch {
      // storage full or blocked: the answers still last while the page is open
    }
  }, [answers, societyId]);

  const uploading = progress !== null;
  const editable = canManage && (data?.status === 'none' || data?.status === 'draft');

  const downloadTemplate = async () => {
    if (!supabase) return;
    setBusy(true);
    const { data: t, error: err } = await supabase.rpc('books_import_template_data', { p_society_id: societyId });
    if (err) {
      setBusy(false);
      return void toast.error(err.message);
    }
    const td = t as TemplateData;
    const bytes = await writeXlsx(buildImportTemplate(td));
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(td.society_name || 'society').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-import-template.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
    setBusy(false);
  };

  // Saves the ledgers and trial balance, then sends the lines in parts
  const send = async (fileName: string, result: ParsedImport, ledgers: LedgerRow[]) => {
    if (!supabase) return;
    const { data: id, error: err } = await supabase.rpc('save_books_import', {
      p_society_id: societyId, p_as_of: result.asOf, p_file_name: fileName, p_ledgers: ledgers, p_tb: result.tb,
    });
    if (err) throw new Error(err.message);
    let done = 0;
    for (const part of chunks(result.lines, CHUNK_SIZE)) {
      setProgress(`Uploading lines ${num(done + 1)}–${num(done + part.length)} of ${num(result.lines.length)}`);
      const { error: e2 } = await supabase.rpc('add_books_import_lines', { p_import_id: id, p_lines: part });
      if (e2) throw new Error(e2.message);
      done += part.length;
    }
    setParsed({ ledgers, lines: result.lines });
    setDetails(null);
    setOpen(null);
    await load();
    onChanged?.();
  };

  const guarded = async (label: string, work: () => Promise<void>) => {
    setProgress(label);
    try {
      await work();
    } catch (e) {
      // the server may hold a partial draft: show its real state and drop the old rows
      setParsed(null);
      await load();
      toast.error(`The upload stopped: ${e instanceof Error ? e.message : 'the file could not be uploaded'}. Upload the file again.`);
    } finally {
      setProgress(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const upload = (file: File) => {
    if (!supabase) return;
    const db = supabase;
    setError(null);
    setFileProblems([]);
    setDetails(null);
    return guarded('Reading the file…', async () => {
      await new Promise(r => setTimeout(r, 0)); // let the page paint before the heavy parse
      // the society's flats find each member's flat in its name (a v2 file); its asset types are the choices
      const [sheets, tRes] = await Promise.all([
        file.arrayBuffer().then(b => readXlsx(new Uint8Array(b))),
        db.rpc('books_import_template_data', { p_society_id: societyId }),
      ]);
      if (tRes.error) throw new Error(tRes.error.message);
      const td = tRes.data as TemplateData;
      const result = parseImportWorkbook(sheets, { flats: td.flats });
      if (result.problems.length > 0) {
        setFileProblems(result.problems);
        return;
      }
      // a v2 file always opens the details step: the groups' heads and the flats are checked before anything is saved
      if (result.version === 2) {
        setDetails({ fileName: file.name, result, flats: td.flats, assetTypes: td.asset_types });
        return;
      }
      await send(file.name, result, result.ledgers);
    });
  };

  const saveDetails = (ledgers: LedgerRow[]) => {
    if (!details) return;
    void guarded('Saving…', () => send(details.fileName, details.result, ledgers));
  };

  const mapLedger = async (l: ImportLedger, code: string) => {
    if (!supabase || !data?.id) return;
    setBusy(true);
    const { error: err } = await supabase.rpc('map_books_import_ledger', { p_import_id: data.id, p_norm: l.name, p_code: code || null });
    if (err) toast.error(err.message);
    else await load();
    setBusy(false);
  };

  const run = async (fn: 'submit_books_import' | 'withdraw_books_import', done: string) => {
    if (!supabase) return;
    setBusy(true);
    const { error: err } = await supabase.rpc(fn, { p_society_id: societyId });
    if (err) toast.error(err.message);
    else {
      toast.success(done);
      await load();
      onChanged?.();
    }
    setBusy(false);
  };

  const rows = useMemo(() => matchFilter(data?.match?.rows ?? [], filter), [data, filter]);
  // rows to fix or create first, so none is past the cut
  const ledgerRows = useMemo(() => ledgerRowsFirst(data?.ledgers ?? [], SHOWN), [data]);
  const openRow = data?.match?.rows.find(r => r.key === open) ?? null;
  const statement = useMemo(() => {
    if (!openRow || !parsed) return null;
    const names = new Set(openRow.old_names.map(norm));
    let balance = parsed.ledgers.filter(l => names.has(norm(l.name))).reduce((s, l) => s + l.opening, 0);
    const opening = balance;
    const lines = parsed.lines.filter(l => names.has(norm(l.ledger)))
      .sort((a, b) => a.date.localeCompare(b.date) || a.row - b.row)
      .map(l => ({ ...l, balance: (balance += l.amount) }));
    return { opening, lines };
  }, [openRow, parsed]);

  if (!data) return error ? <Banner tone="error">{error}</Banner> : (
    <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 className="w-4 h-4 animate-spin" /> Loading import…</div>
  );

  const problems = fileProblems.length > 0 ? fileProblems : data.problems;
  const problemCount = fileProblems.length > 0 ? fileProblems.length : data.problem_count;
  const match = data.match;
  const submitBlock = fileProblems.length > 0 ? 'Fix the problems first' : !match ? (data.problem_count > 0 ? 'Fix the problems first' : 'Upload the file first') : match.can_submit ? null : match.blocker;

  return (
    <div className="space-y-5 text-xs">
      <p className="text-fg-muted">
        Bring the old software&apos;s books into Sahvaas from an Excel file. The committee approves it before anything reaches the books.
      </p>
      <Banner tone="error">{error}</Banner>
      {data.status === 'submitted' && <Banner tone="info">Waiting for the committee</Banner>}
      {data.status === 'draft' && data.decision_note && <Banner tone="error">Sent back: {data.decision_note}</Banner>}
      {data.status === 'approved' && <Banner tone="success">Approved on {showDate(data.decided_at)}</Banner>}

      {/* the template carries the society's ledgers, flats and vendors: only someone who prepares the import gets it */}
      {canManage && (
        <Card>
          <CardHeader title="1. Template" description="Download the Excel file, fill in your ledgers, vouchers and trial balance, and save it." />
          <CardBody>
            <Button variant="secondary" size="sm" leftIcon={<Download className="w-4 h-4" />} loading={busy && !uploading} onClick={downloadTemplate}>Download template</Button>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader title="2. Upload" description={data.file_name ? `Current file: ${data.file_name}` : undefined} />
        <CardBody className="space-y-2">
          {editable ? (
            <Field label="Filled template (.xlsx)">
              <input ref={fileRef} type="file" accept=".xlsx" disabled={uploading}
                onChange={e => { const f = e.target.files?.[0]; if (f) upload(f); }}
                className={`${fieldClass} h-auto py-2`} />
            </Field>
          ) : (
            <p className="text-fg-muted">{canManage ? 'The file cannot be changed now.' : 'You can view this import but not change it.'}</p>
          )}
          {progress && <div className="flex items-center gap-2 text-fg-muted"><Loader2 className="w-4 h-4 animate-spin" /> {progress}</div>}
        </CardBody>
      </Card>

      {details && (
        <BooksImportDetails drafts={details.result.drafts} flats={details.flats} assetTypes={details.assetTypes} asOf={details.result.asOf}
          answers={answers} setAnswers={setAnswers} busy={uploading} onSave={saveDetails} onCancel={() => setDetails(null)} />
      )}

      {!details && problemCount > 0 && (
        <Card>
          <CardHeader title={`Fix these in the Excel file and upload it again (${problemCount})`} />
          <CardBody className="overflow-x-auto">
            <table className="w-full text-left">
              <thead><tr><th className={th}>Sheet</th><th className={th}>Row</th><th className={th}>Message</th></tr></thead>
              <tbody className="divide-y divide-border">
                {problems.map((p, i) => (
                  <tr key={i}><td className="py-1.5 pr-3 text-fg">{p.sheet}</td><td className="py-1.5 pr-3 text-fg-muted">{p.row ?? ''}</td><td className="py-1.5 text-fg">{p.message}</td></tr>
                ))}
              </tbody>
            </table>
            {problemCount > problems.length && <p className="pt-2 text-fg-muted">Showing the first {problems.length} of {problemCount}.</p>}
          </CardBody>
        </Card>
      )}

      {!details && fileProblems.length === 0 && data.ledgers.length > 0 && (
        <Card>
          <CardHeader title="3. Ledgers" description="Each ledger in the file is matched to a Sahvaas ledger or created. Pick an existing ledger to change the choice." />
          <CardBody className="overflow-x-auto">
            <p className="pb-2 text-fg-muted">
              {num(ledgerRows.problem)} need a choice · {num(ledgerRows.create)} will be created · {num(ledgerRows.match)} matched
            </p>
            <table className="w-full text-left">
              <thead><tr><th className={th}>Name</th><th className={th}>Head</th><th className={th}>Status</th><th className={th}>Sahvaas ledger</th></tr></thead>
              <tbody className="divide-y divide-border">
                {ledgerRows.shown.map(l => {
                  const a = ACTIONS[l.action];
                  const pickable = l.head !== 'member' && l.head !== 'vendor';
                  return (
                    <tr key={l.row}>
                      <td className="py-1.5 pr-3 text-fg">{l.name}</td>
                      <td className="py-1.5 pr-3 text-fg-muted">{HEADS.find(h => h.key === l.head)?.label ?? l.head}</td>
                      <td className="py-1.5 pr-3"><Badge tone={a.tone} dot>{a.label}</Badge></td>
                      <td className="py-1.5">
                        {pickable ? (
                          <select aria-label="Use an existing ledger" value={l.code ?? ''} disabled={!editable || busy || uploading}
                            onChange={e => mapLedger(l, e.target.value)} className={`${fieldClass} h-8 text-xs`}>
                            <option value="">{l.action === 'create' ? 'Will be created' : 'Use an existing ledger'}</option>
                            {ledgersForHead(l.head, chart.groups, chart.ledgers, l.code).filter(c => c.code !== PRIOR_PERIOD_CODE || c.code === l.code).map(c => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
                          </select>
                        ) : <span className="text-fg-muted">{l.sahvaas_name ?? ''}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {data.ledgers.length > SHOWN && (
              <p className="pt-2 text-fg-muted">Showing {SHOWN} of {num(data.ledgers.length)} ledgers: those that need a choice or will be created come first.</p>
            )}
          </CardBody>
        </Card>
      )}

      {!details && fileProblems.length === 0 && match && (
        <Card>
          <CardHeader title="4. Trial balance match" description={`Old software: Dr ${formatINR(match.their_debit)} / Cr ${formatINR(match.their_credit)}. Sahvaas: Dr ${formatINR(match.our_debit)} / Cr ${formatINR(match.our_credit)}. Total difference ${formatINR(match.total_difference)}.`} />
          <CardBody className="space-y-3">
            <div className="flex gap-2">
              {(['all', 'problems'] as const).map(m => (
                <Button key={m} size="sm" variant={filter === m ? 'primary' : 'secondary'} onClick={() => setFilter(m)}>{m === 'all' ? 'All' : 'Only problems'}</Button>
              ))}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead><tr><th className={th}>Name</th><th className={th}>Old software</th><th className={th}>Sahvaas</th><th className={th}>Difference</th><th className={th}>Hint</th></tr></thead>
                <tbody className="divide-y divide-border">
                  {rows.slice(0, SHOWN).map(r => {
                    const s = STATUSES[r.status] ?? STATUSES.mismatch;
                    return (
                      <tr key={r.key} onClick={() => setOpen(open === r.key ? null : r.key)} className="cursor-pointer hover:bg-surface-muted">
                        <td className="py-1.5 pr-3 text-fg">{r.name}</td>
                        <td className="py-1.5 pr-3 text-fg-muted">{r.theirs === null ? '' : side(r.theirs)}</td>
                        <td className="py-1.5 pr-3 text-fg-muted">{r.ours === null ? '' : side(r.ours)}</td>
                        <td className="py-1.5 pr-3">{r.difference === 0 ? <Badge tone={s.tone} dot>{s.label}</Badge> : <span className="text-danger">{side(r.difference)}</span>}</td>
                        <td className="py-1.5 text-fg-muted">{r.hint ?? ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {rows.length === 0 && <p className="py-2 text-fg-muted">Nothing to show.</p>}
              {rows.length > SHOWN && <p className="pt-2 text-fg-muted">Showing the first {SHOWN} of {num(rows.length)} rows.</p>}
            </div>
            {openRow && (
              <div className="rounded-xl border border-border p-3 space-y-2">
                <div className="font-semibold text-fg">Lines of {openRow.name}</div>
                {!statement ? <p className="text-fg-muted">Upload the file again to see its lines</p> : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left">
                      <thead><tr><th className={th}>Date</th><th className={th}>Voucher</th><th className={th}>Narration</th><th className={th}>Amount</th><th className={th}>Balance</th></tr></thead>
                      <tbody className="divide-y divide-border">
                        <tr><td className="py-1.5 pr-3 text-fg-muted" colSpan={4}>Opening</td><td className="py-1.5 text-fg">{side(statement.opening)}</td></tr>
                        {statement.lines.slice(0, SHOWN).map((l, i) => (
                          <tr key={i}>
                            <td className="py-1.5 pr-3 text-fg-muted">{showDate(l.date)}</td>
                            <td className="py-1.5 pr-3 text-fg">{[l.voucher_type, l.voucher_no].filter(Boolean).join(' ')}</td>
                            <td className="py-1.5 pr-3 text-fg-muted">{l.narration ?? ''}</td>
                            <td className="py-1.5 pr-3 text-fg">{side(l.amount)}</td>
                            <td className="py-1.5 text-fg">{side(l.balance)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {statement.lines.length > SHOWN && <p className="pt-2 text-fg-muted">Showing the first {SHOWN} of {num(statement.lines.length)} lines.</p>}
                  </div>
                )}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {data.status === 'approved' && <BooksImportVouchers societyId={societyId} canManage={canManage} />}

      {canManage && !details && (data.status === 'draft' || data.status === 'submitted') && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {data.status === 'draft' && (
              <Button leftIcon={<Send className="w-4 h-4" />} loading={busy && !uploading} disabled={uploading || !!submitBlock}
                onClick={() => run('submit_books_import', 'Sent to the committee for approval.')}>Submit for approval</Button>
            )}
            {data.status === 'submitted' && (
              <Button variant="secondary" leftIcon={<Undo2 className="w-4 h-4" />} loading={busy} onClick={() => run('withdraw_books_import', 'Withdrawn. You can edit it again.')}>Withdraw</Button>
            )}
          </div>
          {data.status === 'draft' && submitBlock && <p className="text-fg-muted">{submitBlock}</p>}
        </div>
      )}
    </div>
  );
};

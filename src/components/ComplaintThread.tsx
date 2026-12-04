'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase/client';
import { Banner } from './Banner';
import { Complaint, ComplaintStatus } from '../types/database';
import { Send, Loader2, Save } from 'lucide-react';

interface UpdateRow {
  id: string;
  message: string;
  created_at: string;
  author_id: string;
  profiles: { full_name: string } | null;
}

export interface CommitteeOption {
  user_id: string;
  name: string;
}

interface ComplaintThreadProps {
  complaint: Complaint;
  currentUserId?: string;
  /** Committee view: can change status, assignee and resolution notes */
  canManage: boolean;
  committee?: CommitteeOption[];
  onChanged: () => void;
  /** The society's plan has ended (054): the thread can be read, not replied to */
  readOnly?: boolean;
}

const STATUSES: ComplaintStatus[] = ['open', 'in_progress', 'resolved', 'closed'];

export const ComplaintThread: React.FC<ComplaintThreadProps> = ({ complaint, currentUserId, canManage, committee = [], onChanged, readOnly = false }) => {
  const [updates, setUpdates] = useState<UpdateRow[]>([]);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<ComplaintStatus>(complaint.status);
  const [assignedTo, setAssignedTo] = useState(complaint.assigned_to ?? '');
  const [resolution, setResolution] = useState(complaint.resolution_notes ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) return;
    const { data, error: loadErr } = await supabase
      .from('complaint_updates')
      .select('id, message, created_at, author_id, profiles:author_id (full_name)')
      .eq('complaint_id', complaint.id)
      .order('created_at');
    if (loadErr) setError(loadErr.message);
    setUpdates(((data ?? []) as unknown) as UpdateRow[]);
  }, [complaint.id]);

  useEffect(() => {
    load();
  }, [load]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !currentUserId || !message.trim()) return;
    setSending(true);
    const { error: insErr } = await supabase.from('complaint_updates').insert({
      society_id: complaint.society_id,
      complaint_id: complaint.id,
      author_id: currentUserId,
      message: message.trim(),
    });
    setSending(false);
    if (insErr) return setError(insErr.message);
    setMessage('');
    load();
  };

  const saveWorkflow = async () => {
    if (!supabase) return;
    if ((status === 'resolved' || status === 'closed') && !resolution.trim()) {
      setError('Add resolution notes before marking the ticket resolved.');
      return;
    }
    setSaving(true);
    setError(null);
    const { error: updErr } = await supabase
      .from('complaints')
      .update({ status, assigned_to: assignedTo || null, resolution_notes: resolution.trim() || null })
      .eq('id', complaint.id);
    setSaving(false);
    if (updErr) return setError(updErr.message);
    onChanged();
  };

  const inputClass = 'bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  return (
    <div className="space-y-3 text-xs pt-3 border-t border-border">
      <p className="text-fg whitespace-pre-line">{complaint.description}</p>
      {complaint.resolution_notes && !canManage && (
        <div className="p-3 rounded-xl bg-success-soft border border-success/20 text-success">
          <strong>Resolution:</strong> {complaint.resolution_notes}
        </div>
      )}
      <Banner tone="error">{error}</Banner>

      {updates.length > 0 && (
        <div className="space-y-2">
          {updates.map(u => (
            <div key={u.id} className={`p-2.5 rounded-xl max-w-[85%] ${u.author_id === currentUserId ? 'ml-auto bg-brand-soft text-brand-ink' : 'bg-surface-muted text-fg'}`}>
              <div className="text-xs text-fg-muted mb-0.5">
                {u.author_id === currentUserId ? 'You' : u.profiles?.full_name ?? 'Society office'} • {new Date(u.created_at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
              </div>
              {u.message}
            </div>
          ))}
        </div>
      )}

      {complaint.status !== 'closed' && !readOnly && (
        <form onSubmit={send} className="flex gap-2">
          <input value={message} onChange={e => setMessage(e.target.value)} maxLength={2000} placeholder="Add an update…" className={`flex-1 ${inputClass}`} />
          <button type="submit" disabled={sending || !message.trim()} className="px-3 rounded-xl bg-brand-strong hover:bg-brand-hover text-on-brand cursor-pointer disabled:opacity-50">
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </form>
      )}

      {canManage && (
        <div className="p-3 rounded-xl bg-canvas border border-border space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <select value={status} onChange={e => setStatus(e.target.value as ComplaintStatus)} className={inputClass}>
              {STATUSES.map(s => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
            </select>
            <select value={assignedTo} onChange={e => setAssignedTo(e.target.value)} className={inputClass}>
              <option value="">Unassigned</option>
              {committee.map(c => <option key={c.user_id} value={c.user_id}>{c.name}</option>)}
            </select>
          </div>
          <input value={resolution} onChange={e => setResolution(e.target.value)} placeholder="Resolution notes (shown to the resident)" className={`w-full ${inputClass}`} />
          <button onClick={saveWorkflow} disabled={saving} className="w-full py-2 rounded-lg bg-surface-muted hover:bg-border text-fg font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50">
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save Ticket
          </button>
        </div>
      )}
    </div>
  );
};

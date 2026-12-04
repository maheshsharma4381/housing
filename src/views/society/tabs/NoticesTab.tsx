'use client';

import React, { useState } from 'react';
import { supabase } from '../../../lib/supabase/client';
import { Banner } from '../../../components/Banner';
import { EmptyState } from '../../../components/EmptyState';
import { Notice } from '../../../types/database';
import { FileText, Pin, PinOff, Trash2, Send, Loader2 } from 'lucide-react';
import { NoticeSeen } from '../../../components/NoticeSeen';
import { confirmDialog } from '../../../components/ui/feedback';

const CATEGORIES: { value: Notice['category']; label: string }[] = [
  { value: 'general', label: 'General' },
  { value: 'maintenance', label: 'Maintenance work' },
  { value: 'water_power', label: 'Water / Power' },
  { value: 'agm_egm', label: 'AGM / EGM' },
  { value: 'emergency', label: 'Emergency' },
];

const AUDIENCES: { value: Notice['target_audience']; label: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'owners_only', label: 'Owners only' },
  { value: 'tenants_only', label: 'Tenants only' },
  { value: 'committee_only', label: 'Committee only' },
];

const EXPIRY_OPTIONS = [
  { days: 0, label: 'Never expires' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
];

interface NoticesTabProps {
  societyId: string;
  currentUserId?: string;
  notices: Notice[];
  onChanged: () => void;
  /** The society's plan has ended (054): notices can be read, not published, pinned or deleted */
  viewOnly?: boolean;
}

export const NoticesTab: React.FC<NoticesTabProps> = ({ societyId, currentUserId, notices, onChanged, viewOnly = false }) => {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<Notice['category']>('general');
  const [audience, setAudience] = useState<Notice['target_audience']>('all');
  const [expiryDays, setExpiryDays] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const publish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !currentUserId) return;
    if (title.trim().length < 3 || content.trim().length < 3) {
      setError('Add a title and the notice text.');
      return;
    }
    setSaving(true);
    setError(null);
    const { error: insErr } = await supabase.from('notices').insert({
      society_id: societyId,
      title: title.trim(),
      content: content.trim(),
      category,
      target_audience: audience,
      is_pinned: pinned,
      expires_at: expiryDays ? new Date(Date.now() + expiryDays * 86_400_000).toISOString() : null,
      published_by: currentUserId,
    });
    setSaving(false);
    if (insErr) return setError(insErr.message);
    setTitle('');
    setContent('');
    setPinned(false);
    setNotice('Notice published. Members see it on their dashboard right away.');
    onChanged();
  };

  const togglePin = async (n: Notice) => {
    if (!supabase) return;
    const { error: updErr } = await supabase.from('notices').update({ is_pinned: !n.is_pinned }).eq('id', n.id);
    if (updErr) setError(updErr.message);
    onChanged();
  };

  const remove = async (n: Notice) => {
    if (!supabase || !(await confirmDialog({ title: `Delete the notice "${n.title}"?`, body: 'Residents will no longer see it.', confirmText: 'Delete notice', tone: 'danger' }))) return;
    const { error: delErr } = await supabase.from('notices').delete().eq('id', n.id);
    if (delErr) setError(delErr.message);
    onChanged();
  };

  const sorted = [...notices].sort((a, b) => Number(b.is_pinned) - Number(a.is_pinned) || b.published_at.localeCompare(a.published_at));
  const isExpired = (n: Notice) => Boolean(n.expires_at && new Date(n.expires_at) < new Date());
  const inputClass = 'w-full bg-surface border border-border-strong rounded-lg px-3 py-2 text-fg outline-none focus:border-brand';

  return (
    <div className="space-y-6 text-sm">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-fg">Notices</h2>
        <p className="text-fg-muted">Official circulars replace WhatsApp forwards — members see only notices meant for them.</p>
      </div>

      {!viewOnly && <form onSubmit={publish} className="p-5 rounded-xl bg-surface border border-border space-y-3">
        <Banner tone="error">{error}</Banner>
        <Banner tone="success">{notice}</Banner>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title, e.g. Water supply interruption on Sunday" className={inputClass} />
        <textarea rows={4} value={content} onChange={e => setContent(e.target.value)} placeholder="Notice text" className={inputClass} />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <select value={category} onChange={e => setCategory(e.target.value as Notice['category'])} className={inputClass}>
            {CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
          <select value={audience} onChange={e => setAudience(e.target.value as Notice['target_audience'])} className={inputClass}>
            {AUDIENCES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
          </select>
          <select value={expiryDays} onChange={e => setExpiryDays(Number(e.target.value))} className={inputClass}>
            {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days}>{o.label}</option>)}
          </select>
          <label className="flex items-center gap-2 text-fg cursor-pointer">
            <input type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)} /> Pin to top
          </label>
        </div>
        <button type="submit" disabled={saving} className="w-full py-2.5 rounded-lg bg-brand-strong hover:bg-brand-hover text-on-brand font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Publish Notice
        </button>
      </form>}

      {sorted.length === 0 ? (
        <EmptyState icon={FileText} title="No Notices Yet" description={viewOnly ? 'No notices have been published.' : 'Publish circulars or AGM announcements for members.'} />
      ) : (
        <div className="space-y-2">
          {sorted.map(n => (
            <div key={n.id} className={`p-4 rounded-xl bg-surface border space-y-1.5 ${n.is_pinned ? 'border-brand/40' : 'border-border'} ${isExpired(n) ? 'opacity-50' : ''}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
                    <span className="font-semibold text-brand">{CATEGORIES.find(c => c.value === n.category)?.label}</span>
                    <span>• {AUDIENCES.find(a => a.value === n.target_audience)?.label}</span>
                    <span>• {new Date(n.published_at).toLocaleDateString('en-IN')}</span>
                    {isExpired(n) && <span className="text-danger">• expired</span>}
                  </div>
                  <h4 className="font-semibold text-fg text-sm">{n.title}</h4>
                </div>
                {!viewOnly && <div className="flex items-center gap-2 shrink-0">
                  <button onClick={() => togglePin(n)} title={n.is_pinned ? 'Unpin' : 'Pin'} className="text-fg-muted hover:text-brand cursor-pointer">
                    {n.is_pinned ? <PinOff className="w-4 h-4" /> : <Pin className="w-4 h-4" />}
                  </button>
                  <button onClick={() => remove(n)} title="Delete" className="text-fg-subtle hover:text-danger cursor-pointer">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>}
              </div>
              <p className="text-fg whitespace-pre-line">{n.content}</p>
              <NoticeSeen noticeId={n.id} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

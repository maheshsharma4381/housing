// 051: plain words for the audit trail (audit_trail() rows).

export interface AuditEntry {
  id: string; at: string; actor: string; action: string; entity_type: string; entity_id: string;
  old_value: Record<string, unknown> | null; new_value: Record<string, unknown> | null; reason: string | null;
}

/** 'expense.payment_recorded' -> 'Expense payment recorded' */
export function auditActionLabel(action: string): string {
  const words = action.replace(/[._]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : action;
}

const show = (v: unknown): string => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

/** "field: old → new" for each field that changed, then the values only one side has; at most `max` parts. */
export function auditDetails(e: Pick<AuditEntry, 'old_value' | 'new_value'>, max = 6): string {
  const before = e.old_value ?? {};
  const after = e.new_value ?? {};
  const parts: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const label = key.replace(/_/g, ' ');
    const inBefore = key in before;
    const inAfter = key in after;
    if (inBefore && inAfter) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) parts.push(`${label}: ${show(before[key])} → ${show(after[key])}`);
    } else {
      parts.push(`${label}: ${show(inAfter ? after[key] : before[key])}`);
    }
  }
  return parts.length > max ? `${parts.slice(0, max).join(' · ')} · +${parts.length - max} more` : parts.join(' · ');
}

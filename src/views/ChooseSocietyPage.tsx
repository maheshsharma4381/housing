'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useRouter } from '../router/RouterContext';
import { Card } from '../components/ui/Card';
import { Logo } from '../components/ui/Logo';
import { cn } from '../components/ui/cn';
import { fieldClass } from '../components/ui/Field';
import { filterEntries, pickerEntries, type PickerEntry } from '../lib/society-picker';

/** After sign-in, for someone who works in several societies: just the names, A–Z, like Tally. */
export const ChooseSocietyPage: React.FC = () => {
  const { societyMemberships, professionalGrants, selectSociety, getRedirectPath } = useAuth();
  const { navigate } = useRouter();
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const entries = useMemo(() => pickerEntries(societyMemberships, professionalGrants), [societyMemberships, professionalGrants]);
  const shown = useMemo(() => filterEntries(entries, query), [entries, query]);
  const tooFew = entries.length < 2;

  useEffect(() => {
    if (tooFew) navigate(getRedirectPath(), { replace: true });
  }, [tooFew, navigate, getRedirectPath]);

  // autofocus the search on a desktop; on a phone it would only pop the keyboard
  useEffect(() => {
    if (window.matchMedia('(min-width: 768px)').matches) searchRef.current?.focus();
  }, []);

  const open = (entry: PickerEntry) => {
    selectSociety(entry.societyId);
    navigate(entry.portal);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (shown.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight(h => Math.min(h + 1, shown.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight(h => Math.max(h - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      open(shown[Math.min(highlight, shown.length - 1)]);
    }
  };

  if (tooFew) return null;

  return (
    <div className="min-h-screen bg-canvas text-fg flex md:items-center justify-center md:px-6 md:py-12">
      <Card className="w-full md:max-w-[440px] border-0 md:border rounded-none md:rounded-xl shadow-none md:shadow-card bg-canvas md:bg-surface px-4 py-6 md:p-6">
        <Logo className="hidden md:inline-flex mb-4" />
        <h1 className="text-lg md:text-xl font-semibold">Choose a society</h1>
        <p className="hidden md:block text-fg-muted mt-0.5 mb-3.5">{entries.length} societies</p>
        <div className="relative mt-3 md:mt-0">
          <Search className="w-4 h-4 text-fg-subtle absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search"
            placeholder="Search"
            value={query}
            onChange={e => { setQuery(e.target.value); setHighlight(0); }}
            onKeyDown={onKeyDown}
            className={cn(fieldClass, 'pl-9 h-11 md:h-9')}
          />
        </div>
        <ul className="mt-2.5 border border-border rounded-[10px] overflow-hidden bg-surface">
          {shown.map((entry, i) => (
            <li key={entry.societyId} className={i > 0 ? 'border-t border-border' : ''}>
              <button
                type="button"
                onClick={() => open(entry)}
                onMouseEnter={() => setHighlight(i)}
                className={cn(
                  'w-full min-h-[44px] flex items-center justify-between gap-3 px-3.5 py-3 text-left cursor-pointer',
                  i === highlight ? 'md:bg-brand-soft md:text-brand-ink md:font-semibold' : 'font-medium',
                  entry.ended && 'text-fg-muted',
                )}
              >
                <span className="truncate">{entry.name}</span>
                <span className={i === highlight ? 'text-fg-subtle md:text-brand-ink' : 'text-fg-subtle'} aria-hidden="true">›</span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-3.5 py-3 text-fg-muted">No society matches.</li>}
        </ul>
        <p className="hidden md:block text-xs text-fg-subtle mt-3">Type to search · ↑ ↓ and Enter work too</p>
      </Card>
    </div>
  );
};

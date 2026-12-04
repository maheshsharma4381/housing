import React from 'react';
import { cn } from './cn';

/* The artwork keeps its own orange (#EA580C), apart from the --brand tokens; scripts/build-icons.mjs draws the same mark. */

/** The Hisho mark: a lowercase h with a dot, on the logo orange. */
export const LogoMark: React.FC<{ size?: number; className?: string }> = ({ size = 28, className }) => (
  <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true" className={cn('shrink-0', className)}>
    <rect width="512" height="512" rx="112" fill="#EA580C" />
    <path d="M176 128v252M176 270c0-48 36-82 80-82s80 34 80 82v110" stroke="#FFFFFF" strokeWidth="46" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    <circle cx="256" cy="128" r="26" fill="#FED7AA" />
  </svg>
);

export const TAGLINE = 'your society’s secretary';

/** Mark + "hisho" wordmark, with the tagline under it where there is room (login, public header). */
export const Logo: React.FC<{ size?: number; className?: string; tagline?: boolean }> = ({ size = 28, className, tagline }) => (
  <span className={cn('inline-flex items-center gap-2.5', className)}>
    <LogoMark size={size} />
    <span className="flex flex-col items-start leading-none">
      <span className="text-[17px] font-extrabold tracking-[-0.03em] text-brand dark:text-white leading-none">hisho</span>
      {tagline && <span className="mt-1 text-[11px] font-medium text-fg-subtle leading-none">{TAGLINE}</span>}
    </span>
  </span>
);

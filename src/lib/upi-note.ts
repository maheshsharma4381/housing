const MAX_NOTE = 50;

/** The note a "Pay" button puts in the UPI app: "<pay code> Flat <no> <bill no>", cut to 50 characters. */
export function upiNote(o: { payCode?: string | null; flatNumber?: string | null; billNumber?: string | null }): string {
  const parts = [o.payCode, o.flatNumber ? `Flat ${o.flatNumber}` : '', o.billNumber].filter((p): p is string => Boolean(p));
  // the code comes first, so cutting from the end never touches it
  return parts.join(' ').slice(0, MAX_NOTE).trim();
}

// Vendor bills → Vendors: add or edit a vendor (no delete: bills, the TDS register and the vendor ledger point at it).
import { gstinCheckDigitOk } from './tds.ts';

export interface VendorForm {
  name: string; contactPerson: string; phone: string; email: string; gstin: string; pan: string;
  bankName: string; accountNumber: string; ifsc: string; tdsRate: string; tdsCertificateNo: string; tdsValidTill: string;
}

interface VendorNow {
  id: string; name: string; phone: string; contact_person?: string | null; email?: string | null; gstin?: string | null; pan?: string | null;
  bank_name?: string | null; account_number?: string | null; ifsc?: string | null;
  tds_override_rate?: number | string | null; tds_certificate_no?: string | null; tds_override_valid_till?: string | null;
}

export interface VendorPatch {
  name?: string; contact_person?: string | null; phone?: string; email?: string | null; gstin?: string | null; pan?: string | null;
  bank_name?: string | null; account_number?: string | null; ifsc?: string | null;
  tds_override_rate?: number | null; tds_certificate_no?: string | null; tds_override_valid_till?: string | null;
}

const s = (v: unknown) => (v == null ? '' : String(v));

/** The form filled from a vendor, or empty for a new one. */
export function vendorForm(v: VendorNow | null): VendorForm {
  return {
    name: s(v?.name), contactPerson: s(v?.contact_person), phone: s(v?.phone), email: s(v?.email), gstin: s(v?.gstin), pan: s(v?.pan),
    bankName: s(v?.bank_name), accountNumber: s(v?.account_number), ifsc: s(v?.ifsc),
    tdsRate: s(v?.tds_override_rate), tdsCertificateNo: s(v?.tds_certificate_no), tdsValidTill: s(v?.tds_override_valid_till),
  };
}

/** The columns to save (only what changed, or everything filled for a new vendor), or the message the form shows. */
export function vendorPatch(form: VendorForm, vendor: VendorNow | null, others: { id: string; name: string }[]):
  { patch: VendorPatch } | { error: string } {
  const name = form.name.trim();
  const phone = form.phone.trim();
  const email = form.email.trim();
  const gstin = form.gstin.trim().toUpperCase();
  const pan = form.pan.trim().toUpperCase();
  const ifsc = form.ifsc.trim().toUpperCase();
  const account = form.accountNumber.replace(/\s/g, '');
  const rate = form.tdsRate.trim();
  const certNo = form.tdsCertificateNo.trim();
  const validTill = form.tdsValidTill.trim();

  if (!name) return { error: 'Enter the vendor name.' };
  if (name.length > 191) return { error: 'The vendor name is too long.' };
  if (others.some(o => o.id !== vendor?.id && o.name.trim().toLowerCase() === name.toLowerCase())) return { error: `A vendor named ${name} is already there.` };
  if (phone.replace(/\D/g, '').length < 10 || phone.length > 32) return { error: 'Enter a 10-digit phone number.' };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'The email does not look right.' };
  if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) return { error: 'The PAN should look like ABCDE1234F.' };
  if (gstin && !gstinCheckDigitOk(gstin)) return { error: 'The GSTIN does not look right; check it on the invoice.' };
  if (pan && gstin && gstin.slice(2, 12) !== pan) return { error: 'The PAN does not match the GSTIN (its characters 3 to 12).' };
  if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { error: 'The IFSC should look like HDFC0001234.' };
  if (account && !/^[0-9]{6,18}$/.test(account)) return { error: 'The account number should be 6 to 18 digits.' };
  if (rate && !(Number(rate) >= 0 && Number(rate) <= 100)) return { error: 'The certificate TDS rate must be between 0 and 100.' };
  if (rate && (!certNo || !validTill)) return { error: 'For a lower-TDS certificate, enter its number and the date it is valid till.' };

  const next: Required<VendorPatch> = {
    name, phone, contact_person: form.contactPerson.trim() || null, email: email || null, gstin: gstin || null, pan: pan || null,
    bank_name: form.bankName.trim() || null, account_number: account || null, ifsc: ifsc || null,
    tds_override_rate: rate ? Number(rate) : null, tds_certificate_no: rate ? certNo : null, tds_override_valid_till: rate ? validTill : null,
  };
  const now = (vendor ?? {}) as Record<string, unknown>;
  const patch: VendorPatch = {};
  for (const [key, value] of Object.entries(next) as [keyof VendorPatch, VendorPatch[keyof VendorPatch]][]) {
    const before = now[key] ?? null;
    const same = key === 'tds_override_rate' ? (before == null ? value == null : Number(before) === value) : before === value;
    if (vendor ? !same : value != null) (patch as Record<string, unknown>)[key] = value;
  }
  return { patch };
}

/** True when a saved patch touches the bank details (the database then keeps the old ones until the committee approves). */
export function hasBankChange(patch: VendorPatch): boolean {
  return 'bank_name' in patch || 'account_number' in patch || 'ifsc' in patch;
}

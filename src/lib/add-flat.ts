// Adding one flat (Flats → Add flat, and "Create flat and approve" on a join request): a single bulk_upsert_units row.

export interface FlatForm { number: string; wing?: string; type?: string; area?: string }
export interface FlatRow { unit_number: string; wing?: string; unit_type?: string; carpet_area_sqft?: string }

/** The bulk_upsert_units row for one flat, or the message the form shows. `existing` are the society's flats. */
export function flatRow(form: FlatForm, existing: { unit_number: string; wing_name?: string | null }[]): { row: FlatRow } | { error: string } {
  const number = form.number.trim();
  const wing = (form.wing ?? '').trim();
  const area = (form.area ?? '').trim();
  if (!number) return { error: 'Enter the flat number.' };
  if (number.length > 32 || wing.length > 32) return { error: 'The flat number or wing is too long.' };
  if (area && !(Number(area) >= 0 && Number(area) <= 999999)) return { error: 'Carpet area must be a number of sq ft.' };
  const same = existing.find(u => u.unit_number.trim().toLowerCase() === number.toLowerCase()
    && (!wing || (u.wing_name ?? '').trim().toLowerCase() === wing.toLowerCase()));
  if (same) return { error: `Flat ${number} is already there.` };
  const row: FlatRow = { unit_number: number };
  if (wing) row.wing = wing;
  if (form.type?.trim()) row.unit_type = form.type.trim();
  if (area) row.carpet_area_sqft = area;
  return { row };
}

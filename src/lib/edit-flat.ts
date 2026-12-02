// Flats → Edit / Delete on a flat card.

export const OCCUPANCY = [
  { value: 'owner_occupied', label: 'Owner lives here' },
  { value: 'tenant_occupied', label: 'Tenant lives here' },
  { value: 'vacant', label: 'Vacant' },
  { value: 'under_renovation', label: 'Under renovation' },
] as const;

export interface EditForm { number: string; type: string; area: string; occupancy: string }
interface FlatNow { id: string; wing_id: string; unit_number: string; unit_type?: string; carpet_area_sqft?: number | string; occupancy_status?: string }
export interface FlatPatch { unit_number?: string; unit_type?: string; carpet_area_sqft?: number; occupancy_status?: string }

/** The columns that changed, or the message the form shows. `existing` are the society's flats (same wing = taken). */
export function flatPatch(form: EditForm, flat: FlatNow, existing: { id: string; wing_id: string; unit_number: string }[]):
  { patch: FlatPatch } | { error: string } {
  const number = form.number.trim();
  const type = form.type.trim();
  const area = form.area.trim();
  if (!number) return { error: 'Enter the flat number.' };
  if (number.length > 32 || type.length > 32) return { error: 'The flat number or type is too long.' };
  if (area && !(Number(area) >= 0 && Number(area) <= 999999)) return { error: 'Carpet area must be a number of sq ft.' };
  if (!OCCUPANCY.some(o => o.value === form.occupancy)) return { error: 'Pick who lives in the flat.' };
  const taken = existing.find(u => u.id !== flat.id && u.wing_id === flat.wing_id
    && u.unit_number.trim().toLowerCase() === number.toLowerCase());
  if (taken) return { error: `Flat ${number} is already there.` };

  const patch: FlatPatch = {};
  if (number !== flat.unit_number) patch.unit_number = number;
  if (type && type !== flat.unit_type) patch.unit_type = type;
  if (area && Number(area) !== Number(flat.carpet_area_sqft ?? 0)) patch.carpet_area_sqft = Number(area);
  if (form.occupancy !== flat.occupancy_status) patch.occupancy_status = form.occupancy;
  return { patch };
}

export interface FlatUse { bills: number; payments: number; advances: number; members: number; owners: number }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why the flat cannot be deleted, or null when nothing hangs on it. */
export function deleteBlocker(flat: string, use: FlatUse): string | null {
  const parts = [
    use.bills && plural(use.bills, 'bill'),
    use.payments && plural(use.payments, 'payment'),
    use.advances && plural(use.advances, 'opening advance'),
    use.members && plural(use.members, 'member'),
    use.owners && plural(use.owners, 'owner record'),
  ].filter(Boolean) as string[];
  if (!parts.length) return null;
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `Flat ${flat} cannot be deleted: it has ${list}. Flats with bills, payments or people stay in the books.`;
}

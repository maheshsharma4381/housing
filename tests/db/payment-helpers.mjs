// 047: members record a payment only through submit_payment (the direct insert policy is gone).
import { asUser } from './harness.mjs';

/**
 * Record a pending payment as `userId` through submit_payment and return its id.
 * `date` defaults to current_date (the day paid); without `details` a UPI payment gets a random 12-digit UTR.
 */
export async function submitPayment(db, userId, { unitId, method = 'upi', amount, date = null, details, billId = null }) {
  const d = details ?? { reference: utr12(Math.floor(Math.random() * 1e11)) };
  return asUser(db, userId, async (tx) =>
    (await tx.query(
      `SELECT (public.submit_payment($1, $2, $3, coalesce($4::date, current_date), $5::jsonb, $6) ->> 'payment_id')::uuid AS id`,
      [unitId, method, amount, date, JSON.stringify(d), billId]
    )).rows[0].id
  );
}

/** A 12-digit UTR: the same for the same `n`, different for different `n` (0 <= n < 10^11). */
export const utr12 = (n) => String(900000000000 + (Number(n) % 100000000000));

// Delivery-time lookup for computing an order's estimated delivery window.
//
// Previously this held hardcoded Direct / Via / By Sea tables mirroring the
// admin frontend's OrderForm.tsx. As of migration 0042_couriers, the
// courier catalog (category, name, min/max days) is dynamic and editable via
// Settings → Couriers. Migration 0050 adds shipment_type so domestic and
// international catalogs can share Direct/Via without colliding.
//
// `orders.service_type` is stored as "<Category> — <Option>" (see
// encodeServiceType() in OrderForm.tsx), e.g. "Direct — Skynet".

import type { Sql } from "../../db/pool.js";

export interface DeliveryRange {
  minDays: number;
  maxDays: number;
}

/**
 * Decode a stored `service_type` string ("Direct — Skynet") and look up its
 * delivery range from the couriers catalog. Returns null if the string
 * doesn't match a known category/option (e.g. legacy free-text values,
 * unset, or a courier that's since been deleted).
 *
 * When `shipmentType` is provided, prefer a row of that type; otherwise any
 * matching category/name (names are unique per type after 0050).
 */
export async function lookupDeliveryRange(
  sql: Sql,
  serviceType: string | null | undefined,
  shipmentType?: string | null,
): Promise<DeliveryRange | null> {
  if (!serviceType) return null;
  const [category, name] = serviceType.split(" — ");
  if (!category || !name) return null;

  const typed = shipmentType === "domestic" || shipmentType === "international";
  const { rows } = typed
    ? await sql.query<{ min_days: number; max_days: number }>(
        `SELECT min_days, max_days FROM couriers
          WHERE category = $1 AND name = $2 AND shipment_type = $3
          LIMIT 1`,
        [category, name, shipmentType],
      )
    : await sql.query<{ min_days: number; max_days: number }>(
        `SELECT min_days, max_days FROM couriers
          WHERE category = $1 AND name = $2
          ORDER BY CASE shipment_type WHEN 'international' THEN 0 ELSE 1 END
          LIMIT 1`,
        [category, name],
      );

  if (!rows[0]) {
    // Legacy domestic options that predate the catalog seed: "<Carrier> Express"
    // is 2 days, "<Carrier> Standard" is 4-5 days.
    if (/ Express$/.test(name)) return { minDays: 2, maxDays: 2 };
    if (/ Standard$/.test(name)) return { minDays: 4, maxDays: 5 };
    return null;
  }
  return { minDays: rows[0].min_days, maxDays: rows[0].max_days };
}

// Carrier -> shipment type. Mirrors the frontend list (lib/constants/carriers.ts).
// A carrier not listed here has an unknown type and is never rejected.
import type { Sql } from "../../db/pool.js";
import { OrderError } from "./service.js";

export type ShipmentType = "domestic" | "international";

const DOMESTIC = new Set(["mnp", "tcs", "sonic", "leopards", "fmx", "pakpost"]);
const INTERNATIONAL = new Set(["dpd", "smartcargo-apx", "snwwe", "dhl", "ups", "fedex", "pakpost", "emx"]);

/** Primary type for display. Carriers in both sets (e.g. pakpost) return "both". */
export function carrierShipmentType(carrier: string): ShipmentType | "both" | undefined {
  const d = DOMESTIC.has(carrier);
  const i = INTERNATIONAL.has(carrier);
  if (d && i) return "both";
  if (d) return "domestic";
  if (i) return "international";
  return undefined;
}

/** Whether this carrier may be attached to an order of the given shipment type. */
export function carrierAllowedForOrderType(orderType: string | null | undefined, carrier: string): boolean {
  if (orderType !== "domestic" && orderType !== "international") return true;
  const d = DOMESTIC.has(carrier);
  const i = INTERNATIONAL.has(carrier);
  if (!d && !i) return true; // unknown carrier — don't block
  return orderType === "domestic" ? d : i;
}

/** Throw 400 if a carrier's type conflicts with the order's shipment type. Orders with no type accept any carrier. */
export function assertCarrierMatchesType(orderType: string | null | undefined, carrier: string): void {
  if (orderType !== "domestic" && orderType !== "international") return;
  if (!carrierAllowedForOrderType(orderType, carrier)) {
    const t = carrierShipmentType(carrier);
    throw new OrderError(400, `Carrier "${carrier}" is ${t}, but this order is ${orderType}. Use a ${orderType} carrier.`);
  }
}

export async function getOrderShipmentType(sql: Sql, orderId: string): Promise<string | null> {
  const { rows } = await sql.query<{ shipment_type: string | null }>(
    "SELECT shipment_type FROM orders WHERE id = $1",
    [orderId],
  );
  return rows[0]?.shipment_type ?? null;
}

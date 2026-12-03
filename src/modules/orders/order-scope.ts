// Staff order-scope helpers: domestic | international | both.
// Super-admin always has full access. Null shipment_type (legacy) is visible to everyone.

import type { StaffPrincipal } from "../auth/types.js";

export type OrderScope = "domestic" | "international" | "both";
export type ShipmentType = "domestic" | "international";

export function parseOrderScope(raw: unknown): OrderScope {
  if (raw === "domestic" || raw === "international" || raw === "both") return raw;
  return "both";
}

/** Effective scope for authorization — SA is always both. */
export function effectiveOrderScope(staff: StaffPrincipal): OrderScope {
  if (staff.role === "super_admin") return "both";
  return staff.orderScope ?? "both";
}

/** Whether this staff may access an order with the given shipment_type (null = legacy, always ok). */
export function canAccessShipmentType(
  staff: StaffPrincipal,
  shipmentType: string | null | undefined,
): boolean {
  const scope = effectiveOrderScope(staff);
  if (scope === "both") return true;
  if (shipmentType == null || shipmentType === "") return true; // unscoped legacy
  return shipmentType === scope;
}

/**
 * SQL predicate fragment (no leading AND) restricting orders by staff scope.
 * `alias` is the orders table alias/name (e.g. "orders" or "o").
 * Returns null when no restriction (both / SA).
 */
export function orderScopeSqlPredicate(
  staff: StaffPrincipal,
  alias: string,
): string | null {
  const scope = effectiveOrderScope(staff);
  if (scope === "both") return null;
  // Allow NULL (legacy) OR matching type.
  return `(${alias}.shipment_type IS NULL OR ${alias}.shipment_type = '${scope}')`;
}

export function assertCanAccessShipmentType(
  staff: StaffPrincipal,
  shipmentType: string | null | undefined,
): void {
  if (!canAccessShipmentType(staff, shipmentType)) {
    const scope = effectiveOrderScope(staff);
    const err = new Error(
      `Your account is limited to ${scope} orders`,
    ) as Error & { status: number };
    err.status = 403;
    throw err;
  }
}

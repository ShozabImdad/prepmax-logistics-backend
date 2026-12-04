// Staff order-scope helpers: domestic | international | both.
// Super-admin always has full access. Every order has a shipment_type (NOT NULL).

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

/** Whether this staff may access an order with the given shipment_type. */
export function canAccessShipmentType(
  staff: StaffPrincipal,
  shipmentType: string | null | undefined,
): boolean {
  const scope = effectiveOrderScope(staff);
  if (scope === "both") return true;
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
  return `${alias}.shipment_type = '${scope}'`;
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

/** Manifests / de-manifests are international-only: staff scope must be international or both. */
export function canUseManifests(staff: StaffPrincipal): boolean {
  const scope = effectiveOrderScope(staff);
  return scope === "international" || scope === "both";
}

// The authenticated principal attached to each request (req.auth).
// Either a staff user (super_admin | branch_manager) or a customer.

export type StaffRole = "super_admin" | "branch_manager";

/** Which shipment types this staff may work with. SA ignores at runtime (always both). */
export type OrderScope = "domestic" | "international" | "both";

export interface StaffPrincipal {
  kind: "user";
  userId: string;
  publicId: string;
  role: StaffRole;
  branchId: string | null;    // null for super_admin
  email: string;
  fullName: string;
  permissions: Set<string>;   // effective permission keys (super_admin = all)
  roleNames: string[];        // names of RBAC roles assigned via user_roles (e.g. ["Dispatcher"])
  /** domestic | international | both — order shipment-type access. */
  orderScope: OrderScope;
}

export interface CustomerPrincipal {
  kind: "customer";
  customerId: string;
  publicId: string;
  branchId: string;
  email: string;
  fullName: string;
}

export type Principal = StaffPrincipal | CustomerPrincipal;

export function isStaff(p: Principal | undefined): p is StaffPrincipal {
  return p?.kind === "user";
}
export function isCustomer(p: Principal | undefined): p is CustomerPrincipal {
  return p?.kind === "customer";
}

// Order routes.
//
// Staff routes (/api/orders/*) are permission-gated (orders.create, .approve,
// tracking.manage, orders.view). Customer routes (/api/portal/orders/*) are
// gated by requireCustomer and always scoped to the logged-in customer's own
// orders. Branch isolation is enforced beneath all of this by RLS via req.db.

import { Router, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/http.js";
import {
  requireStaff,
  requireCustomer,
  requirePermission,
  requireSuperAdmin,
} from "../../middleware/auth.js";
import { isStaff, isCustomer } from "../auth/types.js";
import { createOrderSchema, editOrderSchema, legSchema } from "./schema.js";
import { createOrder, OrderError, type Creator } from "./service.js";
import {
  approveOrder,
  cancelOrder,
  deleteOrder,
  attachLegs,
  editLeg,
  deleteLeg,
  listOrders,
  listCarriers,
  listSyncableOrders,
  getOrderStats,
  getOrderDetail,
  resolveOrderId,
  editOrder,
} from "./queries.js";
import { syncOrder } from "../../tracking/sync.js";
import { emitEvent } from "../notifications/events.js";
import {
  findActiveSyncAllJobForUser,
  getSyncAllJob,
  startSyncAllJob,
} from "./sync-all-jobs.js";
import {
  assertCanAccessShipmentType,
  canAccessShipmentType,
  effectiveOrderScope,
} from "./order-scope.js";
import type { StaffPrincipal } from "../auth/types.js";
import type { Request } from "express";

function handleOrderError(err: unknown, res: Response): void {
  if (err instanceof OrderError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  throw err;
}

/** 404 if missing; 403 if staff order_scope blocks this shipment type. */
async function loadStaffOrderOrDeny(req: Request, res: Response, publicId: string) {
  const staff = req.auth!;
  if (!isStaff(staff)) {
    res.status(403).json({ error: "Staff only" });
    return null;
  }
  const order = await getOrderDetail(req.db!, publicId, { forCustomer: false });
  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return null;
  }
  if (!canAccessShipmentType(staff, order.shipmentType as string | null)) {
    res.status(403).json({
      error: `Your account is limited to ${effectiveOrderScope(staff)} orders`,
    });
    return null;
  }
  return { staff, order };
}

function denyCreateOutsideScope(
  staff: StaffPrincipal,
  shipmentType: string | null | undefined,
  res: Response,
): boolean {
  try {
    assertCanAccessShipmentType(staff, shipmentType);
    return false;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Forbidden";
    res.status(403).json({ error: msg });
    return true;
  }
}

// req.params values are typed as possibly-undefined under noUncheckedIndexedAccess.
// Routes below always have a single :publicId in the path, so this is safe.
function param(v: string | string[] | undefined): string {
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

export const orderRouter: Router = Router();       // staff: /api/orders
export const portalOrderRouter: Router = Router(); // customer: /api/portal/orders

// ── STAFF: create order ─────────────────────────────────────────────────────
orderRouter.post(
  "/",
  requireStaff,
  requirePermission("orders.create"),
  asyncHandler(async (req, res) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid order", details: parsed.error.flatten() });
    }
    const staff = req.auth!;
    if (!isStaff(staff)) return res.status(403).json({ error: "Staff only" });
    if (denyCreateOutsideScope(staff, parsed.data.shipmentType ?? null, res)) return;
    const creator: Creator = {
      kind: "staff", role: staff.role, userId: staff.userId, branchId: staff.branchId,
    };
    try {
      const result = await createOrder(req.db!, creator, parsed.data);
      // Emit AFTER the create transaction has committed (non-blocking).
      emitEvent({ kind: "order_created", orderId: result.orderId, branchId: result.branchId, createdVia: result.createdVia });
      return res.status(201).json({ order: { publicId: result.publicId, trackingCode: result.trackingCode, orderStatus: result.orderStatus } });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: list orders ──────────────────────────────────────────────────────
orderRouter.get(
  "/",
  requireStaff,
  requirePermission("orders.view"),
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const search = typeof req.query.q === "string" ? req.query.q : undefined;
    const createdVia = typeof req.query.createdVia === "string" ? req.query.createdVia : undefined;
    const customerPublicId = typeof req.query.customerPublicId === "string" ? req.query.customerPublicId : undefined;
    const carrier = typeof req.query.carrier === "string" ? req.query.carrier : undefined;
    const shipmentType = typeof req.query.shipmentType === "string" ? req.query.shipmentType : undefined;
    const fromDate = typeof req.query.fromDate === "string" ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === "string" ? req.query.toDate : undefined;
    const excludeCancelled = req.query.excludeCancelled === "1" || req.query.excludeCancelled === "true";
    const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
    const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
    const staff = req.auth!;
    if (!isStaff(staff)) return res.status(403).json({ error: "Staff only" });
    const orders = await listOrders(req.db!, {
      status, createdVia, search, customerPublicId, carrier, shipmentType, fromDate, toDate, excludeCancelled, limit,
      scopeStaff: staff,
    });
    return res.json({ orders });
  }),
);

// ── STAFF: order list KPIs (counts by type + status) ─────────────────────────
orderRouter.get(
  "/stats",
  requireStaff,
  requirePermission("orders.view"),
  asyncHandler(async (req, res) => {
    const staff = req.auth!;
    if (!isStaff(staff)) return res.status(403).json({ error: "Staff only" });
    const stats = await getOrderStats(req.db!, staff);
    return res.json({ stats });
  }),
);

// ── STAFF: order detail ─────────────────────────────────────────────────────
orderRouter.get(
  "/carriers",
  requireStaff,
  requirePermission("orders.view"),
  asyncHandler(async (req, res) => {
    const carriers = await listCarriers(req.db!);
    return res.json({ carriers });
  }),
);

orderRouter.get(
  "/:publicId",
  requireStaff,
  requirePermission("orders.view"),
  asyncHandler(async (req, res) => {
    const loaded = await loadStaffOrderOrDeny(req, res, param(req.params.publicId));
    if (!loaded) return;
    return res.json({ order: loaded.order });
  }),
);

// ── STAFF: approve a customer booking request ───────────────────────────────
orderRouter.post(
  "/:publicId/approve",
  requireStaff,
  requirePermission("orders.approve"),
  asyncHandler(async (req, res) => {
    const publicId = param(req.params.publicId);
    const loaded = await loadStaffOrderOrDeny(req, res, publicId);
    if (!loaded) return;
    try {
      const { orderId, branchId } = await approveOrder(req.db!, publicId, loaded.staff.userId);
      emitEvent({ kind: "order_approved", orderId, branchId });
      return res.json({ ok: true, orderStatus: "awaiting_carrier" });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: cancel ───────────────────────────────────────────────────────────
orderRouter.post(
  "/:publicId/cancel",
  requireStaff,
  requirePermission("orders.cancel"),
  asyncHandler(async (req, res) => {
    const publicId = param(req.params.publicId);
    if (!(await loadStaffOrderOrDeny(req, res, publicId))) return;
    try {
      const { orderId, branchId } = await cancelOrder(req.db!, publicId);
      emitEvent({ kind: "order_cancelled", orderId, branchId });
      return res.json({ ok: true, orderStatus: "cancelled" });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: delete an order permanently (cascade) ────────────────────────────
orderRouter.delete(
  "/:publicId",
  requireStaff,
  requirePermission("orders.delete"),
  asyncHandler(async (req, res) => {
    const publicId = param(req.params.publicId);
    if (!(await loadStaffOrderOrDeny(req, res, publicId))) return;
    try {
      await deleteOrder(req.db!, publicId);
      return res.json({ ok: true });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: attach carrier leg(s) ────────────────────────────────────────────
const attachLegsBody = z.object({ legs: z.array(legSchema).min(1).max(2) });
orderRouter.post(
  "/:publicId/legs",
  requireStaff,
  requirePermission("tracking.manage"),
  asyncHandler(async (req, res) => {
    const parsed = attachLegsBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "legs[] (1-2) required" });
    const publicId = param(req.params.publicId);
    if (!(await loadStaffOrderOrDeny(req, res, publicId))) return;
    try {
      const result = await attachLegs(req.db!, publicId, parsed.data.legs);
      // When the first leg activates the order, notify the customer it's now trackable.
      if (result.justActivated) {
        emitEvent({ kind: "order_activated", orderId: result.orderId, branchId: result.branchId });
      }
      return res.json({ ok: true, orderStatus: result.orderStatus, legCount: result.legCount });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: edit an existing carrier leg (correct carrier / tracking number) ──
const editLegBody = z.object({
  carrier: z.string().min(1).optional(),
  trackingNumber: z.string().min(1).optional(),
});
orderRouter.patch(
  "/:publicId/legs/:sequence",
  requireStaff,
  requirePermission("tracking.manage"),
  asyncHandler(async (req, res) => {
    const parsed = editLegBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "carrier and/or trackingNumber required" });
    const seq = Number(param(req.params.sequence));
    if (!Number.isInteger(seq) || seq < 1) return res.status(400).json({ error: "Invalid leg sequence" });
    const publicId = param(req.params.publicId);
    if (!(await loadStaffOrderOrDeny(req, res, publicId))) return;
    try {
      const result = await editLeg(req.db!, publicId, seq, parsed.data);
      return res.json({ ok: true, eventsCleared: result.cleared });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── SUPER-ADMIN: permanently delete a carrier leg from an order ─────────────
// Corrective/cleanup action only — undoes tracking activation if it was the
// last leg — so this is restricted to super_admin, not the general
// tracking.manage permission that attach/edit use.
orderRouter.delete(
  "/:publicId/legs/:sequence",
  requireStaff,
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const seq = Number(param(req.params.sequence));
    if (!Number.isInteger(seq) || seq < 1) return res.status(400).json({ error: "Invalid leg sequence" });
    // SA bypasses order_scope; still fine to call through.
    try {
      const result = await deleteLeg(req.db!, param(req.params.publicId), seq);
      return res.json({
        ok: true,
        remainingLegs: result.remainingLegs,
        revertedToAwaitingCarrier: result.revertedToAwaitingCarrier,
      });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: edit an order ────────────────────────────────────────────────────
orderRouter.patch(
  "/:publicId",
  requireStaff,
  requirePermission("orders.edit"),
  asyncHandler(async (req, res) => {
    const parsed = editOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid edit", details: parsed.error.flatten() });
    }
    const publicId = param(req.params.publicId);
    const loaded = await loadStaffOrderOrDeny(req, res, publicId);
    if (!loaded) return;
    // Changing shipment type must stay within this staff member's scope.
    if (
      parsed.data.shipmentType !== undefined &&
      denyCreateOutsideScope(loaded.staff, parsed.data.shipmentType || null, res)
    ) {
      return;
    }
    try {
      await editOrder(req.db!, publicId, parsed.data);
      return res.json({ ok: true });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── STAFF: refresh tracking for all active (trackable) orders ───────────────
// Async job: POST returns 202 + jobId immediately; poll GET /sync-all/:jobId.
// Reuses syncOrder without changing src/tracking.
orderRouter.post(
  "/sync-all",
  requireStaff,
  requirePermission("tracking.view"),
  asyncHandler(async (req, res) => {
    const staff = req.auth!;
    if (!isStaff(staff)) return res.status(403).json({ error: "Staff only" });

    const existing = findActiveSyncAllJobForUser(staff.userId);
    if (existing) {
      return res.status(409).json({
        error: "A sync-all job is already running",
        details: { jobId: existing.id, job: existing },
      });
    }

    // Snapshot under this staff member's RLS + order_scope — worker uses syncOrder's own DB txs.
    const orders = await listSyncableOrders(req.db!, staff);
    const job = startSyncAllJob(staff.userId, orders);
    return res.status(202).json({
      jobId: job.id,
      total: job.total,
      status: job.status,
      job,
    });
  }),
);

orderRouter.get(
  "/sync-all/:jobId",
  requireStaff,
  requirePermission("tracking.view"),
  asyncHandler(async (req, res) => {
    const staff = req.auth!;
    if (!isStaff(staff)) return res.status(403).json({ error: "Staff only" });
    const job = getSyncAllJob(
      param(req.params.jobId),
      staff.userId,
      staff.role === "super_admin",
    );
    if (!job) return res.status(404).json({ error: "Sync job not found" });
    return res.json({ job });
  }),
);

// ── STAFF: manually refresh tracking for one order (on-demand nudge) ────────
orderRouter.post(
  "/:publicId/sync",
  requireStaff,
  requirePermission("tracking.view"),
  asyncHandler(async (req, res) => {
    // Verify the order is visible to this staff (branch RLS + order_scope) before syncing.
    const publicId = param(req.params.publicId);
    if (!(await loadStaffOrderOrDeny(req, res, publicId))) return;
    const id = await resolveOrderId(req.db!, publicId);
    if (!id) return res.status(404).json({ error: "Order not found" });
    const result = await syncOrder(id);
    return res.json({ result });
  }),
);

// ── CUSTOMER: create a booking request ──────────────────────────────────────
portalOrderRouter.post(
  "/",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid order", details: parsed.error.flatten() });
    }
    const cust = req.auth!;
    if (!isCustomer(cust)) return res.status(403).json({ error: "Customer only" });
    const creator: Creator = { kind: "customer", customerId: cust.customerId, branchId: cust.branchId };
    // Customers submit a booking REQUEST — they don't set what the vendor
    // charges. Strip pricing/payment so only staff can price an order.
    const bookingInput = {
      ...parsed.data,
      price: undefined,
      isInsured: undefined,
      basePrice: undefined,
      packingCharges: undefined,
      insuranceAmount: undefined,
      discountPercent: undefined,
      paymentStatus: undefined,
      amountPaid: undefined,
    };
    try {
      const result = await createOrder(req.db!, creator, bookingInput);
      emitEvent({ kind: "order_created", orderId: result.orderId, branchId: result.branchId, createdVia: result.createdVia });
      return res.status(201).json({
        order: { publicId: result.publicId, trackingCode: result.trackingCode, orderStatus: result.orderStatus },
        message: "Booking request submitted for branch approval",
      });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── CUSTOMER: list own orders ───────────────────────────────────────────────
portalOrderRouter.get(
  "/",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const cust = req.auth!;
    if (!isCustomer(cust)) return res.status(403).json({ error: "Customer only" });
    const orders = await listOrders(req.db!, { customerId: cust.customerId });
    return res.json({ orders });
  }),
);

// ── CUSTOMER: edit own booking request (only while pending_approval) ───────
portalOrderRouter.patch(
  "/:publicId",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const cust = req.auth!;
    if (!isCustomer(cust)) return res.status(403).json({ error: "Customer only" });
    const parsed = editOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid edit", details: parsed.error.flatten() });
    }
    // Same rule as booking creation: customers don't set what the vendor
    // charges, so pricing/payment fields are stripped even if sent.
    const editInput = {
      ...parsed.data,
      price: undefined,
      isInsured: undefined,
      basePrice: undefined,
      packingCharges: undefined,
      insuranceAmount: undefined,
      discountPercent: undefined,
      priceCurrency: undefined,
      paymentStatus: undefined,
      amountPaid: undefined,
    };
    try {
      await editOrder(req.db!, param(req.params.publicId), editInput, undefined, { customerId: cust.customerId });
      return res.json({ ok: true });
    } catch (err) {
      return handleOrderError(err, res);
    }
  }),
);

// ── CUSTOMER: own order detail (internal fields stripped) ───────────────────
portalOrderRouter.get(
  "/:publicId",
  requireCustomer,
  asyncHandler(async (req, res) => {
    const cust = req.auth!;
    if (!isCustomer(cust)) return res.status(403).json({ error: "Customer only" });
    const order = await getOrderDetail(req.db!, param(req.params.publicId), {
      customerId: cust.customerId,
      forCustomer: true,
    });
    if (!order) return res.status(404).json({ error: "Order not found" });
    return res.json({ order });
  }),
);

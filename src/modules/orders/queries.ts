// Order read/mutation operations beyond creation: approve, attach legs, list,
// detail. All run through the request's branch-context runner (RLS applied).

import { PAKISTAN, computeDomesticTotal, domesticContact } from "./domestic.js";
import type { Sql } from "../../db/pool.js";
import type { StaffPrincipal } from "../auth/types.js";
import { assertCarrierMatchesType, carrierAllowedForOrderType, getOrderShipmentType } from "./carrier-types.js";
import { OrderError, attachLegsInTx, insertBoxesAndItems } from "./service.js";
import type { LegInput, EditOrderInput } from "./schema.js";
import { redactCarrier, cleanEventText, cleanEventLocation, normalizeStatusText } from "../tracking/sanitize.js";
import { lookupDeliveryRange } from "./delivery-times.js";
import { addWorkingDays, toDateOnly } from "../../lib/working-days.js";
import { recomputeTotals } from "../manifest/queries.js";
import { orderScopeSqlPredicate } from "./order-scope.js";

type Run = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;

/** Resolve an order's internal id from its public id, respecting RLS/context. */
export async function resolveOrderId(run: Run, orderPublicId: string): Promise<string | null> {
  return run(async (sql) => {
    const { rows } = await sql.query<{ id: string }>(
      "SELECT id FROM orders WHERE public_id = $1",
      [orderPublicId],
    );
    return rows[0]?.id ?? null;
  });
}

async function findOrderIdByPublicId(sql: Sql, orderPublicId: string): Promise<{ id: string; branch_id: string; order_status: string; customer_id: string | null; service_type: string | null; shipment_type: string | null } | null> {
  const { rows } = await sql.query<{ id: string; branch_id: string; order_status: string; customer_id: string | null; service_type: string | null; shipment_type: string | null }>(
    "SELECT id, branch_id, order_status, customer_id, service_type, shipment_type FROM orders WHERE public_id = $1",
    [orderPublicId],
  );
  return rows[0] ?? null;
}

/**
 * Approve a customer booking request: pending_approval -> awaiting_carrier.
 * Only meaningful for customer-created orders awaiting review.
 */
export async function approveOrder(run: Run, orderPublicId: string, approverUserId: string): Promise<{ orderId: string; branchId: string }> {
  return run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");
    if (order.order_status !== "pending_approval") {
      throw new OrderError(409, `Order is not pending approval (status: ${order.order_status})`);
    }
    await sql.query(
      "UPDATE orders SET order_status = 'awaiting_carrier', approved_by = $2 WHERE id = $1",
      [order.id, approverUserId],
    );
    return { orderId: order.id, branchId: order.branch_id };
  });
}

/** Cancel an order. */
export async function cancelOrder(run: Run, orderPublicId: string): Promise<{ orderId: string; branchId: string }> {
  return run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");
    if (order.order_status === "delivered") throw new OrderError(409, "Delivered orders cannot be cancelled");
    await sql.query("UPDATE orders SET order_status = 'cancelled' WHERE id = $1", [order.id]);
    return { orderId: order.id, branchId: order.branch_id };
  });
}

/**
 * Permanently delete an order. Boxes, box_items, shipment_legs, and
 * tracking_events all ON DELETE CASCADE from orders, so this one statement
 * removes the whole order graph. Runs in the branch context (RLS applies).
 *
 * manifest_shipments.order_id is ON DELETE RESTRICT — an order sitting on a
 * manifest (open, closed, or dispatched) can't be deleted while that link
 * exists. Rather than blocking the whole delete, we unlink the order from
 * every manifest it's on first (and recompute each affected manifest's
 * cached totals), then delete the order itself. This preserves the
 * manifest header/history (manifest_no, status, dates, etc.) — only the
 * row connecting it to this specific order is removed.
 */
export async function deleteOrder(run: Run, orderPublicId: string): Promise<void> {
  await run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");

    const { rows: onManifests } = await sql.query<{ manifest_id: string }>(
      `SELECT DISTINCT manifest_id FROM manifest_shipments WHERE order_id = $1`,
      [order.id],
    );

    if (onManifests.length > 0) {
      await sql.query("DELETE FROM manifest_shipments WHERE order_id = $1", [order.id]);
      for (const { manifest_id } of onManifests) {
        await recomputeTotals(sql, manifest_id);
      }
    }

    await sql.query("DELETE FROM orders WHERE id = $1", [order.id]);
  });
}

/**
 * Edit an order. Updates only the fields provided; when `boxes` is provided it
 * replaces ALL boxes + items (recomputing volumetric/chargeable weight and the
 * declared total). Runs in the branch context (RLS applies).
 */
export async function editOrder(
  run: Run,
  orderPublicId: string,
  input: EditOrderInput,
  divisorFallback = 5000,
  opts: { customerId?: string } = {},
): Promise<void> {
  await run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");

    // Customer self-edit: scope to their own order, and only while it's
    // still a pending booking request. Once staff have approved it (or it's
    // been cancelled/otherwise moved on), the customer can no longer change it.
    if (opts.customerId) {
      if (order.customer_id !== opts.customerId) throw new OrderError(404, "Order not found");
      if (order.order_status !== "pending_approval") {
        throw new OrderError(409, `Order can no longer be edited (status: ${order.order_status})`);
      }
    }

    // Changing the shipment type must not leave legs of the other type behind.
    if (input.shipmentType) {
      const { rows: legRows } = await sql.query<{ sequence: number; carrier: string }>(
        "SELECT sequence, carrier FROM shipment_legs WHERE order_id = $1 ORDER BY sequence",
        [order.id],
      );
      const bad = legRows.filter((l) => !carrierAllowedForOrderType(input.shipmentType, l.carrier));
      if (bad.length > 0) {
        throw new OrderError(
          409,
          `Cannot set this order to ${input.shipmentType}: ${bad.map((l) => `Leg ${l.sequence} (${l.carrier})`).join(", ")} use a different carrier type. Change those carriers first.`,
        );
      }
    }

    // Manifests are international-only: an order sitting on a live manifest
    // (or any manifest) can't be switched to domestic.
    if (input.shipmentType === "domestic") {
      const { rows: onManifest } = await sql.query(
        "SELECT 1 FROM manifest_shipments WHERE order_id = $1 LIMIT 1",
        [order.id],
      );
      if (onManifest.length > 0) {
        throw new OrderError(409, "This order is on a manifest, and manifests are international-only. Remove it from the manifest before making it domestic.");
      }
    }

    // Insurance is domestic-only. Work out the type the order will have after
    // this edit, reject "insured" on anything else, and clear the flag when the
    // order is being moved away from domestic.
    const { rows: curType } = await sql.query<{ shipment_type: string | null }>(
      "SELECT shipment_type FROM orders WHERE id = $1",
      [order.id],
    );
    const effectiveType = input.shipmentType ?? curType[0]?.shipment_type ?? null;
    if (input.isInsured === true && effectiveType !== "domestic") {
      throw new OrderError(400, "Insurance can only be set on a domestic order.");
    }

    // Build a dynamic SET clause from provided fields. Map camelCase → column.
    const set: string[] = [];
    const vals: unknown[] = [];
    const push = (col: string, v: unknown) => { vals.push(v); set.push(`${col} = $${vals.length}`); };

    // Domestic rules (Pakistan only, no company/email/NTN, no duties) and the
    // price breakdown. International orders keep the breakdown zeroed.
    const switchingType = input.shipmentType !== undefined && input.shipmentType !== (curType[0]?.shipment_type ?? null);
    if (effectiveType === "domestic") {
      input = {
        ...input,
        sender: input.sender || switchingType ? (domesticContact(input.sender ?? {}, switchingType) as typeof input.sender) : undefined,
        receiver: input.receiver || switchingType ? (domesticContact(input.receiver ?? {}, switchingType) as typeof input.receiver) : undefined,
        ...(input.originCountry !== undefined || switchingType ? { originCountry: PAKISTAN } : {}),
        ...(input.destinationCountry !== undefined || switchingType ? { destinationCountry: PAKISTAN } : {}),
        ...(switchingType ? { duties: "" as unknown as undefined } : {}),
      };
      const touchesPricing =
        switchingType || input.basePrice !== undefined || input.packingCharges !== undefined ||
        input.insuranceAmount !== undefined || input.discountPercent !== undefined || input.isInsured !== undefined;
      if (touchesPricing) {
        const { rows: cur } = await sql.query(
          "SELECT base_price, packing_charges, insurance_amount, discount_percent, is_insured, price FROM orders WHERE id = $1",
          [order.id],
        );
        const c = cur[0] ?? {};
        const base = input.basePrice ?? (c.base_price != null ? Number(c.base_price) : null);
        const packing = input.packingCharges ?? Number(c.packing_charges ?? 0);
        const insured = input.isInsured ?? c.is_insured === true;
        const insurance = insured ? (input.insuranceAmount ?? Number(c.insurance_amount ?? 0)) : 0;
        const discount = input.discountPercent ?? Number(c.discount_percent ?? 0);
        const hasBreakdown = base != null || packing > 0 || insurance > 0 || discount > 0;
        push("base_price", base);
        push("packing_charges", packing);
        push("insurance_amount", insurance);
        push("discount_percent", discount);
        if (hasBreakdown) {
          input = { ...input, price: computeDomesticTotal({ base: base ?? 0, packing, insurance, discountPercent: discount }) };
        }
      }
    } else if (switchingType) {
      // Moved to international: the domestic breakdown no longer applies.
      push("base_price", null);
      push("packing_charges", 0);
      push("insurance_amount", 0);
      push("discount_percent", 0);
    }

    // Staff-only: attach / clear the customer account on this order.
    // Must belong to the same branch as the order. Customers editing their
    // own booking must not be able to reassign ownership.
    if (input.customerPublicId !== undefined && !opts.customerId) {
      const raw = input.customerPublicId;
      if (raw === null || raw === "") {
        push("customer_id", null);
      } else {
        const { rows: custRows } = await sql.query<{ id: string }>(
          "SELECT id FROM customers WHERE public_id = $1 AND branch_id = $2",
          [raw, order.branch_id],
        );
        if (!custRows[0]) throw new OrderError(404, "Customer not found in this order's branch");
        push("customer_id", custRows[0].id);
      }
    }

    const s = input.sender;
    if (s) {
      if (s.name !== undefined) push("sender_name", s.name || null);
      if (s.company !== undefined) push("sender_company", s.company || null);
      if (s.phone !== undefined) push("sender_phone", s.phone || null);
      if (s.email !== undefined) push("sender_email", s.email || null);
      if (s.cnic !== undefined) push("sender_cnic", s.cnic || null);
      if (s.ntn !== undefined) push("sender_ntn", s.ntn || null);
      if (s.address !== undefined) push("sender_address", s.address || null);
      if (s.address2 !== undefined) push("sender_address2", s.address2 || null);
      if (s.city !== undefined) push("sender_city", s.city || null);
      if (s.state !== undefined) push("sender_state", s.state || null);
      if (s.country !== undefined) push("sender_country", s.country || null);
      if (s.postcode !== undefined) push("sender_postcode", s.postcode || null);
    }
    const r = input.receiver;
    if (r) {
      if (r.name !== undefined) push("receiver_name", r.name || null);
      if (r.company !== undefined) push("receiver_company", r.company || null);
      if (r.phone !== undefined) push("receiver_phone", r.phone || null);
      if (r.email !== undefined) push("receiver_email", r.email || null);
      if (r.cnic !== undefined) push("receiver_cnic", r.cnic || null);
      if (r.address !== undefined) push("receiver_address", r.address || null);
      if (r.address2 !== undefined) push("receiver_address2", r.address2 || null);
      if (r.city !== undefined) push("receiver_city", r.city || null);
      if (r.state !== undefined) push("receiver_state", r.state || null);
      if (r.country !== undefined) push("receiver_country", r.country || null);
      if (r.postcode !== undefined) push("receiver_postcode", r.postcode || null);
    }
    if (input.originCountry !== undefined) push("origin_country", input.originCountry || null);
    if (input.destinationCountry !== undefined) push("destination_country", input.destinationCountry || null);
    if (input.shipmentType !== undefined) push("shipment_type", input.shipmentType);
    if (input.isInsured !== undefined) {
      push("is_insured", input.isInsured);
    } else if (input.shipmentType !== undefined && effectiveType !== "domestic") {
      push("is_insured", false); // moved off domestic: the flag no longer applies
    }
    if (input.serviceType !== undefined) push("service_type", input.serviceType || null);
    if (input.serviceLevel !== undefined) push("service_level", input.serviceLevel || null);
    if (input.contentsNature !== undefined) push("contents_nature", input.contentsNature || null);
    if (input.duties !== undefined) push("duties", input.duties || null);
    if (input.handlingFlags !== undefined) push("handling_flags", input.handlingFlags);
    if (input.notes !== undefined) push("notes", input.notes || null);
    if (input.price !== undefined) push("price", input.price ?? null);
    if (input.priceCurrency !== undefined) push("price_currency", input.priceCurrency || null);
    if (input.paymentStatus !== undefined) push("payment_status", input.paymentStatus);
    if (input.amountPaid !== undefined) push("amount_paid", input.amountPaid ?? 0);
    if (input.declaredCurrency !== undefined) push("declared_currency", input.declaredCurrency || null);

    // If boxes are being replaced, recompute the declared total from them.
    if (input.boxes) {
      const declaredTotal = input.boxes.reduce(
        (sum, b) => sum + (b.items ?? []).reduce((s2, it) => s2 + (it.unitValue ?? 0) * (it.quantity ?? 1), 0),
        0,
      );
      push("declared_total", declaredTotal || null);
    }

    if (set.length > 0) {
      vals.push(order.id);
      await sql.query(`UPDATE orders SET ${set.join(", ")} WHERE id = $${vals.length}`, vals);
    }

  // Replace boxes + items if provided.
    if (input.boxes) {
      const divisor = await branchDivisor(sql, order.branch_id, divisorFallback);
      await sql.query("DELETE FROM boxes WHERE order_id = $1", [order.id]); // cascades items
      await insertBoxesAndItems(sql, order.id, order.branch_id, input.boxes, divisor);

      // Box weights just changed — any manifest this order is already sitting
      // on has a stale cached total_weight_kg (recomputeTotals is normally
      // only triggered by add/remove-shipment events, not by order edits).
      const { rows: onManifests } = await sql.query<{ manifest_id: string }>(
        "SELECT DISTINCT manifest_id FROM manifest_shipments WHERE order_id = $1",
        [order.id],
      );
      for (const { manifest_id } of onManifests) {
        await recomputeTotals(sql, manifest_id);
      }
    }
  });
}

async function branchDivisor(sql: Sql, branchId: string, fallback: number): Promise<number> {
  const { rows } = await sql.query<{ volumetric_divisor: number }>(
    "SELECT volumetric_divisor FROM branches WHERE id = $1",
    [branchId],
  );
  return rows[0]?.volumetric_divisor ?? fallback;
}

/**
 * Attach one or more carrier legs to an existing order (plan §6: at creation
 * OR later). When the first leg is attached and the order is awaiting_carrier,
 * it moves to 'active' (tracking begins). Max 2 legs total.
 */
export async function attachLegs(run: Run, orderPublicId: string, legs: LegInput[]): Promise<{ orderStatus: string; legCount: number; orderId: string; branchId: string; justActivated: boolean }> {
  return run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");
    if (order.order_status === "pending_approval") {
      throw new OrderError(409, "Approve the order before attaching a carrier");
    }
    if (order.order_status === "cancelled") throw new OrderError(409, "Order is cancelled");

    const existing = await sql.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shipment_legs WHERE order_id = $1",
      [order.id],
    );
    const currentCount = existing.rows[0]!.n;
    if (currentCount + legs.length > 2) {
      throw new OrderError(400, "An order can have at most 2 carrier legs");
    }

    await attachLegsInTx(sql, order.id, order.branch_id, legs);

    // First leg activates tracking — this is "scanned into ops" for delivery
    // estimate purposes: day-zero for the working-day window is today.
    let newStatus = order.order_status;
    let justActivated = false;
    if (order.order_status === "awaiting_carrier") {
      const range = await lookupDeliveryRange(sql, order.service_type, order.shipment_type);
      if (range) {
        const today = new Date();
        const min = toDateOnly(addWorkingDays(today, range.minDays));
        const max = toDateOnly(addWorkingDays(today, range.maxDays));
        await sql.query(
          "UPDATE orders SET order_status = 'active', estimated_delivery_min = $2, estimated_delivery_max = $3 WHERE id = $1",
          [order.id, min, max],
        );
      } else {
        // No recognised service type/option (legacy or free-text order) —
        // still activate, just without an estimate.
        await sql.query("UPDATE orders SET order_status = 'active' WHERE id = $1", [order.id]);
      }
      newStatus = "active";
      justActivated = true;
    }
    return { orderStatus: newStatus, legCount: currentCount + legs.length, orderId: order.id, branchId: order.branch_id, justActivated };
  });
}

/**
 * Edit an existing carrier leg (identified by order publicId + leg sequence).
 * Staff can correct the carrier and/or tracking number they entered. When the
 * carrier or tracking number changes, that leg's previously-fetched tracking
 * events are stale (they belonged to a different shipment), so we clear them —
 * the next sync repopulates from the corrected number.
 */
export async function editLeg(
  run: Run,
  orderPublicId: string,
  sequence: number,
  patch: { carrier?: string; trackingNumber?: string },
): Promise<{ orderId: string; branchId: string; cleared: boolean }> {
  return run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");

    const legRes = await sql.query<{ id: string; carrier: string; carrier_tracking_number: string }>(
      "SELECT id, carrier, carrier_tracking_number FROM shipment_legs WHERE order_id = $1 AND sequence = $2",
      [order.id, sequence],
    );
    const leg = legRes.rows[0];
    if (!leg) throw new OrderError(404, "Carrier leg not found");

    const newCarrier = patch.carrier ?? leg.carrier;
    // Only re-validate when the carrier itself changes, so legacy legs can still have their tracking number fixed.
    if (newCarrier !== leg.carrier) {
      assertCarrierMatchesType(await getOrderShipmentType(sql, order.id), newCarrier);
    }
    const newTracking = patch.trackingNumber ?? leg.carrier_tracking_number;
    if (!newTracking.trim()) throw new OrderError(400, "Tracking number cannot be empty");

    const changed = newCarrier !== leg.carrier || newTracking !== leg.carrier_tracking_number;
    if (!changed) return { orderId: order.id, branchId: order.branch_id, cleared: false };

    await sql.query(
      "UPDATE shipment_legs SET carrier = $1, carrier_tracking_number = $2 WHERE id = $3",
      [newCarrier, newTracking.trim(), leg.id],
    );
    // Old events are for the previous number → clear them; next sync refills.
    await sql.query("DELETE FROM tracking_events WHERE shipment_leg_id = $1", [leg.id]);
    // Re-open the order for tracking. Without this, changing the number on an
    // order that was already 'delivered' (or any cached status) leaves the order
    // stuck on the OLD status forever — the poller and the worker /jobs endpoint
    // skip terminal orders, so the NEW number would never be fetched. Clearing
    // the cached status (and forcing it due by nulling last_synced_at) makes the
    // next poll pick it up and refill from the new number. order_status stays
    // 'active' if it was already activated, so it's eligible for polling again.
    await sql.query(
      `UPDATE orders
          SET current_status = NULL,
              current_status_text = NULL,
              last_synced_at = NULL,
              order_status = CASE WHEN order_status = 'delivered' THEN 'active' ELSE order_status END
        WHERE id = $1`,
      [order.id],
    );
    return { orderId: order.id, branchId: order.branch_id, cleared: true };
  });
}

/**
 * Permanently remove a carrier leg from an order. super_admin only (enforced
 * at the route level) — this is a corrective/cleanup action, not a normal
 * staff operation, since it can undo tracking activation.
 *
 * tracking_events.shipment_leg_id is ON DELETE CASCADE from shipment_legs, so
 * removing the leg row also removes its fetched tracking history.
 *
 * If this was the order's last remaining leg and the order had already been
 * activated for tracking, the order reverts to 'awaiting_carrier' (no
 * carrier attached = nothing to track yet) and its estimated delivery
 * window is cleared, since that estimate was computed off leg attachment.
 */
export async function deleteLeg(
  run: Run,
  orderPublicId: string,
  sequence: number,
): Promise<{ orderId: string; branchId: string; remainingLegs: number; revertedToAwaitingCarrier: boolean }> {
  return run(async (sql) => {
    const order = await findOrderIdByPublicId(sql, orderPublicId);
    if (!order) throw new OrderError(404, "Order not found");

    const legRes = await sql.query<{ id: string }>(
      "SELECT id FROM shipment_legs WHERE order_id = $1 AND sequence = $2",
      [order.id, sequence],
    );
    const leg = legRes.rows[0];
    if (!leg) throw new OrderError(404, "Carrier leg not found");

    await sql.query("DELETE FROM shipment_legs WHERE id = $1", [leg.id]);

    const { rows: countRows } = await sql.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM shipment_legs WHERE order_id = $1",
      [order.id],
    );
    const remainingLegs = countRows[0]!.n;

    let revertedToAwaitingCarrier = false;
    if (remainingLegs === 0 && order.order_status === "active") {
      await sql.query(
        `UPDATE orders
            SET order_status = 'awaiting_carrier',
                estimated_delivery_min = NULL,
                estimated_delivery_max = NULL
          WHERE id = $1`,
        [order.id],
      );
      revertedToAwaitingCarrier = true;
    }

    return { orderId: order.id, branchId: order.branch_id, remainingLegs, revertedToAwaitingCarrier };
  });
}

// ── Read views ──────────────────────────────────────────────────────────────

export interface OrderListRow {
  publicId: string;
  trackingCode: string;
  orderStatus: string;
  currentStatus: string | null;
  receiverCity: string | null;
  receiverCountry: string | null;
  shipmentType: string;         // "domestic" | "international"
  createdVia: string;           // "customer" | "staff" — flags booking requests
  customerId: string | null;    // customer's public_id, when the order belongs to a customer
  customerName: string | null;  // customer's full name, when the order belongs to a customer
  createdAt: string;
  price: number | null;
  priceCurrency: string | null;
  paymentStatus: string | null;
  /** Non-void debit invoices that already include this order (may be re-invoiced). */
  invoicedInvoices: { publicId: string; invoiceNo: string }[];
}

/**
 * List orders. Branch scoping is automatic via RLS. For a customer, we also
 * restrict to their own orders (ownership, not just branch). `mine` carries the
 * customer's id when the caller is a customer.
 */
export async function listOrders(
  run: Run,
  opts: {
    customerId?: string;
    customerPublicId?: string;
    status?: string;
    createdVia?: string;
    search?: string;
    carrier?: string;
    /** 'domestic' | 'international' — filter by shipment kind. */
    shipmentType?: string;
    /**
     * When set, further restrict to the staff member's order_scope
     * (SA / both = no extra filter).
     */
    scopeStaff?: StaffPrincipal;
    fromDate?: string;
    toDate?: string;
    excludeCancelled?: boolean;
    limit?: number;
    offset?: number;
  },
): Promise<OrderListRow[]> {
  return run(async (sql) => {
    const conds: string[] = [];
    const params: unknown[] = [];
    let customerId = opts.customerId;
    if (!customerId && opts.customerPublicId) {
      const { rows: custRows } = await sql.query<{ id: string }>(
        "SELECT id FROM customers WHERE public_id = $1",
        [opts.customerPublicId],
      );
      // Unknown customer public id — return no rows rather than erroring,
      // since this is a filter param, not a required resource lookup.
      customerId = custRows[0]?.id ?? "00000000-0000-0000-0000-000000000000";
    }
    if (customerId) {
      params.push(customerId);
      conds.push(`customer_id = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      conds.push(`order_status = $${params.length}`);
    }
    if (opts.excludeCancelled) {
      conds.push(`order_status <> 'cancelled'`);
    }
    if (opts.createdVia) {
      params.push(opts.createdVia);
      conds.push(`created_via = $${params.length}`);
    }
    if (opts.fromDate) {
      params.push(opts.fromDate);
      conds.push(`orders.created_at::date >= $${params.length}::date`);
    }
    if (opts.toDate) {
      params.push(opts.toDate);
      conds.push(`orders.created_at::date <= $${params.length}::date`);
    }
    const search = opts.search?.trim();
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      // Match across tracking, AWB, both parties' names/companies, and the
      // origin/destination location fields — one ILIKE pattern reused for all.
      conds.push(`(
        tracking_code ILIKE ${p}
        OR COALESCE(awb_number, '') ILIKE ${p}
        OR COALESCE(receiver_name, '') ILIKE ${p}
        OR COALESCE(receiver_company, '') ILIKE ${p}
        OR COALESCE(receiver_city, '') ILIKE ${p}
        OR COALESCE(receiver_country, '') ILIKE ${p}
        OR COALESCE(sender_name, '') ILIKE ${p}
        OR COALESCE(sender_company, '') ILIKE ${p}
        OR COALESCE(sender_city, '') ILIKE ${p}
        OR COALESCE(sender_country, '') ILIKE ${p}
      )`);
    }
      const carrier = opts.carrier?.trim();
    if (carrier) {
      params.push(carrier);
      const p = `$${params.length}`;
      conds.push(`EXISTS (
        SELECT 1 FROM shipment_legs sl
         WHERE sl.order_id = orders.id
           AND sl.carrier = ${p}
      )`);
    }
    // Domestic / international filter (exact match).
    const shipmentType = opts.shipmentType?.trim();
    if (shipmentType === "domestic" || shipmentType === "international") {
      params.push(shipmentType);
      conds.push(`orders.shipment_type = $${params.length}`);
    }
    if (opts.scopeStaff) {
      const scopePred = orderScopeSqlPredicate(opts.scopeStaff, "orders");
      if (scopePred) conds.push(scopePred);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(Math.min(opts.limit ?? 50, 500));
    const limitIdx = params.length;
    params.push(opts.offset ?? 0);
    const offsetIdx = params.length;

    const { rows } = await sql.query(
      `SELECT orders.public_id, orders.tracking_code, orders.order_status, orders.current_status,
              orders.receiver_city, orders.receiver_country, orders.created_via, orders.created_at,
              orders.shipment_type,
              orders.price, orders.price_currency, orders.payment_status,
              customers.public_id AS customer_public_id, customers.full_name AS customer_name,
              (
                SELECT COALESCE(
                  json_agg(
                    json_build_object('publicId', x.public_id, 'invoiceNo', x.invoice_no)
                    ORDER BY x.issue_date DESC, x.created_at DESC
                  ),
                  '[]'::json
                )
                  FROM (
                    SELECT DISTINCT i.public_id, i.invoice_no, i.issue_date, i.created_at
                      FROM invoices i
                     WHERE i.status <> 'void'
                       AND i.is_credit_note = false
                       AND (
                         i.order_id = orders.id
                         OR EXISTS (
                           SELECT 1 FROM invoice_orders io
                            WHERE io.invoice_id = i.id AND io.order_id = orders.id
                         )
                       )
                  ) x
              ) AS invoiced_invoices
         FROM orders
         LEFT JOIN customers ON customers.id = orders.customer_id
         ${where}
         ORDER BY orders.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params,
    );
    return rows.map((r) => {
      const invoicedRaw = r.invoiced_invoices;
      const invoicedInvoices = Array.isArray(invoicedRaw)
        ? (invoicedRaw as { publicId: string; invoiceNo: string }[])
        : [];
      return {
        publicId: r.public_id as string,
        trackingCode: r.tracking_code as string,
        orderStatus: r.order_status as string,
        currentStatus: (r.current_status as string | null) ?? null,
        receiverCity: (r.receiver_city as string | null) ?? null,
        receiverCountry: (r.receiver_country as string | null) ?? null,
        shipmentType: r.shipment_type as string,
        createdVia: r.created_via as string,
        customerId: (r.customer_public_id as string | null) ?? null,
        customerName: (r.customer_name as string | null) ?? null,
        createdAt: r.created_at as string,
        price: r.price != null ? Number(r.price) : null,
        priceCurrency: (r.price_currency as string | null) ?? null,
        paymentStatus: (r.payment_status as string | null) ?? null,
        invoicedInvoices,
      };
    });
  });
}

/**
 * Full order detail with boxes, items, and legs. `forCustomer` strips internal
 * fields (declared cost basis stays, but created_by / carrier tracking numbers
 * are hidden from customers per plan §5).
 */
/**
 * Full order detail with boxes, items, and legs. `forCustomer` strips internal
 * fields (declared cost basis stays, but created_by / carrier tracking numbers
 * are hidden from customers per plan §5). When the order is still
 * pending_approval the customer needs full sender/receiver/notes back so the
 * edit form can be pre-filled.
 */
/**
 * Full order detail with boxes, items, and legs. `forCustomer` strips internal
 * fields (declared cost basis stays, but created_by / carrier tracking numbers
 * are hidden from customers per plan §5). When the order is still
 * pending_approval the customer needs full sender/receiver/notes back so the
 * edit form can be pre-filled.
 */
export async function getOrderDetail(
  run: Run,
  orderPublicId: string,
  opts: { customerId?: string; forCustomer: boolean },
): Promise<Record<string, unknown> | null> {
  return run(async (sql) => {
    const conds = ["orders.public_id = $1"];
    const params: unknown[] = [orderPublicId];
    if (opts.customerId) {
      params.push(opts.customerId);
      conds.push(`orders.customer_id = $${params.length}`);
    }
    const { rows } = await sql.query(
      `SELECT orders.*, customers.public_id AS customer_public_id, customers.full_name AS customer_name,
              branches.public_id AS branch_public_id
         FROM orders
         LEFT JOIN customers ON customers.id = orders.customer_id
         JOIN branches ON branches.id = orders.branch_id
        WHERE ${conds.join(" AND ")}`,
      params,
    );
    const order = rows[0];
    if (!order) return null;

    // Customer can edit only while the order is still a pending booking request.
    // In that window we must return full contact details so the edit form can
    // pre-fill every field. Once approved/moved on, we hide them again.
    const canEdit = opts.forCustomer && order.order_status === "pending_approval";

    const boxes = await sql.query(
      `SELECT id, label, parcel_type, weight_kg, length_cm, width_cm, height_cm, volumetric_kg, chargeable_kg, sequence
         FROM boxes WHERE order_id = $1 ORDER BY sequence`,
      [order.id],
    );
    const boxIds = boxes.rows.map((b) => b.id);
    const items = boxIds.length
      ? await sql.query(
          `SELECT box_id, description, quantity, unit_value, hs_code, country_of_origin
             FROM box_items WHERE box_id = ANY($1)`,
          [boxIds],
        )
      : { rows: [] as Record<string, unknown>[] };
    const legs = await sql.query(
      `SELECT carrier, carrier_tracking_number, sequence, is_active
         FROM shipment_legs WHERE order_id = $1 ORDER BY sequence`,
      [order.id],
    );
    const events = await sql.query(
      `SELECT te.event_time, te.event_time_raw, te.location, te.description, sl.carrier, sl.sequence
         FROM tracking_events te
         JOIN shipment_legs sl ON sl.id = te.shipment_leg_id
        WHERE sl.order_id = $1
        ORDER BY te.event_time DESC NULLS LAST, te.created_at DESC`,
      [order.id],
    );

    const boxesOut = boxes.rows.map((b) => ({
      label: b.label,
      parcelType: b.parcel_type,
      weightKg: Number(b.weight_kg),
      lengthCm: Number(b.length_cm),
      widthCm: Number(b.width_cm),
      heightCm: Number(b.height_cm),
      volumetricKg: Number(b.volumetric_kg),
      chargeableKg: Number(b.chargeable_kg),
      items: items.rows
        .filter((it) => it.box_id === b.id)
        .map((it) => ({
          description: it.description,
          quantity: it.quantity,
          unitValue: it.unit_value != null ? Number(it.unit_value) : null,
          hsCode: it.hs_code,
          countryOfOrigin: it.country_of_origin,
        })),
    }));

    const base: Record<string, unknown> = {
      publicId: order.public_id,
      trackingCode: order.tracking_code,
      orderStatus: order.order_status,
      currentStatus: order.current_status,
      currentStatusText: opts.forCustomer
        ? normalizeStatusText(redactCarrier(order.current_status_text), events.rows[0]?.carrier as string | null)
        : order.current_status_text,
      lastSyncedAt: order.last_synced_at,
      // Sender: hidden from customers UNLESS the order is pending_approval
      // (the edit form needs it to pre-fill).
      sender: (opts.forCustomer && !canEdit) ? undefined : {
        name: order.sender_name, company: order.sender_company, phone: order.sender_phone,
        email: order.sender_email, cnic: order.sender_cnic, ntn: order.sender_ntn,
        address: order.sender_address, address2: order.sender_address2, city: order.sender_city,
        state: order.sender_state, country: order.sender_country, postcode: order.sender_postcode,
      },
      receiver: {
        name: order.receiver_name, city: order.receiver_city, country: order.receiver_country,
        // Full receiver contact for staff, and for customers when editing a pending order.
        ...((canEdit || !opts.forCustomer) ? {
          company: order.receiver_company, phone: order.receiver_phone, email: order.receiver_email,
          cnic: order.receiver_cnic, address: order.receiver_address, address2: order.receiver_address2,
          state: order.receiver_state, postcode: order.receiver_postcode,
        } : {}),
      },
      originCountry: order.origin_country,
      destinationCountry: order.destination_country,
      shipmentType: order.shipment_type as string,
      isInsured: order.is_insured === true,
      serviceType: order.service_type,
      serviceLevel: order.service_level,
      estimatedDeliveryMin: order.estimated_delivery_min,
      estimatedDeliveryMax: order.estimated_delivery_max,
      contentsNature: order.contents_nature,
      declaredTotal: order.declared_total != null ? Number(order.declared_total) : null,
      declaredCurrency: order.declared_currency,
      duties: order.duties,
      handlingFlags: order.handling_flags,
      boxes: boxesOut,
      pieceCount: boxesOut.length,
      totalChargeableKg: Number(
        boxesOut.reduce((s, b) => s + (b.chargeableKg as number), 0).toFixed(3),
      ),
      trackingEvents: events.rows.map((e) => ({
        time: e.event_time, timeRaw: e.event_time_raw,
        location: opts.forCustomer ? cleanEventLocation(redactCarrier(e.location), e.carrier) : e.location,
        description: opts.forCustomer
          ? (cleanEventText(redactCarrier(e.description), e.carrier) || "Shipment update")
          : e.description,
        carrier: opts.forCustomer ? undefined : e.carrier,
        leg: e.sequence,
      })),
      createdAt: order.created_at,
    };

    if (!opts.forCustomer) {
      base.awbNumber = order.awb_number;
      base.createdVia = order.created_via;
      base.customerId = order.customer_public_id ?? null;
      base.customerName = order.customer_name ?? null;
      base.branchPublicId = order.branch_public_id ?? null;
      base.price = order.price != null ? Number(order.price) : null;
      base.basePrice = order.base_price != null ? Number(order.base_price) : null;
      base.packingCharges = Number(order.packing_charges ?? 0);
      base.insuranceAmount = Number(order.insurance_amount ?? 0);
      base.discountPercent = Number(order.discount_percent ?? 0);
      base.priceCurrency = order.price_currency;
      base.paymentStatus = order.payment_status;
      base.amountPaid = order.amount_paid != null ? Number(order.amount_paid) : null;
      base.legs = legs.rows.map((l) => ({
        carrier: l.carrier, trackingNumber: l.carrier_tracking_number,
        sequence: l.sequence, isActive: l.is_active,
      }));
      base.notes = order.notes;
    } else {
      base.legs = legs.rows.map((l) => ({ sequence: l.sequence, isActive: l.is_active }));
      // Notes (instructions) are needed for the edit form pre-fill when pending.
      if (canEdit) base.notes = order.notes;
    }
    return base;
  });
}

export interface OrderStats {
  total: number;
  domestic: number;
  international: number;
  pending: number;
  awaitingCarrier: number;
  active: number;
  delivered: number;
  cancelled: number;
}

/** Aggregate order counts for the list-page KPIs. Branch + order_scope applied. */
export async function getOrderStats(
  run: Run,
  scopeStaff?: StaffPrincipal,
): Promise<OrderStats> {
  return run(async (sql) => {
    const scopePred = scopeStaff ? orderScopeSqlPredicate(scopeStaff, "orders") : null;
    const where = scopePred ? `WHERE ${scopePred}` : "";
    const { rows } = await sql.query<{
      total: number;
      domestic: number;
      international: number;
      pending: number;
      awaiting_carrier: number;
      active: number;
      delivered: number;
      cancelled: number;
    }>(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE shipment_type = 'domestic')::int AS domestic,
         count(*) FILTER (WHERE shipment_type = 'international')::int AS international,
         count(*) FILTER (WHERE order_status = 'pending_approval')::int AS pending,
         count(*) FILTER (WHERE order_status = 'awaiting_carrier')::int AS awaiting_carrier,
         count(*) FILTER (WHERE order_status = 'active')::int AS active,
         count(*) FILTER (WHERE order_status = 'delivered')::int AS delivered,
         count(*) FILTER (WHERE order_status = 'cancelled')::int AS cancelled
       FROM orders
       ${where}`,
    );
    const r = rows[0]!;
    return {
      total: r.total,
      domestic: r.domestic,
      international: r.international,
      pending: r.pending,
      awaitingCarrier: r.awaiting_carrier,
      active: r.active,
      delivered: r.delivered,
      cancelled: r.cancelled,
    };
  });
}

/** Distinct carrier names currently attached to any order's legs, for the admin filter dropdown. */
export async function listCarriers(run: Run): Promise<string[]> {
  return run(async (sql) => {
    const { rows } = await sql.query<{ carrier: string }>(
      `SELECT DISTINCT carrier FROM shipment_legs WHERE carrier IS NOT NULL AND carrier <> '' ORDER BY carrier`,
    );
    return rows.map((r) => r.carrier);
  });
}

/**
 * Active orders that have at least one carrier leg — the set worth syncing.
 * Branch-scoped via RLS on `orders` / `shipment_legs`.
 */
export async function listSyncableOrders(
  run: Run,
  scopeStaff?: StaffPrincipal,
): Promise<{ id: string; publicId: string; trackingCode: string }[]> {
  return run(async (sql) => {
    const conds = [
      `o.order_status = 'active'`,
      `EXISTS (SELECT 1 FROM shipment_legs sl WHERE sl.order_id = o.id)`,
    ];
    if (scopeStaff) {
      const scopePred = orderScopeSqlPredicate(scopeStaff, "o");
      if (scopePred) conds.push(scopePred);
    }
    const { rows } = await sql.query<{ id: string; public_id: string; tracking_code: string }>(
      `SELECT o.id, o.public_id, o.tracking_code
         FROM orders o
        WHERE ${conds.join(" AND ")}
        ORDER BY o.last_synced_at NULLS FIRST, o.created_at ASC`,
    );
    return rows.map((r) => ({
      id: r.id,
      publicId: r.public_id,
      trackingCode: r.tracking_code,
    }));
  });
}
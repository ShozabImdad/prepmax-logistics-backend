// Domain events + background worker (plan §9).
//
// Order lifecycle code emits ONE domain event (emitEvent) and returns
// immediately — the event is pushed onto an in-process async queue and handled
// by a background worker. This is the crucial non-blocking property: a slow
// SMTP relay can never delay order creation, and a failed send is retried with
// backoff instead of erroring the user's action.
//
// The queue is intentionally simple (in-process, no Redis). It's durable enough
// for a single-node deployment; if the platform later scales to multiple nodes,
// this module is the single place to swap in pg-boss/BullMQ without touching
// the lifecycle code that emits events.

import { pool } from "../../db/pool.js";
import type { Sql } from "../../db/pool.js";
import { sendEmail } from "./mailer.js";
import { renderCustomerEmail, type CustomerEmailTemplate } from "./email-templates.js";
import { createBranchNotification, createCustomerNotification, logEmail } from "./service.js";

// ── Event types ─────────────────────────────────────────────────────────────
export type DomainEvent =
  | { kind: "order_created"; orderId: string; branchId: string; createdVia: "customer" | "staff" }
  | { kind: "order_approved"; orderId: string; branchId: string }
  | { kind: "order_activated"; orderId: string; branchId: string }
  |{ kind: "order_out_for_delivery"; orderId: string; branchId: string; statusText: string }
  | { kind: "order_delivered"; orderId: string; branchId: string }
  | { kind: "order_exception"; orderId: string; branchId: string; statusText: string }
  | { kind: "order_cancelled"; orderId: string; branchId: string };

interface QueueItem {
  event: DomainEvent;
  attempts: number;
}

const queue: QueueItem[] = [];
let draining = false;
const MAX_ATTEMPTS = 3;

/** Enqueue a domain event. Returns immediately (non-blocking). */
export function emitEvent(event: DomainEvent): void {
  queue.push({ event, attempts: 0 });
  void drain();
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const item = queue.shift()!;
      try {
        await handleEvent(item.event);
      } catch (err) {
        item.attempts++;
        if (item.attempts < MAX_ATTEMPTS) {
          // simple backoff: requeue after a delay
          const delay = 500 * 2 ** item.attempts;
          setTimeout(() => {
            queue.push(item);
            void drain();
          }, delay);
        } else {
          console.error(
            `[events] gave up on ${item.event.kind} after ${MAX_ATTEMPTS} attempts:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    }
  } finally {
    draining = false;
  }
}

// Run DB work scoped to a branch (worker runs outside HTTP; trusted).
async function withBranch<T>(branchId: string, fn: (sql: Sql) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.branch_id', $1, true)", [branchId]);
    await client.query("SELECT set_config('app.is_super_admin', 'on', true)");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

interface OrderInfo {
  trackingCode: string;
  customerId: string | null;
  customerName: string | null;
  customerEmail: string | null;
  senderName: string | null;
  senderCompany: string | null;
  senderEmail: string | null;
  receiverName: string | null;
  receiverEmail: string | null;
}

async function loadOrderInfo(sql: Sql, orderId: string): Promise<OrderInfo | null> {
  const { rows } = await sql.query(
    `SELECT o.tracking_code, o.customer_id, c.full_name AS customer_name, c.email AS customer_email,
            o.sender_name, o.sender_company, o.sender_email, o.receiver_name, o.receiver_email
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
      WHERE o.id = $1`,
    [orderId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    trackingCode: r.tracking_code,
    customerId: r.customer_id,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    senderName: r.sender_name,
    senderCompany: r.sender_company,
    senderEmail: r.sender_email,
    receiverName: r.receiver_name,
    receiverEmail: r.receiver_email,
  };
}

// Everyone who should receive the order emails: the customer account, the
// sender and the receiver entered on the order. De-duplicated by address
// (case-insensitive) so nobody gets the same email twice — e.g. when the
// sender's email is the same as the customer account's email.
function orderRecipients(
  info: OrderInfo,
): { email: string; name: string; audience: "customer" | "receiver" }[] {
  const candidates = [
    { email: info.customerEmail, name: info.customerName, audience: "customer" as const },
    { email: info.senderEmail, name: info.senderName, audience: "customer" as const },
    { email: info.receiverEmail, name: info.receiverName, audience: "receiver" as const },
  ];
  const seen = new Set<string>();
  const out: { email: string; name: string; audience: "customer" | "receiver" }[] = [];
  for (const c of candidates) {
    const email = (c.email ?? "").trim();
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ email, name: c.name?.trim() || (c.audience === "receiver" ? "there" : "Customer"), audience: c.audience });
  }
  return out;
}

// Send the email to the customer, sender and receiver + record each in
// email_log. One failing address never blocks the others, and a logging
// error is swallowed so a retry can't re-send to people already emailed.
async function emailCustomer(
  branchId: string,
  orderId: string,
  info: OrderInfo,
  template: CustomerEmailTemplate,
  statusText?: string,
): Promise<void> {
  for (const rcpt of orderRecipients(info)) {
    try {
      const { subject, html, attachments } = renderCustomerEmail(template, {
        customerName: rcpt.name,
        trackingCode: info.trackingCode,
        statusText,
        audience: rcpt.audience,
        senderName: info.senderName,
        senderCompany: info.senderCompany,
      });
      const result = await sendEmail({ to: rcpt.email, subject, html, attachments });
      await withBranch(branchId, (sql) =>
        logEmail((fn) => fn(sql), {
          branchId, orderId, customerId: info.customerId, toEmail: rcpt.email,
          template, result,
        }),
      );
    } catch (err) {
      console.error(
        `[events] email to ${rcpt.email} (${template}) failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
}

// Create a customer-portal in-app notification (best-effort; no-op if the
// order has no attached customer). Mirrors emailCustomer's shape/logging.
async function notifyCustomerPortal(
  branchId: string,
  info: OrderInfo,
  type: string,
  message: string,
  orderId: string,
): Promise<void> {
  if (!info.customerId) return; // no customer attached to this order
  await withBranch(branchId, (sql) =>
    createCustomerNotification((fn) => fn(sql), branchId, {
      customerId: info.customerId!,
      type,
      message,
      orderId,
    }),
  );
}

// ── Event handling (the actual notification/email work) ─────────────────────
async function handleEvent(event: DomainEvent): Promise<void> {
  switch (event.kind) {
    case "order_created": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      if (event.createdVia === "customer") {
        // Admin in-app alert: a new booking request needs review.
        await withBranch(event.branchId, (sql) =>
          createBranchNotification((fn) => fn(sql), event.branchId, {
            type: "booking_request",
            message: `New booking request ${info.trackingCode} from ${info.customerName ?? "a customer"}`,
            orderId: event.orderId,
          }),
        );
        // Customer confirmation: request received.
        await emailCustomer(event.branchId, event.orderId, info, "booking_received");
      } else {
        // Staff-created order: confirm to customer if one is attached.
        await emailCustomer(event.branchId, event.orderId, info, "order_confirmed");
      }
      return;
    }
    case "order_approved": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      await emailCustomer(event.branchId, event.orderId, info, "order_confirmed");
      await notifyCustomerPortal(
        event.branchId, info, "order_approved",
        `Your booking ${info.trackingCode} has been approved and is awaiting carrier assignment.`,
        event.orderId,
      );
      return;
    }
    case "order_activated": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      await emailCustomer(event.branchId, event.orderId, info, "order_confirmed");
      await notifyCustomerPortal(
        event.branchId, info, "order_activated",
        `Your shipment ${info.trackingCode} is now trackable.`,
        event.orderId,
      );
      return;
    }

    case "order_out_for_delivery": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      await emailCustomer(event.branchId, event.orderId, info, "out_for_delivery", event.statusText);
     await notifyCustomerPortal(
        event.branchId, info, "order_out_for_delivery",
       `Your shipment ${info.trackingCode} is out for delivery today.`,
        event.orderId,
      );
      return;
    }
     case "order_delivered": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      await emailCustomer(event.branchId, event.orderId, info, "delivered");
      await notifyCustomerPortal(
        event.branchId, info, "order_delivered",
        `Your shipment ${info.trackingCode} has been delivered.`,
        event.orderId,
      );
      return;
    }
    case "order_exception": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      // Admin alert + customer email + customer in-app notification.
      await withBranch(event.branchId, (sql) =>
        createBranchNotification((fn) => fn(sql), event.branchId, {
          type: "exception",
          message: `Shipment ${info.trackingCode} exception: ${event.statusText}`,
          orderId: event.orderId,
        }),
      );
      await emailCustomer(event.branchId, event.orderId, info, "exception", event.statusText);
      await notifyCustomerPortal(
        event.branchId, info, "order_exception",
        `There's an update on your shipment ${info.trackingCode}: ${event.statusText}`,
        event.orderId,
      );
      return;
    }
    case "order_cancelled": {
      const info = await withBranch(event.branchId, (sql) => loadOrderInfo(sql, event.orderId));
      if (!info) return;
      await emailCustomer(event.branchId, event.orderId, info, "cancelled");
      await notifyCustomerPortal(
        event.branchId, info, "order_cancelled",
        `Your shipment ${info.trackingCode} has been cancelled.`,
        event.orderId,
      );
      return;
    }
  }
}

/** For tests: wait until the queue is fully drained. */
export async function waitForQueueDrain(timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while ((queue.length > 0 || draining) && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
}
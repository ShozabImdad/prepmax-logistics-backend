// Residential tracking-worker bridge — HTTP endpoints the worker talks to.
//
// The worker runs on a residential machine, fetches the carriers Akamai/ISPs
// block from the datacenter IP (UPS/DHL/FedEx/Sonic), and uses these endpoints:
//
//   GET  /api/tracking-worker/jobs
//     -> the distinct (carrier, trackingNumber) pairs the worker should fetch:
//        every active, non-terminal leg whose carrier is a bridged carrier.
//
//   POST /api/tracking-worker/push
//     -> body: { results: [{ carrier, trackingNumber, outcome, payload?, error?,
//        fetchedAt? }, ...] }. Upserts each into remote_tracking_cache so the
//        blocked adapters serve it.
//
// Auth is a single shared secret in the `x-worker-key` header, compared against
// WORKER_API_KEY. These routes are mounted BEFORE the session-cookie auth
// middleware (the worker has no user session), so the shared-secret check is the
// only gate. When WORKER_API_KEY is unset, every request is rejected (403) — the
// bridge is off by default and must be deliberately enabled.
//
// Mounted at /api/tracking-worker.

import express, { Router, type Request, type Response, type NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { asyncHandler } from "../../lib/http.js";
import { pool } from "../../db/pool.js";
import { config } from "../../config/env.js";
import { REMOTE_CARRIERS, writeRemoteResult, type RemoteOutcome } from "../../tracking/remote-cache.js";
import { TERMINAL_STATUSES } from "../../tracking/sync.js";

export const trackingWorkerRouter: Router = Router();

// The worker pushes a batch of normalized results; several legs with many events
// each can exceed Express's default 100kb body limit, so give this router a
// larger JSON parser. The worker already strips the bulky raw carrier response,
// but 5mb leaves generous headroom. This overrides the app-level parser for
// these routes only.
trackingWorkerRouter.use(express.json({ limit: "5mb" }));

// Constant-time shared-secret check. Rejects when the key is unset (bridge off)
// or the header doesn't match.
function requireWorkerKey(req: Request, res: Response, next: NextFunction): void {
  const expected = config.worker.apiKey.trim();
  if (!expected) {
    res.status(403).json({ error: "Worker bridge is disabled" });
    return;
  }
  const got = (req.header("x-worker-key") ?? "").trim();
  // timingSafeEqual needs equal-length buffers; length mismatch is an immediate
  // (safe) fail.
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    res.status(403).json({ error: "Invalid worker key" });
    return;
  }
  next();
}

trackingWorkerRouter.use(requireWorkerKey);

// ── GET /jobs ────────────────────────────────────────────────────────────────
// Distinct (carrier, trackingNumber) the worker should fetch: active legs of
// non-delivered orders whose carrier is bridged. Distinct so the same real
// number used on multiple orders is fetched once.
trackingWorkerRouter.get(
  "/jobs",
  asyncHandler(async (_req: Request, res: Response) => {
    const carriers = [...REMOTE_CARRIERS];
    const terminal = [...TERMINAL_STATUSES];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.is_super_admin','on',true)");
      await client.query("SELECT set_config('app.all_branches','on',true)");
      // ALL bridged-carrier legs on orders that aren't in a terminal status —
      // NOT just the active one. A multi-leg order (e.g. APX first-mile -> UPS
      // last-mile) keeps the last-mile leg is_active=false until the handoff, but
      // the carrier often already has data for it, and the server poller itself
      // polls every leg (sync.ts getAllLegs), so the worker must fetch every
      // bridged leg too. Otherwise an inactive UPS/DHL/FedEx/Sonic leg shows "no
      // tracking updates yet" forever. A leg whose own last event is delivered is
      // still re-fetched cheaply (events de-dupe server-side); the order-level
      // terminal filter keeps fully-delivered orders out. current_status can be
      // null (never synced) — include those.
      const { rows } = await client.query<{ carrier: string; tracking_number: string }>(
        `SELECT DISTINCT sl.carrier, sl.carrier_tracking_number AS tracking_number
           FROM shipment_legs sl
           JOIN orders o ON o.id = sl.order_id
          WHERE sl.carrier = ANY($1)
            AND (o.current_status IS NULL OR NOT (o.current_status = ANY($2)))
          ORDER BY sl.carrier, tracking_number`,
        [carriers, terminal],
      );
      await client.query("COMMIT");

      res.json({
        jobs: rows.map((r) => ({ carrier: r.carrier, trackingNumber: r.tracking_number })),
      });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }),
);

// ── POST /push ───────────────────────────────────────────────────────────────
// Upsert worker results. Validates each item defensively; a bad item is skipped
// and reported, never aborts the batch.
interface PushItem {
  carrier?: unknown;
  trackingNumber?: unknown;
  outcome?: unknown;
  payload?: unknown;
  error?: unknown;
  fetchedAt?: unknown;
}

const VALID_OUTCOMES: RemoteOutcome[] = ["found", "not_found", "error"];

trackingWorkerRouter.post(
  "/push",
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as { results?: unknown } | undefined;
    const items = Array.isArray(body?.results) ? (body!.results as PushItem[]) : null;
    if (!items) {
      res.status(400).json({ error: "Body must be { results: [...] }" });
      return;
    }
    if (items.length > 500) {
      res.status(400).json({ error: "Too many results in one push (max 500)" });
      return;
    }

    let stored = 0;
    const skipped: { index: number; reason: string }[] = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const carrier = typeof it.carrier === "string" ? it.carrier.trim().toLowerCase() : "";
      const trackingNumber = typeof it.trackingNumber === "string" ? it.trackingNumber.trim() : "";
      const outcome = it.outcome as RemoteOutcome;

      if (!carrier || !REMOTE_CARRIERS.has(carrier)) {
        skipped.push({ index: i, reason: `carrier not bridged: "${String(it.carrier)}"` });
        continue;
      }
      if (!trackingNumber) {
        skipped.push({ index: i, reason: "missing trackingNumber" });
        continue;
      }
      if (!VALID_OUTCOMES.includes(outcome)) {
        skipped.push({ index: i, reason: `invalid outcome: "${String(it.outcome)}"` });
        continue;
      }

      try {
        await writeRemoteResult({
          carrier,
          trackingNumber,
          outcome,
          payload: outcome === "found" ? (it.payload as never) ?? null : null,
          error: outcome === "error" && typeof it.error === "string" ? it.error : null,
          fetchedAt: typeof it.fetchedAt === "string" ? it.fetchedAt : null,
        });
        stored++;
      } catch (e) {
        skipped.push({ index: i, reason: e instanceof Error ? e.message : String(e) });
      }
    }

    res.json({ stored, skipped });
  }),
);

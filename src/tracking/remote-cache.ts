// Remote tracking cache — the server side of the residential-worker bridge.
//
// Carriers that Akamai/ISPs block from the datacenter IP (UPS, DHL, FedEx,
// Sonic) are fetched by a residential worker, which PUSHes the normalized
// result to the backend (see modules/tracking/worker-routes.ts). This module
// is the read/write layer over the remote_tracking_cache table:
//   - writeRemoteResult(): called by the push endpoint to upsert a result.
//   - readRemoteResult():  called by the blocked carriers' adapters to serve
//                          the cached result instead of hitting the carrier.
//
// Keyed by (carrier, tracking_number) so one push serves every leg/order using
// the same real tracking number, and the worker never sees internal leg ids.

import { pool } from "../db/pool.js";
import { config } from "../config/env.js";
import type { NormalizedTracking } from "./adapters/types.js";

export type RemoteOutcome = "found" | "not_found" | "error";

export interface RemotePushItem {
  carrier: string;
  trackingNumber: string;
  outcome: RemoteOutcome;
  payload?: NormalizedTracking | null; // present when outcome === "found"
  error?: string | null;               // present when outcome === "error"
  fetchedAt?: string | null;           // ISO; defaults to now() if absent
}

// Carriers the bridge is responsible for. The server adapters for these read
// from the cache; everything else keeps fetching directly from the server.
export const REMOTE_CARRIERS = new Set(["ups", "dhl", "fedex", "sonic"]);

export function isRemoteCarrier(carrier: string): boolean {
  return REMOTE_CARRIERS.has(carrier);
}

/**
 * Upsert one worker result into the cache. Uses a short super-admin/all-branches
 * transaction because this table is global (no branch, no RLS) and the write
 * comes from the trusted worker endpoint, not a branch-scoped user request.
 */
export async function writeRemoteResult(item: RemotePushItem): Promise<void> {
  const carrier = item.carrier.trim().toLowerCase();
  const trackingNumber = String(item.trackingNumber).trim();
  if (!carrier || !trackingNumber) {
    throw new Error("writeRemoteResult: carrier and trackingNumber are required");
  }

  // Only store a payload for a genuine "found"; null it out otherwise so a
  // later not_found/error can't accidentally keep serving old data as "found".
  const payload = item.outcome === "found" ? (item.payload ?? null) : null;
  const error = item.outcome === "error" ? (item.error ?? null) : null;
  const fetchedAt = item.fetchedAt && !isNaN(Date.parse(item.fetchedAt))
    ? new Date(item.fetchedAt).toISOString()
    : new Date().toISOString();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.is_super_admin','on',true)");
    await client.query("SELECT set_config('app.all_branches','on',true)");
    // A transient "error" (a throttle/timeout on one run) must NOT wipe a
    // previously-good "found" payload — otherwise a shipment that tracked fine
    // last run would flip to "unavailable" on a blip. So when the incoming
    // outcome is "error" and we already hold a "found" with a payload, keep the
    // old outcome/payload/fetched_at and only record the error text. A "found"
    // or "not_found" always overwrites (they are authoritative new truth).
    await client.query(
      `INSERT INTO remote_tracking_cache (carrier, tracking_number, outcome, payload, error, fetched_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6)
       ON CONFLICT (carrier, tracking_number)
       DO UPDATE SET
         outcome = CASE
           WHEN EXCLUDED.outcome = 'error' AND remote_tracking_cache.outcome = 'found'
             THEN remote_tracking_cache.outcome
           ELSE EXCLUDED.outcome END,
         payload = CASE
           WHEN EXCLUDED.outcome = 'error' AND remote_tracking_cache.outcome = 'found'
             THEN remote_tracking_cache.payload
           ELSE EXCLUDED.payload END,
         fetched_at = CASE
           WHEN EXCLUDED.outcome = 'error' AND remote_tracking_cache.outcome = 'found'
             THEN remote_tracking_cache.fetched_at
           ELSE EXCLUDED.fetched_at END,
         error = EXCLUDED.error,
         updated_at = now()`,
      [carrier, trackingNumber, item.outcome, payload ? JSON.stringify(payload) : null, error, fetchedAt],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export type RemoteReadStatus =
  | "found"        // fresh cached NormalizedTracking available
  | "not_found"    // worker confirmed the carrier has no such shipment
  | "stale"        // a cached result exists but is older than the max age
  | "missing"      // nothing cached yet for this carrier+number
  | "error";       // last worker fetch errored (blocked/timeout)

export interface RemoteReadResult {
  status: RemoteReadStatus;
  payload: NormalizedTracking | null;
  fetchedAt: string | null;
  ageMinutes: number | null;
}

/**
 * Read the cached result for a carrier+number. Does NOT throw for a missing/
 * stale cache — the caller (adapter) decides how to surface that. Uses a short
 * super-admin/all-branches read since the table is global.
 *
 * `maxAgeMinutes` defaults to config.worker.maxCacheAgeMinutes; pass a number to
 * override (0 or negative disables the staleness check — any cached row counts
 * as fresh).
 */
export async function readRemoteResult(
  carrier: string,
  trackingNumber: string,
  maxAgeMinutes: number = config.worker.maxCacheAgeMinutes,
): Promise<RemoteReadResult> {
  const c = carrier.trim().toLowerCase();
  const n = String(trackingNumber).trim();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.is_super_admin','on',true)");
    await client.query("SELECT set_config('app.all_branches','on',true)");
    const { rows } = await client.query<{
      outcome: RemoteOutcome;
      payload: NormalizedTracking | null;
      fetched_at: Date;
    }>(
      `SELECT outcome, payload, fetched_at
         FROM remote_tracking_cache
        WHERE carrier = $1 AND tracking_number = $2
        LIMIT 1`,
      [c, n],
    );
    await client.query("COMMIT");

    const row = rows[0];
    if (!row) {
      return { status: "missing", payload: null, fetchedAt: null, ageMinutes: null };
    }

    const fetchedAtIso = row.fetched_at ? new Date(row.fetched_at).toISOString() : null;
    const ageMinutes = row.fetched_at
      ? Math.max(0, Math.round((Date.now() - new Date(row.fetched_at).getTime()) / 60000))
      : null;

    // not_found / error are reported as-is regardless of age — "the carrier
    // says this doesn't exist" and "the last fetch failed" don't go stale the
    // way a positive result does.
    if (row.outcome === "not_found") {
      return { status: "not_found", payload: null, fetchedAt: fetchedAtIso, ageMinutes };
    }
    if (row.outcome === "error") {
      return { status: "error", payload: null, fetchedAt: fetchedAtIso, ageMinutes };
    }

    // outcome === "found": honor the staleness window.
    const stale =
      maxAgeMinutes > 0 && ageMinutes !== null && ageMinutes > maxAgeMinutes;
    return {
      status: stale ? "stale" : "found",
      payload: row.payload ?? null,
      fetchedAt: fetchedAtIso,
      ageMinutes,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

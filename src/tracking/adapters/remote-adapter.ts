// Shared helper that turns a blocked carrier's adapter into one that serves the
// residential worker's cached result instead of hitting the (blocked) carrier.
//
// Used by the UPS/DHL/FedEx/Sonic adapters. Behavior:
//   - Bridge OFF (no WORKER_API_KEY): returns null, signaling the adapter to
//     fall back to its original direct-fetch path (so nothing changes until the
//     bridge is deliberately enabled).
//   - Bridge ON: reads the cache (remote-cache.ts) and maps it to the adapter
//     contract:
//       found     -> the cached NormalizedTracking
//       not_found -> null (genuine not-found; callers treat null as not-found)
//       stale / missing / error -> throw RemoteUnavailableError, which the sync
//         layer already turns into the graceful "tracking temporarily
//         unavailable" message (it catches adapter throws per leg).
//
// The max-age staleness check (config.worker.maxCacheAgeMinutes, default 24h)
// means a long-offline worker surfaces "unavailable" rather than indefinitely
// showing stale status — the behavior chosen for this feature.

import { config } from "../../config/env.js";
import { readRemoteResult } from "../remote-cache.js";
import type { NormalizedTracking } from "./types.js";

/** True when the residential-worker bridge is enabled (a shared key is set). */
export function bridgeEnabled(): boolean {
  return config.worker.apiKey.trim() !== "";
}

/** Thrown when the cache can't satisfy a lookup (stale/missing/last-fetch-errored). */
export class RemoteUnavailableError extends Error {}

/**
 * Serve a blocked carrier from the worker cache.
 *
 * Returns:
 *   - a NormalizedTracking   when a fresh "found" result is cached
 *   - null                   when the worker confirmed not-found, OR when the
 *                            bridge is disabled (caller should then run its own
 *                            direct fetch — see each adapter's track()).
 * Throws RemoteUnavailableError when the bridge is on but the cache is stale,
 * missing, or the last worker fetch errored.
 *
 * `fallbackWhenDisabled` lets each adapter distinguish "bridge off -> do your
 * own fetch" (return null) — the adapters check bridgeEnabled() themselves, so
 * this helper is only called when the bridge is ON.
 */
export async function serveFromCache(
  carrier: string,
  trackingNumber: string,
): Promise<NormalizedTracking | null> {
  const res = await readRemoteResult(carrier, trackingNumber, config.worker.maxCacheAgeMinutes);

  switch (res.status) {
    case "found":
      // The cached payload is the NormalizedTracking the worker's adapter built.
      return res.payload;
    case "not_found":
      return null;
    case "stale":
      throw new RemoteUnavailableError(
        `${carrier}: cached tracking is stale (${res.ageMinutes}m old, max ${config.worker.maxCacheAgeMinutes}m) — worker may be offline`,
      );
    case "error":
      throw new RemoteUnavailableError(
        `${carrier}: last worker fetch errored — tracking temporarily unavailable`,
      );
    case "missing":
    default:
      throw new RemoteUnavailableError(
        `${carrier}: no tracking data from the worker yet — temporarily unavailable`,
      );
  }
}

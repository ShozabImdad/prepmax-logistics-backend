-- ============================================================================
-- 0051_remote_tracking_cache
-- Bridge for carriers Akamai/ISPs block from the datacenter IP (UPS, DHL,
-- FedEx, Sonic). A residential worker fetches those carriers on a home IP and
-- PUSHes the normalized tracking result here; the matching server adapter then
-- serves the cached result instead of hitting the (blocked) carrier.
--
-- Keyed by (carrier, tracking_number) — NOT by shipment_leg_id — so one push
-- serves every leg/order that uses the same real carrier tracking number, and
-- the worker never needs to know Prep Max's internal leg ids. Global catalog-
-- style table (like couriers): not branch-scoped, no RLS. The app role gets
-- SELECT/INSERT/UPDATE/DELETE via ALTER DEFAULT PRIVILEGES (setup-roles.ts),
-- same as every other table created by a migration.
--
-- `payload` holds the full NormalizedTracking JSON the adapter contract returns
-- (carrier, trackingNumber, status, statusText, estimatedDelivery, events[],
-- raw, fetchedAt). `outcome` records whether the worker got data, a genuine
-- not-found, or an error, so the server adapter can distinguish "no data yet"
-- from "carrier says this number doesn't exist".
-- ============================================================================

CREATE TABLE remote_tracking_cache (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  carrier       text NOT NULL,          -- registry key: ups | dhl | fedex | sonic
  tracking_number text NOT NULL,        -- the real carrier tracking number the worker fetched

  -- What the worker's fetch produced:
  --   'found'     -> payload is a NormalizedTracking object
  --   'not_found' -> carrier confirmed no such shipment (payload null)
  --   'error'     -> fetch failed (blocked/timeout); payload null, error set
  outcome       text NOT NULL CHECK (outcome IN ('found', 'not_found', 'error')),

  payload       jsonb,                   -- NormalizedTracking when outcome='found', else null
  error         text,                    -- short technical note when outcome='error' (logs only)

  fetched_at    timestamptz NOT NULL,    -- when the WORKER fetched it (not when stored)
  updated_at    timestamptz NOT NULL DEFAULT now(),  -- when this row was last written on the server

  -- One cache row per (carrier, number): the worker upserts the latest result.
  UNIQUE (carrier, tracking_number)
);

CREATE INDEX remote_tracking_cache_lookup_idx
  ON remote_tracking_cache (carrier, tracking_number);

CREATE TRIGGER remote_tracking_cache_updated_at
  BEFORE UPDATE ON remote_tracking_cache
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

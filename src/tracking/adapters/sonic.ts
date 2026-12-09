import type { CarrierAdapter, NormalizedTracking, TrackingEvent, ShipmentStatus } from "./types.js";
import { bridgeEnabled, serveFromCache } from "./remote-adapter.js";

// Sonic / Trax Logistics (sonic.pk, Pakistan). Runs on Laravel. The tracking
// page issues a CSRF token (in a <meta name="csrf-token"> tag) bound to a
// session cookie; the POST to /tracking/track must send that token as `_token`
// plus the session cookies back. Same CSRF-handshake family as the APX adapter.
//
// Verified live (2026-12): plain nginx, NO Cloudflare/Akamai bot protection,
// HTTP 200 from a plain fetch, works from the server IP.
//
// Flow:
//   1. GET https://www.sonic.pk/tracking
//      → read XSRF-TOKEN + traxlogistics_session from Set-Cookie
//        (via headers.getSetCookie() — Node's fetch returns the two cookies as
//         separate entries there, verified; the single get("set-cookie") string
//         is less reliable for multiple cookies)
//      → read the CSRF token from <meta name="csrf-token" content="...">
//   2. POST https://www.sonic.pk/tracking/track
//      body (form-urlencoded): tracking_numbers=<no>&_token=<csrf>
//      headers: cookies + x-requested-with: XMLHttpRequest + referer
//
// Response (verified):
//   { "shipments": { "<subid>": { tracking_number, shipper, pickup, consignee,
//       tracking_history: [ { date_time, status }, ... ] } } }
//   tracking_history is newest-first. A not-found number returns
//   { "invalid": ["<no>"] } with NO shipments key → return null.

const BASE = "https://www.sonic.pk";
const TRACK_PAGE = `${BASE}/tracking`;
const TRACK_API = `${BASE}/tracking/track`;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

interface SonicHistory {
  date_time: string; // "2026-12-01 18:06:18" (Pakistan local, no timezone)
  status: string;    // "Shipment - Delivered"
}
interface SonicShipment {
  tracking_number?: string;
  shipper?: { name?: string };
  pickup?: { origin?: string };
  consignee?: { name?: string; destination?: string };
  tracking_history?: SonicHistory[];
}
interface SonicResponse {
  shipments?: Record<string, SonicShipment>;
  invalid?: string[];
}

interface Session {
  cookies: string;
  csrfToken: string;
}

async function getSession(): Promise<Session> {
  const res = await fetch(TRACK_PAGE, {
    headers: {
      "user-agent": UA,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
    },
  });
  if (!res.ok) throw new Error(`Sonic: failed to load tracking page (${res.status})`);

  // Node's fetch exposes multiple Set-Cookie headers via getSetCookie() (each
  // cookie a separate array entry) — more reliable than the merged
  // get("set-cookie") string. Verified live: two entries (XSRF-TOKEN,
  // traxlogistics_session).
  const setCookies: string[] =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  const joined = setCookies.join("\n");
  const xsrf = joined.match(/XSRF-TOKEN=([^;,\s]+)/)?.[1];
  const session = joined.match(/traxlogistics_session=([^;,\s]+)/)?.[1];
  if (!xsrf || !session) {
    throw new Error("Sonic: session cookies not found - page structure may have changed");
  }

  const html = await res.text();
  const csrfToken = html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
  if (!csrfToken) {
    throw new Error("Sonic: could not find CSRF token in page HTML - inspect the page source and adjust the regex");
  }

  return {
    cookies: `XSRF-TOKEN=${xsrf}; traxlogistics_session=${session}`,
    csrfToken,
  };
}

function mapStatus(statusText: string): ShipmentStatus {
  // Sonic prefixes statuses with "Shipment - " (e.g. "Shipment - Delivered").
  const t = statusText.toLowerCase();
  if (t.includes("out for delivery")) return "out_for_delivery";
  if (t.includes("delivered")) return "delivered";
  if (
    t.includes("in transit") ||
    t.includes("transit") ||
    t.includes("arrived") ||
    t.includes("departed") ||
    t.includes("picked") ||
    t.includes("rider") ||
    t.includes("on route") ||
    t.includes("dispatch") ||
    t.includes("received at") ||
    t.includes("facility") ||
    t.includes("hub")
  ) {
    return "in_transit";
  }
  if (t.includes("booked") || t.includes("created") || t.includes("information received") || t.includes("pending")) {
    return "info_received";
  }
  if (
    t.includes("returned") ||
    t.includes("undelivered") ||
    t.includes("failed") ||
    t.includes("exception") ||
    t.includes("held") ||
    t.includes("hold") ||
    t.includes("delay") ||
    t.includes("refused") ||
    t.includes("cancel") ||
    t.includes("attempt")
  ) {
    return "exception";
  }
  console.warn(`Sonic: unmapped status "${statusText}"`);
  return "unknown";
}

// "2026-12-01 18:06:18" (space-separated, Pakistan local, no timezone) →
// "2026-12-01T18:06:18" (local ISO, no Z/offset) — matching the other
// timezone-less adapters. Falls back to the raw string if it doesn't match.
function toLocalIso(raw: string): string {
  const s = (raw || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return s || new Date().toISOString();
  const [, y, mo, d, hh, mi, se] = m;
  return `${y}-${mo}-${d}T${hh}:${mi}:${se ?? "00"}`;
}

export const sonicAdapter: CarrierAdapter = {
  carrierName: "sonic",

  async track(trackingNumber: string): Promise<NormalizedTracking | null> {
    // Residential-worker bridge: Sonic is unreachable from the datacenter IP
    // (connection times out), so when the bridge is enabled serve the worker's
    // cached result. Bridge off -> original direct-fetch path below.
    if (bridgeEnabled()) {
      return serveFromCache("sonic", trackingNumber);
    }

    const session = await getSession();

    const body = new URLSearchParams({
      tracking_numbers: trackingNumber,
      _token: session.csrfToken,
    });

    const res = await fetch(TRACK_API, {
      method: "POST",
      headers: {
        accept: "*/*",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        cookie: session.cookies,
        origin: BASE,
        referer: TRACK_PAGE,
        "x-requested-with": "XMLHttpRequest",
        "user-agent": UA,
      },
      body: body.toString(),
    });
    if (!res.ok) throw new Error(`Sonic: tracking request failed (${res.status})`);

    const json = (await res.json()) as SonicResponse;

    // Not found: response is { "invalid": ["<no>"] } with no shipments.
    const shipments = json.shipments;
    if (!shipments || Object.keys(shipments).length === 0) return null;

    // `shipments` is keyed by an internal sub-id, not the full tracking number.
    // Prefer the entry whose tracking_number matches what we queried; fall back
    // to the first entry if the number isn't echoed back.
    const wanted = String(trackingNumber).trim();
    const values = Object.values(shipments);
    const shipment =
      values.find((s) => (s.tracking_number ?? "").trim() === wanted) ?? values[0] ?? null;

    const history = shipment?.tracking_history;
    if (!shipment || !Array.isArray(history) || history.length === 0) return null;

    // tracking_history is newest-first already (verified: Delivered at index 0).
    const origin = shipment.pickup?.origin?.trim() || null;
    const destination = shipment.consignee?.destination?.trim() || null;

    const events: TrackingEvent[] = history.map((h) => ({
      timestamp: toLocalIso(h.date_time ?? ""),
      // Sonic's history rows carry no per-event location; surface the shipment's
      // origin/destination is not meaningful per-row, so leave location null
      // rather than mislabel every scan with the same city.
      location: null,
      description: (h.status ?? "").replace(/^shipment\s*-\s*/i, "").trim() || "Shipment update",
    }));

    const latestStatus = (history[0]?.status ?? "").replace(/^shipment\s*-\s*/i, "").trim();

    return {
      carrier: "sonic",
      trackingNumber: shipment.tracking_number || wanted,
      status: mapStatus(history[0]?.status ?? ""),
      statusText: latestStatus || "No status available",
      estimatedDelivery: null, // Sonic gives no structured ETA
      events,
      raw: {
        tracking_number: shipment.tracking_number,
        shipper: shipment.shipper,
        pickup: shipment.pickup,
        consignee: shipment.consignee,
        origin,
        destination,
        tracking_history: history,
      },
      fetchedAt: new Date().toISOString(),
    };
  },
};

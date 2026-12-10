import type { CarrierAdapter, NormalizedTracking, TrackingEvent, ShipmentStatus } from "./types.js";

// FMX (fmx.ltd, Pakistan). A WordPress site whose public tracking page
// (https://www.fmx.ltd/tracking/) fetches its data from the standard WP AJAX
// endpoint:
//   POST https://www.fmx.ltd/wp-admin/admin-ajax.php
//   body (form-urlencoded): action=track_fmx_shipment&mqrCode=<number>
// Returns clean JSON (shipment + history). This is the plain JSON-API family
// (like TCS/EMX) — NO bot protection, NO cookies required, NO CSRF handshake,
// HTTP 200 from a plain fetch.
//
// Two quirks proven against the sample response, both handled below:
//
// 1. CRITICAL ordering: FMX's `history[]` is OLDEST-FIRST (Booked → Dispatched
//    → Inward → Delivered), the OPPOSITE of the other adapters. The contract
//    wants newest-first, so we REVERSE it. (Most adapters keep the carrier's
//    order; this one must not.)
//
// 2. The authoritative current status is the top-level `shipment.Status`
//    ("Delivered"), which is cleaner than the newest history row's text
//    ("Delivered at ISB City "). We use shipment.Status for the headline
//    status/statusText and the history rows for the event timeline.
//
// Not-found: a bad MQR returns success:false (or no `shipment`). We also require
// the returned MQR Code to match what we queried, so a mismatched/empty payload
// can't be served as this shipment's.

const ENDPOINT = "https://www.fmx.ltd/wp-admin/admin-ajax.php";
const TRACK_PAGE = "https://www.fmx.ltd/tracking/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

// ── FMX response shapes (only the fields we use) ────────────────────────────
interface FmxHistoryRow {
  "MQR Code"?: number | string;
  "Location"?: string;
  "Location Name"?: string;
  "City Name"?: string;
  "Status"?: string;
  "Date"?: string; // "2026-12-01T20:35:57.963" (Pakistan local, no timezone)
}
interface FmxShipment {
  "MQR Code"?: number | string;
  "Consignment Serial"?: string;
  "Consignment Folio"?: string;
  "Status"?: string; // "Delivered"
  "Status Date"?: string;
  "Booking Date/Time"?: string;
  "Origin City"?: string;
  "Destination City"?: string;
  "Delivery Location"?: string;
}
interface FmxResponse {
  success?: boolean;
  shipment?: FmxShipment | null;
  history?: FmxHistoryRow[] | null;
}

function mapStatus(statusText: string): ShipmentStatus {
  // Normalize hyphens/underscores to spaces so hyphenated status labels (e.g.
  // "Out-for-Delivery", "In-transit") match the space-separated checks below.
  const t = (statusText || "").toLowerCase().replace(/[-_]+/g, " ");
  if (t.includes("out for delivery")) return "out_for_delivery";
  if (t.includes("delivered")) return "delivered";
  if (
    t.includes("dispatched") ||
    t.includes("dispatch") ||
    t.includes("in transit") ||
    t.includes("transit") ||
    t.includes("inward") ||
    t.includes("arrived") ||
    t.includes("departed") ||
    t.includes("received at") ||
    t.includes("forwarded") ||
    t.includes("on route") ||
    t.includes("facility") ||
    t.includes("hub") ||
    t.includes("picked")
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
  console.warn(`FMX: unmapped status "${statusText}"`);
  return "unknown";
}

// "2026-12-01T20:35:57.963" (ISO-like, Pakistan local, NO timezone) →
// "2026-12-01T20:35:57" (local ISO without millis/Z/offset) — matching the
// other timezone-less adapters. Falls back to the raw string if unparsable.
function toLocalIso(raw: string): string {
  const s = (raw || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (!m) return s || new Date().toISOString();
  const [, y, mo, d, hh, mi, se] = m;
  return `${y}-${mo}-${d}T${hh}:${mi}:${se ?? "00"}`;
}

function clean(s: unknown): string | null {
  const t = typeof s === "string" ? s.trim() : "";
  return t || null;
}

export const fmxAdapter: CarrierAdapter = {
  carrierName: "fmx",

  async track(trackingNumber: string): Promise<NormalizedTracking | null> {
    const wanted = String(trackingNumber).trim();

    const body = new URLSearchParams({
      action: "track_fmx_shipment",
      mqrCode: wanted,
    });

    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        accept: "*/*",
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "user-agent": UA,
        referer: TRACK_PAGE,
        "x-requested-with": "XMLHttpRequest",
      },
      body: body.toString(),
    });
    if (!res.ok) throw new Error(`FMX: request failed (${res.status})`);

    const json = (await res.json()) as FmxResponse;

    // Not found: success !== true, or no shipment object.
    if (json.success !== true || !json.shipment) return null;
    const shipment = json.shipment;

    // Match guard: the returned MQR Code must equal the queried number, so a
    // mismatched/residual payload can't be shown as this shipment's. MQR Code
    // comes back as a number, so compare as strings.
    const returnedMqr = String(shipment["MQR Code"] ?? "").trim();
    if (returnedMqr && returnedMqr !== wanted) return null;

    const rawHistory = Array.isArray(json.history) ? json.history : [];
    if (rawHistory.length === 0) return null;

    // CRITICAL: history is OLDEST-FIRST; reverse to newest-first for the contract.
    const ordered = [...rawHistory].reverse();

    const events: TrackingEvent[] = ordered.map((h) => ({
      timestamp: toLocalIso(h["Date"] ?? ""),
      // Prefer the compact "City Name" (e.g. "Islamabad"); fall back to the
      // fuller "Location Name" / "Location".
      location: clean(h["City Name"]) ?? clean(h["Location Name"]) ?? clean(h["Location"]),
      description: clean(h["Status"]) ?? "Shipment update",
    }));

    // Authoritative current status is the top-level shipment.Status ("Delivered"),
    // cleaner than the newest history row text; fall back to the newest row.
    const headlineStatus = clean(shipment["Status"]) ?? clean(ordered[0]?.["Status"]) ?? "";

    return {
      carrier: "fmx",
      trackingNumber: returnedMqr || wanted,
      status: mapStatus(headlineStatus),
      statusText: headlineStatus || "No status available",
      estimatedDelivery: null, // FMX provides no structured future ETA
      events,
      raw: json,
      fetchedAt: new Date().toISOString(),
    };
  },
};

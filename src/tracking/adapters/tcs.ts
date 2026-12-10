import type { CarrierAdapter, NormalizedTracking, TrackingEvent, ShipmentStatus } from "./types.js";

// TCS Express (tcsexpress.com, Pakistan). The public tracking page
// (https://www.tcsexpress.com/track/<no>) is an SPA that fetches its data from
// an internal JSON "bridge" endpoint:
//   POST https://www.tcsexpress.com/apibridge
//   body: {"body":{"url":"trackapinew","type":"GET","headers":{},"payload":{},
//          "param":"consignee=<number>"}}
// Returns JSON (shipmentinfo / deliveryinfo / checkpoints). This is the plain
// JSON-API family (like EMX) — verified live (2026-12): NO bot protection, NO
// cookies required, HTTP 200 from a plain fetch, works from the server IP.
//
// Two quirks proven against the live API, both handled below:
//
// 1. The `headers` object in the sample curl is the tracking number split into
//    indexed single chars ({"0":"4","1":"7",...}). Testing showed it is IGNORED
//    — the `param=consignee=<number>` string is what actually drives the lookup
//    — so we send an empty headers object and just the param.
//
// 2. CRITICAL not-found / wrong-shipment trap: `consignee=` matches on the
//    REFERENCE number too, not only the consignment number, and the API returns
//    `isSuccess:true` with a LIST of shipments even for a bogus query. Verified:
//    querying "0000000000" returned 19 UNRELATED shipments (matched via their
//    reference field) and 123 mixed checkpoints — none with
//    consignmentno="0000000000". So we must select ONLY the records whose
//    `consignmentno` EXACTLY equals the queried number, and return null if none
//    match. Otherwise we'd show a customer someone else's parcel.

const ENDPOINT = "https://www.tcsexpress.com/apibridge";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

// ── TCS response shapes (only the fields we use) ────────────────────────────
interface TcsShipmentInfo {
  consignmentno: string;
  bookingdate?: string;
  shipper?: string;
  consignee?: string;
  origin?: string;
  destination?: string;
  referenceno?: string;
}
interface TcsDeliveryInfo {
  consignmentno: string;
  station?: string;
  datetime?: string;
  recievedby?: string | null;
  status?: string;
  code?: string;
}
interface TcsCheckpoint {
  consignmentno: string;
  datetime?: string;
  recievedby?: string | null; // for transit scans this is often the city; for delivery, the signer
  status?: string;
}
interface TcsResponse {
  isSuccess?: boolean;
  responseData?: {
    shipmentinfo?: TcsShipmentInfo[] | null;
    deliveryinfo?: TcsDeliveryInfo[] | null;
    checkpoints?: TcsCheckpoint[] | null;
    shipmentsummary?: string;
  };
  message?: string;
}

function mapStatus(statusText: string, code?: string): ShipmentStatus {
  const c = (code || "").toUpperCase();
  // Normalize hyphens/underscores to spaces so hyphenated status labels (e.g.
  // "Out-for-Delivery", "In-transit") match the space-separated checks below.
  const t = (statusText || "").toLowerCase().replace(/[-_]+/g, " ");
  // deliveryinfo code "OK" + "Delivered" is the strongest delivered signal.
  if (c === "OK" || (t.includes("deliver") && !t.includes("out for delivery"))) {
    return "delivered";
  }
  if (t.includes("out for delivery")) return "out_for_delivery";
  if (
    t.includes("arrived") ||
    t.includes("departed") ||
    t.includes("facility") ||
    t.includes("transit") ||
    t.includes("hub") ||
    t.includes("received at") ||
    t.includes("forwarded") ||
    t.includes("on route") ||
    t.includes("picked")
  ) {
    return "in_transit";
  }
  if (t.includes("booked") || t.includes("shipment created") || t.includes("information received") || t.includes("pending")) {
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
    t.includes("mis-route") ||
    t.includes("misroute")
  ) {
    return "exception";
  }
  console.warn(`TCS: unmapped status "${statusText}" (code ${code ?? ""})`);
  return "unknown";
}

// Parse "Tuesday Dec 01, 2026 12:33" or "Tuesday Dec 1, 2026 07:41"
// (weekday Mon DD, YYYY HH:mm, Pakistan local, day may be 1 or 2 digits) into a
// local ISO string WITHOUT a Z/offset — matching the other timezone-less
// adapters (DPD/APX/SkyNet/EMX/M&P). Falls back to the raw string if unparsable.
function toLocalIso(raw: string): string {
  const s = (raw || "").trim();
  // Optional weekday word, then "Mon DD, YYYY HH:mm".
  const m = /(?:[A-Za-z]+\s+)?([A-Za-z]{3,})\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})/.exec(s);
  if (!m) return s || new Date().toISOString();
  const monRaw = m[1], dd = m[2], yyyy = m[3], hh = m[4], min = m[5];
  if (!monRaw || !dd || !yyyy || !hh || !min) return s || new Date().toISOString();
  const mon = MONTHS[monRaw.slice(0, 3).toLowerCase()];
  if (!mon) return s;
  return `${yyyy}-${mon}-${dd.padStart(2, "0")}T${hh.padStart(2, "0")}:${min}:00`;
}

export const tcsAdapter: CarrierAdapter = {
  carrierName: "tcs",

  async track(trackingNumber: string): Promise<NormalizedTracking | null> {
    const body = {
      body: {
        url: "trackapinew",
        type: "GET",
        headers: {},
        payload: {},
        param: `consignee=${trackingNumber}`,
      },
    };

    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        accept: "application/json, text/plain, */*",
        "accept-language": "en-US,en;q=0.9",
        "user-agent": UA,
        referer: `https://www.tcsexpress.com/track/${encodeURIComponent(trackingNumber)}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`TCS: request failed (${res.status})`);

    const json = (await res.json()) as TcsResponse;
    const rd = json.responseData;
    if (!json.isSuccess || !rd) return null;

    // EXACT-match guard (see header note): keep only records whose consignmentno
    // equals the queried number, so reference-number collisions / multi-result
    // responses can't leak another customer's shipment in.
    const wanted = String(trackingNumber).trim();
    const shipmentInfo = (rd.shipmentinfo ?? []).find((s) => s.consignmentno === wanted) ?? null;
    const deliveryInfo = (rd.deliveryinfo ?? []).find((d) => d.consignmentno === wanted) ?? null;
    const checkpoints = (rd.checkpoints ?? []).filter((c) => c.consignmentno === wanted);

    // Not found: no checkpoint for this exact consignment number. (A real
    // shipment always has at least one checkpoint; a bogus/reference-only query
    // yields none that match.)
    if (checkpoints.length === 0) return null;

    // Checkpoints come newest-first already (verified live: Delivered at index
    // 0). Keep that order — matches the contract. The checkpoint `recievedby`
    // doubles as the location for transit scans (e.g. "PESHAWAR") but is the
    // signer's name on the final delivery scan, so we only surface it as a
    // location when it isn't the delivery signer.
    const signer = deliveryInfo?.recievedby?.trim() || null;
    const events: TrackingEvent[] = checkpoints.map((c) => {
      const by = c.recievedby?.trim() || null;
      const isSigner = !!signer && by === signer;
      return {
        timestamp: toLocalIso(c.datetime ?? ""),
        location: isSigner ? deliveryInfo?.station?.trim() || null : by,
        description: (c.status ?? "").trim() || "Shipment update",
      };
    });

    // Latest status: prefer the explicit deliveryinfo (has status + code),
    // otherwise the newest checkpoint.
    const latestStatusText = (deliveryInfo?.status ?? checkpoints[0]?.status ?? "").trim();
    const latestCode = deliveryInfo?.code;

    const estimatedDelivery = null; // TCS gives no structured ETA

    return {
      carrier: "tcs",
      trackingNumber: shipmentInfo?.consignmentno || wanted,
      status: mapStatus(latestStatusText, latestCode),
      statusText: latestStatusText || "No status available",
      estimatedDelivery,
      events,
      raw: {
        shipmentinfo: shipmentInfo,
        deliveryinfo: deliveryInfo,
        checkpoints,
        shipmentsummary: rd.shipmentsummary ?? null,
      },
      fetchedAt: new Date().toISOString(),
    };
  },
};

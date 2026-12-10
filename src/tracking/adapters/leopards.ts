import type { CarrierAdapter, NormalizedTracking, TrackingEvent, ShipmentStatus } from "./types.js";

// Leopards Courier (pk.leopardscourier.com, Pakistan). Laravel app. The public
// tracking flow is a THREE-step, session-backed sequence (the tracking number
// never appears in the final page's URL — the data is stashed in the Laravel
// session by an AJAX call, then a second page renders it from that session):
//
//   1. GET  /tracking
//        → issues the session cookies (XSRF-TOKEN + leopards_official_session)
//          and embeds a CSRF token in the page JS (`_token: '<token>'`).
//   2. GET  /shipment_tracking-new?cn_number=<CN>&_token=<token>   (same cookies)
//        → returns {"success":true} and SAVES the shipment data into the session.
//   3. GET  /shipment_tracking_view                               (same cookies)
//        → returns the HTML page rendered FROM the session, containing
//          "Consignment No. : <CN>" and the .tracking-item event rows.
//
// Verified live (2026-12): plain nginx, NO Cloudflare/Akamai, HTTP 200 from a
// plain fetch.
//
// CRITICAL — one FRESH session PER lookup. The data lives in the session, so a
// reused session leaks the PREVIOUS lookup's data: verified live that querying a
// bogus CN in a cookie jar that had just done a real lookup rendered the real
// lookup's event. A truly fresh session with a bogus CN renders NO
// "Consignment No." header and ZERO event rows. So each track() call starts a
// brand-new cookie jar, and we additionally require the rendered CN to match the
// queried one before trusting the data.
//
// Event rows: <div class="tracking-item"> with
//   <div class="tracking-date">05 February, 2026 <span>(01:11)</span></div>
//   <div class="tracking-content">Shipment Dispatched from LAHORE to SAHIWAL</div>
// Rendered newest-first (verified: the dispatch on 05 Feb is above the pickup on
// 04 Feb). There's no per-event location field — the location is embedded in the
// description text ("...from LAHORE to SAHIWAL"), so location stays null.

const BASE = "https://pk.leopardscourier.com";
const TRACK_PAGE = `${BASE}/tracking`;
const AJAX_URL = `${BASE}/shipment_tracking-new`;
const VIEW_URL = `${BASE}/shipment_tracking_view`;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const MONTHS: Record<string, string> = {
  january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
  jan: "01", feb: "02", mar: "03", apr: "04", jun: "06", jul: "07", aug: "08",
  sep: "09", sept: "09", oct: "10", nov: "11", dec: "12",
};

function mapStatus(statusText: string): ShipmentStatus {
  // Normalize hyphens/underscores to spaces so hyphenated status labels (e.g.
  // "Out-for-Delivery", "In-transit") match the space-separated checks below.
  const t = statusText.toLowerCase().replace(/[-_]+/g, " ");
  if (t.includes("out for delivery")) return "out_for_delivery";
  if (t.includes("delivered")) return "delivered";
  if (
    t.includes("dispatched") ||
    t.includes("in transit") ||
    t.includes("transit") ||
    t.includes("arrived") ||
    t.includes("departed") ||
    t.includes("picked") ||
    t.includes("received at") ||
    t.includes("forwarded") ||
    t.includes("on route") ||
    t.includes("facility") ||
    t.includes("hub") ||
    t.includes("origin")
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
    t.includes("attempt") ||
    t.includes("unknown status")
  ) {
    return "exception";
  }
  console.warn(`Leopards: unmapped status "${statusText}"`);
  return "unknown";
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

// "05 February, 2026 (01:11)" → "2026-02-05T01:11:00" (Pakistan local, no TZ).
// The date and time arrive split (date in .tracking-date text, time in its
// <span>), so this takes the already-combined "DD Month, YYYY HH:mm" string.
function toLocalIso(dateRaw: string, timeRaw: string): string {
  const d = stripTags(dateRaw);
  const t = (timeRaw || "").replace(/[()]/g, "").trim(); // "01:11"
  const m = /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/.exec(d);
  if (!m) return d || new Date().toISOString();
  const dd = m[1], monRaw = m[2], yyyy = m[3];
  if (!dd || !monRaw || !yyyy) return d;
  const mon = MONTHS[monRaw.toLowerCase()];
  if (!mon) return d;
  const tm = /^(\d{1,2}):(\d{2})/.exec(t);
  const hh = tm?.[1] ? tm[1].padStart(2, "0") : "00";
  const mi = tm?.[2] ?? "00";
  return `${yyyy}-${mon}-${dd.padStart(2, "0")}T${hh}:${mi}:00`;
}

interface LeopardsEvent {
  dateRaw: string;
  timeRaw: string;
  content: string;
}

// Extract each tracking-item's date/time/content. The time sits in a <span>
// INSIDE .tracking-date, so we capture the raw date block then split the span
// out. Only rows with non-empty content are kept (the page has empty template
// rows).
function parseEvents(html: string): LeopardsEvent[] {
  const events: LeopardsEvent[] = [];
  const re =
    /class="tracking-date">([\s\S]*?)<\/div>\s*<div class="tracking-content">([\s\S]*?)<\/div>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const dateBlock = m[1] ?? "";
    const content = stripTags(m[2] ?? "");
    if (!content) continue;
    const spanM = /<span>([\s\S]*?)<\/span>/i.exec(dateBlock);
    const timeRaw = spanM?.[1] ? stripTags(spanM[1]) : "";
    const dateRaw = stripTags(dateBlock.replace(/<span>[\s\S]*?<\/span>/i, ""));
    events.push({ dateRaw, timeRaw, content });
  }
  return events;
}

function renderedConsignmentNo(html: string): string | null {
  const m = /Consignment No\.\s*:\s*([A-Za-z0-9]+)/.exec(stripTags(html).slice(0, 4000));
  // also try against raw (the label is inside a styled <td>)
  const m2 = /Consignment No\.\s*:\s*([A-Za-z0-9]+)/.exec(html);
  return (m?.[1] ?? m2?.[1]) || null;
}

async function cookieHeaderFrom(res: Response, prev = ""): Promise<string> {
  const setCookies: string[] =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  const jar = new Map<string, string>();
  // seed with previous cookies
  for (const pair of prev.split(";")) {
    const [k, ...v] = pair.trim().split("=");
    if (k && v.length) jar.set(k, v.join("="));
  }
  for (const sc of setCookies) {
    const first = sc.split(";")[0]?.trim() ?? "";
    const [k, ...v] = first.split("=");
    if (k && v.length) jar.set(k, v.join("="));
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export const leopardsAdapter: CarrierAdapter = {
  carrierName: "leopards",

  async track(trackingNumber: string): Promise<NormalizedTracking | null> {
    const wanted = String(trackingNumber).trim();

    // Step 1: fresh session + CSRF token. ALWAYS a new jar per lookup (session
    // leaks between tracking numbers — see header note).
    const r1 = await fetch(TRACK_PAGE, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
    });
    if (!r1.ok) throw new Error(`Leopards: failed to load tracking page (${r1.status})`);
    let cookies = await cookieHeaderFrom(r1);
    const formHtml = await r1.text();
    // Token is exposed in the page JS as `_token: '<token>'`.
    const token =
      formHtml.match(/_token['"]?\s*[:=]\s*['"]([A-Za-z0-9]{20,})['"]/)?.[1] ??
      formHtml.match(/name="_token"\s+value="([A-Za-z0-9]{20,})"/)?.[1] ??
      formHtml.match(/<meta name="csrf-token" content="([A-Za-z0-9]{20,})"/)?.[1] ??
      "";

    // Step 2: AJAX that populates the session with this CN's data.
    const q = new URLSearchParams({ cn_number: wanted });
    if (token) q.set("_token", token);
    const r2 = await fetch(`${AJAX_URL}?${q.toString()}`, {
      headers: {
        "user-agent": UA,
        accept: "application/json, text/javascript, */*; q=0.01",
        "x-requested-with": "XMLHttpRequest",
        referer: TRACK_PAGE,
        cookie: cookies,
      },
    });
    if (!r2.ok) throw new Error(`Leopards: tracking lookup failed (${r2.status})`);
    cookies = await cookieHeaderFrom(r2, cookies);
    // Response is {"success":true/false}. A false here is a clean not-found.
    let ajax: { success?: boolean } = {};
    try {
      ajax = (await r2.json()) as { success?: boolean };
    } catch {
      ajax = {};
    }
    if (ajax.success === false) return null;

    // Step 3: render the session into HTML and parse it.
    const r3 = await fetch(VIEW_URL, {
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        referer: TRACK_PAGE,
        cookie: cookies,
      },
    });
    if (!r3.ok) throw new Error(`Leopards: view render failed (${r3.status})`);
    const viewHtml = await r3.text();

    // Not-found guard (see header note): a fresh session with an unknown CN
    // renders no "Consignment No." header and zero event rows. We also require
    // the rendered CN to MATCH what we asked for, so any residual/mismatched
    // session data can't be served as this shipment's.
    const renderedCn = renderedConsignmentNo(viewHtml);
    const events = parseEvents(viewHtml);
    if (
      events.length === 0 ||
      !renderedCn ||
      renderedCn.toUpperCase() !== wanted.toUpperCase()
    ) {
      return null;
    }

    // Rendered newest-first; keep that order.
    const trackingEvents: TrackingEvent[] = events.map((e) => ({
      timestamp: toLocalIso(e.dateRaw, e.timeRaw),
      location: null, // no structured per-event location; it's inside the text
      description: e.content,
    }));

    const latest = trackingEvents[0];
    const latestStatus = latest?.description ?? "";

    return {
      carrier: "leopards",
      trackingNumber: renderedCn || wanted,
      status: mapStatus(latestStatus),
      statusText: latestStatus || "No status available",
      estimatedDelivery: null, // Leopards gives no structured ETA
      events: trackingEvents,
      raw: { consignmentNo: renderedCn, events },
      fetchedAt: new Date().toISOString(),
    };
  },
};

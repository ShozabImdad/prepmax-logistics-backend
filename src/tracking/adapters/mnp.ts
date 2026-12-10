import type { CarrierAdapter, NormalizedTracking, TrackingEvent, ShipmentStatus } from "./types.js";

// M&P / Mulphi Logistics (mulphilog.com, Pakistan). The tracking result is
// SERVER-RENDERED HTML — a plain GET to
//   https://www.mulphilog.com/tracking/<consignmentNumber>
// returns the full page with the event timeline already in the markup (no JS,
// no XHR, no GraphQL). Confirmed live (2026-12): plain nginx/Laravel, HTTP 200,
// NO Cloudflare/Akamai bot protection, so this is the simple plain-HTTP family
// (like SkyNet/EMX) — no browser needed.
//
// The number is in the URL PATH, so unlike APX we do NOT need the Laravel CSRF
// handshake: the GET works directly. The response DOES set XSRF-TOKEN +
// mulphilog_session cookies, but they are not required to read this page.
//
// Each event is an <div class="order-track-step ..."> block:
//   <div class="order-track-step last">                        ← newest (first)
//     <div class="order-track-text order-track-text-left">
//       <span class="... last-date">23 Nov 2026 <br> 01:42 pm</span>
//     </div>
//     ...
//     <div class="order-track-text order-track-text-right">
//       <p class="order-track-text-stat status">Delivered</p>
//       <p class="order-track-text-stat location">MULTAN</p>
//       <p class="order-track-text-stat status-message">The shipment ...</p>
//     </div>
//   </div>
//
// There is no cheerio in this repo (SkyNet/EMX parse with string/regex), so we
// keep that convention and parse the stable order-track-step blocks directly.
//
// Not-found: for an unknown number the .order-track container instead holds
// "No tracking record found with the provided consignment number." and ZERO
// order-track-step blocks (verified live with a bogus number) → return null.

const ORIGIN = "https://www.mulphilog.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

function mapStatus(statusText: string): ShipmentStatus {
  // Normalize hyphens/underscores to spaces — M&P sends "Out-for-Delivery",
  // "In-transit". (The explicit hyphen checks below still work either way.)
  const t = statusText.toLowerCase().replace(/[-_]+/g, " ");
  // "Out-for-Delivery" must be checked before plain "delivered".
  if (t.includes("out-for-delivery") || t.includes("out for delivery")) return "out_for_delivery";
  if (t.includes("delivered") || t.includes("received by")) return "delivered";
  if (
    t.includes("in-transit") ||
    t.includes("in transit") ||
    t.includes("transit") ||
    t.includes("arrived") ||
    t.includes("departed") ||
    t.includes("ops facility") ||
    t.includes("operations") ||
    t.includes("facility") ||
    t.includes("hub") ||
    t.includes("dispatched") ||
    t.includes("on its way") ||
    t.includes("received at") ||
    t.includes("forwarded")
  ) {
    return "in_transit";
  }
  if (t.includes("booked") || t.includes("order has been placed") || t.includes("information received")) {
    return "info_received";
  }
  if (
    t.includes("returned") ||
    t.includes("undelivered") ||
    t.includes("failed") ||
    t.includes("exception") ||
    t.includes("held") ||
    t.includes("on hold") ||
    t.includes("delay") ||
    t.includes("refused") ||
    t.includes("cancel")
  ) {
    return "exception";
  }
  console.warn(`M&P: unmapped status "${statusText}"`);
  return "unknown";
}

// Strip HTML tags, decode the handful of entities M&P emits, collapse space.
function text(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

// Parse "23 Nov 2026 01:42 pm" (M&P local, no timezone) into a local ISO
// string WITHOUT a Z/offset — matching how the other timezone-less adapters
// (DPD/APX/SkyNet/EMX/Pakistan Post) represent local wall-clock times. Also
// returns a sortable epoch (treating the wall-clock as UTC) so we can order
// events deterministically. Falls back to the raw string if it can't parse.
function parseDate(raw: string): { iso: string; sort: number } {
  const m = /(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap]m)?/i.exec(raw);
  if (!m) return { iso: raw, sort: 0 };
  const dd = m[1], monRaw = m[2], yyyy = m[3], hhRaw = m[4], min = m[5], ap = m[6];
  if (!dd || !monRaw || !yyyy || !hhRaw || !min) return { iso: raw, sort: 0 };
  const mon = MONTHS[monRaw.slice(0, 3).toLowerCase()];
  if (!mon) return { iso: raw, sort: 0 };
  let hh = Number(hhRaw);
  if (ap) {
    const upper = ap.toUpperCase();
    if (upper === "PM" && hh !== 12) hh += 12;
    if (upper === "AM" && hh === 12) hh = 0;
  }
  const iso = `${yyyy}-${mon}-${dd.padStart(2, "0")}T${String(hh).padStart(2, "0")}:${min}:00`;
  const sort = Date.parse(`${iso}Z`);
  return { iso, sort: isNaN(sort) ? 0 : sort };
}

// Pull the first readonly <input value="..."> that follows a given <label> text,
// for the best-effort header fields (From/To/Booking Date). Returns null if the
// label is missing or the value is empty — M&P leaves several of these blank.
function headerValue(html: string, label: string): string | null {
  const re = new RegExp(
    `<label[^>]*>\\s*${label}\\s*</label>\\s*<input[^>]*\\bvalue="([^"]*)"`,
    "i",
  );
  const m = re.exec(html);
  const v = m?.[1]?.trim();
  return v ? text(v) : null;
}

interface ParsedStep {
  dateRaw: string;
  status: string;
  location: string | null;
  message: string;
}

// Extract every order-track-step block and its fields. Block boundaries: each
// starts at `class="order-track-step` and runs to the next one (or end of the
// .order-track container).
function parseSteps(html: string): ParsedStep[] {
  const container = extractContainer(html);
  if (!container) return [];
  const steps: ParsedStep[] = [];
  // Split on the step class; the first chunk is pre-first-step and discarded.
  const parts = container.split(/class="order-track-step\b/);
  for (let i = 1; i < parts.length; i++) {
    const block = parts[i];
    if (!block) continue;
    const dateM = /class="[^"]*\blast-date[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
    const statusM = /class="[^"]*\bstatus\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const locM = /class="[^"]*\blocation\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const msgM = /class="[^"]*\bstatus-message\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const status = statusM?.[1] ? text(statusM[1]) : "";
    if (!status) continue; // a block with no status line isn't a real event
    steps.push({
      dateRaw: dateM?.[1] ? text(dateM[1]) : "",
      status,
      location: locM?.[1] ? text(locM[1]) || null : null,
      message: msgM?.[1] ? text(msgM[1]) : "",
    });
  }
  return steps;
}

// Isolate the <div class="order-track"> ... </div> region by brace-less tag
// depth counting on <div>, so stray "order-track-step" strings elsewhere in the
// page (scripts/styles) can't leak in.
function extractContainer(html: string): string | null {
  const start = html.search(/<div[^>]*\bclass="[^"]*\border-track\b[^"]*"/i);
  if (start === -1) return null;
  // Walk <div>/</div> from the container's opening tag to its match.
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 0;
  let m: RegExpExecArray | null;
  let end = -1;
  while ((m = tagRe.exec(html))) {
    if (m[0].startsWith("</")) {
      depth--;
      if (depth === 0) { end = m.index + m[0].length; break; }
    } else {
      depth++;
    }
  }
  return end === -1 ? html.slice(start) : html.slice(start, end);
}

export const mnpAdapter: CarrierAdapter = {
  carrierName: "mnp",

  async track(trackingNumber: string): Promise<NormalizedTracking | null> {
    const url = `${ORIGIN}/tracking/${encodeURIComponent(trackingNumber)}`;
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) throw new Error(`M&P: request failed (${res.status})`);
    const html = await res.text();

    const steps = parseSteps(html);
    // No events = not found (the container shows "No tracking record found ...").
    if (steps.length === 0) return null;

    // IMPORTANT ordering decision: M&P renders the steps newest-first in the
    // DOM (verified live — "Delivered" is the first block, marked with the
    // `order-track-step last` class; "Booked" is the last block), and that DOM
    // order is the trustworthy chronology. We do NOT sort by the parsed
    // timestamps, because M&P's own displayed dates are unreliable: a real
    // sample had the "Booked" row dated 24 Nov while the "Delivered" row above
    // it was dated 23 Nov. Sorting by date would have floated "Booked" to the
    // top and reported a delivered parcel as merely "Booked". So we keep the DOM
    // order as-is (newest-first) and treat the first block as the latest status,
    // exactly like the SkyNet adapter. The parsed ISO timestamp is still surfaced
    // per event for display, just not used to reorder.
    const events: TrackingEvent[] = steps.map((s) => {
      const { iso } = parseDate(s.dateRaw);
      const description = [s.status, s.message]
        .map((x) => x.trim())
        .filter(Boolean)
        // De-dupe when status and message are identical.
        .filter((x, i, arr) => arr.indexOf(x) === i)
        .join(" - ");
      return {
        timestamp: iso,
        location: s.location,
        description: description || s.status || "Shipment update",
      };
    });

    const latestStatus = steps[0]?.status ?? "";

    return {
      carrier: "mnp",
      trackingNumber,
      status: mapStatus(latestStatus),
      statusText: latestStatus || "No status available",
      estimatedDelivery: null, // M&P gives no structured ETA
      events,
      raw: {
        bookingDate: headerValue(html, "Booking Date"),
        from: headerValue(html, "From"),
        to: headerValue(html, "To"),
        steps,
      },
      fetchedAt: new Date().toISOString(),
    };
  },
};

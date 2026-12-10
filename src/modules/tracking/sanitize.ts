// Carrier-brand redaction for the PUBLIC tracking view.
//
// Prep Max re-brands third-party carriers (DPD, DHL, UPS, FedEx, APX/SmartCargo,
// SkyNet, and the Pakistan domestic carriers M&P, TCS, Sonic/Trax, Leopards,
// FMX, Pakistan Post, plus EMX) under its own name. Customers must never see
// which real carrier is behind a shipment, so before any event
// location/description is returned by the public tracking endpoint we strip
// carrier brand names out. The customer only ever sees that Prep Max is
// handling their shipment.
//
// The carriers' own APIs put their brand into the `eventLocation` field (e.g.
// DPD returns "DPD" as the location) and occasionally into free-text
// descriptions ("your DPD driver ..."). We handle both.
//
// IMPORTANT: every carrier that has an adapter in src/tracking/adapters MUST
// have its brand terms (and internal registry key) listed here. When a new
// carrier adapter is added, add its brand names to this list too, or the brand
// can leak into the customer-facing event text.

// All brand names + internal registry keys/aliases we might encounter, matched
// case-insensitively as whole words. Longer/multi-word names first so they are
// replaced before their shorter substrings.
const CARRIER_TERMS = [
  // International carriers.
  "smartcargo-apx",
  "smart cargo",
  "smartcargo",
  "sky net",
  "skynet",
  "snwwe",
  "fedex",
  "fed ex",
  "dpd",
  "dhl",
  "ups",
  "apx",
  "emirates post",
  "emx",
  // Pakistan domestic carriers (registry keys + brand variants).
  "mulphi logistics",
  "mulphilog",
  "mulphi",
  "m & p",
  "m and p",
  "m&p",
  "mandp",
  "mnp",
  "trax logistics",
  "traxlogistics",
  "trax",
  "sonic",
  "leopards courier",
  "leopards",
  "leopard",
  "tcs express",
  "tcs",
  "fmx",
  // Pakistan Post brand variants (registry key `pakpost`).
  "pakistan post",
  "pak post",
  "pakpost",
];

// A whole-word matcher for one term. \b doesn't play well with the hyphen in
// "smartcargo-apx", so we bound on non-alphanumeric (or string edges) instead.
function termRegex(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])(${escaped})(?=[^a-z0-9]|$)`, "gi");
}

const MATCHERS = CARRIER_TERMS.map(termRegex);

/**
 * True when the whole string is essentially just a carrier brand (possibly with
 * punctuation/whitespace) — e.g. "DPD", "DHL Express". Such a location carries
 * no useful info for the customer once the brand is removed, so callers drop it.
 */
export function isCarrierOnly(value: string | null | undefined): boolean {
  if (!value) return false;
  let stripped = value;
  for (const re of MATCHERS) stripped = stripped.replace(re, "$1");
  // Remove common brand suffixes that are meaningless on their own.
  stripped = stripped.replace(/\b(express|ground|depot|hub|courier|logistics)\b/gi, "");
  return stripped.replace(/[^a-z0-9]/gi, "").length === 0;
}

/**
 * Remove carrier brand mentions from free text, collapsing the whitespace/commas
 * left behind. Returns null when nothing meaningful remains.
 */
export function redactCarrier(value: string | null | undefined): string | null {
  if (!value) return value ?? null;
  if (isCarrierOnly(value)) return null;
  let out = value;
  for (const re of MATCHERS) out = out.replace(re, "$1");
  // Tidy up artifacts: doubled spaces, stray leading/trailing separators.
  out = out.replace(/\s{2,}/g, " ").replace(/\s+([,.;:])/g, "$1").trim();
  out = out.replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, "").trim();
  return out.length === 0 ? null : out;
}

// ── Domestic vs international cleanup policy ─────────────────────────────────
// International carriers (DPD, APX/SmartCargo, SkyNet, DHL, UPS, FedEx, EMX) keep
// their original descriptive event text — only brand names + the old operational
// noise (flight numbers, linehaul/bag/weight, IMO/GPO tags) are stripped. This is
// how tracking worked before and the client wants it unchanged.
//
// Domestic carriers (M&P, TCS, Sonic, Leopards, FMX, Pakistan Post) are treated
// aggressively, because their event text fingerprints the carrier even after the
// brand is removed — e.g. Pakistan Post's "Dispatch from DMO Sahiwal to delivery
// office Sahiwal GPO (BagID:BAG00556520)" or FMX's "Dispatched From Sahiwal Sea
// Rose". For these we don't try to scrub the raw text (fragile: every carrier
// invents new facility names and codes); we CLASSIFY each event into a small set
// of generic, carrier-neutral phrases and show only that, so nothing leaks.
//
// Pakistan Post counts as domestic for cleanup even though it's a "both" carrier,
// since its postal vocabulary is the worst offender.
//
// The carrier key is passed from the read sites (the event's shipment_leg.carrier
// / the order's active-leg carrier). When it's unknown/missing we default to the
// SAFE (strict) path so an unrecognised carrier can't leak by accident.
const DOMESTIC_STRICT_CARRIERS = new Set(["mnp", "tcs", "sonic", "leopards", "fmx", "pakpost"]);

/**
 * Whether a carrier gets the strict generic-phrase normalization (domestic) vs
 * the original descriptive cleanup (international). Unknown/undefined -> strict
 * (fail safe). An explicitly international carrier -> false.
 */
export function usesStrictNormalization(carrier: string | null | undefined): boolean {
  if (!carrier) return true; // unknown -> safe default
  const c = carrier.toLowerCase();
  if (DOMESTIC_STRICT_CARRIERS.has(c)) return true;
  // Known international carriers keep original behavior.
  if (INTERNATIONAL_CARRIERS.has(c)) return false;
  // Any other unrecognised carrier -> safe default.
  return true;
}

const INTERNATIONAL_CARRIERS = new Set([
  "dpd", "smartcargo-apx", "snwwe", "dhl", "ups", "fedex", "emx",
]);

// ── Strict normalization (DOMESTIC carriers only) ───────────────────────────
// Signals derived from real domestic event text:
//   PakPost: "Booked at Lahore" · "Dispatch from booking office Lahore GPO to
//            district mail office Lahore" · "Dispatch from DMO Sahiwal to
//            delivery office Sahiwal GPO (BagID:...)" · "Sent out for delivery"
//            · "Delivered at delivery office Sahiwal GPO to ADDRESSEE"
//   FMX:     "Booked At Sahiwal Sea Rose" · "Dispatched From Sahiwal Sea Rose"
//            · "Inward at ISB City" · "Delivered at ISB City"

// The canonical customer-facing phrases. Order below in classify() matters:
// more specific / terminal states are checked first.
const PHRASE = {
  delivered: "Delivered",
  out_for_delivery: "Out for delivery",
  exception: "Delivery exception",
  booked: "Booked",
  info_received: "Shipment information received",
  picked_up: "Picked up",
  arrived: "Arrived at facility",
  departed: "Departed facility",
  customs: "Customs clearance",
  in_transit: "In transit",
  update: "Shipment update",
} as const;

/**
 * Classify a raw carrier event description into a generic customer-facing phrase.
 * Never echoes any part of the raw text, so no carrier-identifying detail can
 * pass through.
 *
 * Carriers write the real status as a short label, often HYPHENATED and usually
 * at the very start before a " - " explanation, e.g. M&P:
 *   "Out-for-Delivery - The shipment has been scheduled for delivery..."
 *   "In-transit - The shipment has been dispatched and is on its way..."
 * So we (a) normalize - and _ to spaces so "Out-for-Delivery" reads as
 * "out for delivery", and (b) classify primarily on the STATUS PREFIX (the part
 * before the first " - "), which is the carrier's own status word. The trailing
 * explanation ("...has been dispatched...") must NOT drag the status elsewhere,
 * so the prefix is matched first and the full text is only a fallback.
 */
function matchPhrase(t: string): string | null {
  // Terminal / high-signal first. Out-for-delivery must beat plain "delivered".
  if (/out for delivery|sent out for delivery|with delivery|on vehicle for delivery|scheduled for delivery/.test(t)) {
    return PHRASE.out_for_delivery;
  }
  if (/delivered|deliver item|delivery done|consignee|addressee|received by/.test(t)) {
    return PHRASE.delivered;
  }
  if (/returned|undelivered|failed|unsuccessful|refused|exception|held|on hold|retention|delay|cancel|attempt|redirect|not received/.test(t)) {
    return PHRASE.exception;
  }
  // In transit — checked BEFORE the facility-movement rules, because a carrier's
  // literal "In transit" status (even when its explanation says "dispatched")
  // means in transit, not "departed facility".
  if (/in transit|on route|on the way|on its way|enroute|en route/.test(t)) {
    return PHRASE.in_transit;
  }
  // Early lifecycle.
  if (/\bbooked\b|\bbooking\b|consignment created|order created|shipment created|order has been placed/.test(t)) {
    return PHRASE.booked;
  }
  if (/picked up|picked|pickup|pick up|collected|collection|rider/.test(t)) {
    return PHRASE.picked_up;
  }
  // Customs / international handling.
  if (/customs|office of exchange|duty|clearance/.test(t)) {
    return PHRASE.customs;
  }
  // Movement in/out of facilities. "booking office" is a facility name, not a
  // booking event, so these come after the booked check only via the prefix
  // pass; in the full-text pass booked already matched. Departure before arrival.
  if (/outward|departed|departure|dispatch|forwarded|linehaul departure|sorted to|bagged for|handed ?over to airline|send item/.test(t)) {
    return PHRASE.departed;
  }
  if (/inward|arrived|arrival|received at|reached|at ops|at facility|at hub|linehaul arrival|receive item/.test(t)) {
    return PHRASE.arrived;
  }
  // Generic transit / processing.
  if (/transit|processed|processing|hub|facility/.test(t)) {
    return PHRASE.in_transit;
  }
  return null;
}

function classifyEvent(value: string): string {
  // Normalize hyphens/underscores to spaces so hyphenated status labels like
  // "Out-for-Delivery" / "In-transit" match the space-separated patterns.
  const norm = value.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

  // 1) Classify on the status PREFIX (before the first " - "), the carrier's own
  //    status word — most reliable, free of the explanatory tail.
  const dash = norm.indexOf(" - ");
  if (dash > 0) {
    const prefixHit = matchPhrase(norm.slice(0, dash));
    if (prefixHit) return prefixHit;
  }

  // 2) Fall back to the whole normalized text.
  const fullHit = matchPhrase(norm);
  if (fullHit) return fullHit;

  // 3) Unknown wording -> neutral phrase (never echo raw text), logged so the
  //    table can be extended from production.
  console.warn(`sanitize: unclassified event description "${value}" -> generic`);
  return PHRASE.update;
}

// ── Original descriptive cleanup (INTERNATIONAL carriers) ───────────────────
// Keeps the carrier's own event wording; only strips operational noise. Derived
// from real SkyNet + legacy event text:
//   SkyNet:  "Linehaul Arrival - TG0346, 22 JUL 2026, ATD 00:18, LHE-BKK,
//             ATA - 22 JUL 2026 - 03:56 1 Pcs 645.0 Kgs"
//            "Sorted to Destination - Bagged for DXB, Item 01 Bag 13"
//            "Arrived Hub - Arrived Lahore Piece: 1 Weight: 0.1 Kgs"
// SkyNet stores "<clean event name> - <operational detail>"; keep only the clean
// name before the first " - ". For non-split text, cut a "flight no ..." tail and
// a trailing "GPO".
function cleanEventTextLegacy(value: string): string {
  let out = value;
  const dash = out.indexOf(" - ");
  if (dash !== -1) out = out.slice(0, dash);
  out = out.replace(/\s*flight\s*no\b.*$/i, "");
  out = out.replace(/\s+GPO\b\.?$/i, "");
  return out.replace(/\s{2,}/g, " ").trim();
}

/**
 * Clean an event DESCRIPTION for customer display. For domestic carriers returns
 * a generic, carrier-neutral phrase (never the raw text). For international
 * carriers keeps the carrier's own wording with only operational noise stripped.
 * Never returns null (an event always keeps a label); callers may still fall back
 * to "Shipment update".
 */
export function cleanEventText(value: string | null | undefined, carrier?: string | null): string {
  if (!value || !value.trim()) return "";
  return usesStrictNormalization(carrier)
    ? classifyEvent(value.trim())
    : cleanEventTextLegacy(value.trim());
}

/**
 * Clean/normalize an order's cached headline STATUS TEXT for customer display.
 * Domestic -> generic phrase; international -> brand already redacted by the
 * caller, so only operational noise is stripped. Preserves null for "no status".
 */
export function normalizeStatusText(value: string | null | undefined, carrier?: string | null): string | null {
  if (!value || !value.trim()) return value ?? null;
  return usesStrictNormalization(carrier)
    ? classifyEvent(value.trim())
    : cleanEventTextLegacy(value.trim());
}

// ── Customer-facing LOCATION cleanup ────────────────────────────────────────
// The location field is kept (a city is useful to the customer) but reduced to a
// clean place name: facility identifiers, postal-office tags and carrier branch
// names appended to the city are stripped, since they fingerprint the carrier
// (e.g. FMX "Sahiwal Sea Rose" -> "Sahiwal"; PakPost "IMO Lahore" / "Lahore
// GPO" -> "Lahore"; "ISB City" -> "ISB"). We keep the leading place token(s)
// and drop recognised facility/office suffixes and codes.

// Whole-word facility / postal / office / carrier-branch tokens to strip from a
// location. Multi-word first. These never form part of a real city name we want
// to keep, in this data set.
const LOCATION_NOISE = [
  "international mail office",
  "district mail office",
  "general post office",
  "delivery office",
  "booking office",
  "post office",
  "mail office",
  "sorting office",
  "sea rose",        // FMX branch/facility name
  "gpo",
  "dmo",
  "imo",
  "hub",
  "facility",
  "depot",
  "branch",
  "warehouse",
  "office",
  "city",            // "ISB City" -> "ISB"
];

const LOCATION_NOISE_RE = LOCATION_NOISE.map(
  (w) => new RegExp(`(^|[^a-z0-9])(${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=[^a-z0-9]|$)`, "gi"),
);

/**
 * Clean an event LOCATION for customer display.
 *
 * Domestic carriers: strip facility/postal/office identifiers and carrier-branch
 * names, any "(BagID:...)"-style parentheticals, and the "-" placeholder, reducing
 * to the city (e.g. FMX "Sahiwal Sea Rose" -> "Sahiwal").
 *
 * International carriers: original behavior — only strip the IMO/GPO postal tags
 * as leading/trailing words and drop the "-" placeholder; everything else (city,
 * airport names) is kept as-is.
 *
 * Capitalization is left untouched. Returns null when nothing meaningful remains.
 */
export function cleanEventLocation(value: string | null | undefined, carrier?: string | null): string | null {
  if (!value) return value ?? null;
  let out = value.trim();
  if (!out || out === "-") return null;

  if (!usesStrictNormalization(carrier)) {
    // International: original light cleanup only.
    out = out
      .replace(/^(?:IMO|GPO)\s+/i, "")
      .replace(/\s+(?:IMO|GPO)$/i, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    return out.length === 0 ? null : out;
  }

  // Domestic: aggressive facility/branch stripping.
  // Drop any parenthetical (e.g. "(BagID:BAG00556520)").
  out = out.replace(/\([^)]*\)/g, " ");
  // Strip facility / postal / office / branch tokens wherever they appear.
  for (const re of LOCATION_NOISE_RE) out = out.replace(re, "$1");
  // Tidy separators left behind.
  out = out
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, "")
    .trim();

  return out.length === 0 ? null : out;
}

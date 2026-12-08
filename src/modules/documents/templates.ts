// HTML templates for the air waybill and receipt, rendered to A4 PDF.
import type { DocData, DocContact } from "./data.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// ============================================================================
// LOGO PRE-LOADING (Converts image to safe Base64 string for Chromium)
// ============================================================================
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Candidate locations for assets, checked in order. process.cwd()-based
// paths cover "started from project root" (most deploys, e.g. `node
// dist/index.js` run from the repo root). __dirname-based paths cover cases
// where cwd isn't the project root (e.g. some PM2/serverless setups) by
// walking up from wherever this compiled file actually sits.
function resolveAssetPath(filename: string): string | null {
  const candidates = [
    path.join(process.cwd(), "src", "public", filename),
    path.join(process.cwd(), "public", filename),
    path.join(__dirname, "..", "public", filename),
    path.join(__dirname, "..", "..", "src", "public", filename),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function loadLogoDataUri(): string {
  const primary = resolveAssetPath("logo.png");
  const fallback = resolveAssetPath("logo-alt.png");
  const chosen = primary ?? fallback;

  if (!chosen) {
    console.warn("Logo file not found (checked logo.png and logo-alt.png), falling back to text typography.");
    return "";
  }

  try {
    const fileBuffer = fs.readFileSync(chosen);
    return `data:image/png;base64,${fileBuffer.toString("base64")}`;
  } catch (error) {
    console.error("Failed to load logo image:", error);
    return "";
  }
}

export const logoDataUri = loadLogoDataUri();

// ============================================================================
// URDU WEBFONT PRE-LOADING
// Production servers usually have NO Nastaliq font installed, which makes the
// Urdu notice render as boxes (tofu). We embed the font as a Base64 data-URI
// @font-face so it works on every server, exactly like the logo. Drop the
// font file at src/public/fonts/ (or public/fonts/). Get it from:
// https://fonts.google.com/noto/specimen/Noto+Nastaliq+Urdu
// ============================================================================
function loadUrduFontFaceCss(): string {
  const candidates: Array<{ file: string; family: string; mime: string; format: string; weight: string }> = [
    // Static Regular (from the "static" folder of the Google Fonts zip) — preferred
    { file: "NotoNastaliqUrdu-Regular.woff2", family: "Noto Nastaliq Urdu", mime: "font/woff2", format: "woff2", weight: "normal" },
    { file: "NotoNastaliqUrdu-Regular.woff", family: "Noto Nastaliq Urdu", mime: "font/woff", format: "woff", weight: "normal" },
    { file: "NotoNastaliqUrdu-Regular.ttf", family: "Noto Nastaliq Urdu", mime: "font/ttf", format: "truetype", weight: "normal" },
    // Variable font (the single file Google Fonts puts at the top of the zip)
    { file: "NotoNastaliqUrdu-VariableFont_wght.ttf", family: "Noto Nastaliq Urdu", mime: "font/ttf", format: "truetype", weight: "400 700" },
    { file: "NotoNastaliqUrdu[wght].ttf", family: "Noto Nastaliq Urdu", mime: "font/ttf", format: "truetype", weight: "400 700" },
    // Optional local alternative
    { file: "JameelNooriNastaleeq.ttf", family: "Jameel Noori Nastaleeq", mime: "font/ttf", format: "truetype", weight: "normal" },
  ];

  for (const c of candidates) {
    const p = resolveAssetPath(path.join("fonts", c.file)) ?? resolveAssetPath(c.file);
    if (!p) continue;
    try {
      const buf = fs.readFileSync(p);
      // Registered under the same family names already listed first in the
      // .urdu-notice font stack, so no stack changes are needed.
      return `@font-face{font-family:"${c.family}";src:url("data:${c.mime};base64,${buf.toString("base64")}") format("${c.format}");font-weight:${c.weight};font-style:normal;}`;
    } catch {
      // fall through to the next candidate
    }
  }

  console.warn(
    "Urdu webfont not found (looked in src/public/fonts and public/fonts for " +
      "NotoNastaliqUrdu-Regular.ttf/.woff2 or NotoNastaliqUrdu-VariableFont_wght.ttf). " +
      "Falling back to system fonts — Urdu text WILL render as boxes on servers without a Nastaliq font installed.",
  );
  return "";
}
export const urduFontFaceCss = loadUrduFontFaceCss();

// ============================================================================
// HELPERS
// ============================================================================
function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (m) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]!),
  );
}

// Urdu legal/terms notice — INTERNATIONAL AWB and Receipt only.
// (Not shown on domestic orders, and not on the small shipping label.)
// NOTE: this string is Urdu (RTL) text, not markup — inserted via
// ${termsNotice(d)} inside elements that already carry dir="rtl" styling
// (.urdu-notice), so it is intentionally not passed through esc().
const URDU_NOTICE =
  "ٹوٹنے والی اشیاء کی کوئی گارنٹی نہیں ۔۔۔ پارسل گم ہونے کی صورت میں زیادہ سے زیادہ 100 ڈالر کلیم کمپنی ادا کرے گی نیز انشورنس کے بغیر کاغذات کے گم ہونے کی صورت میں صرف بکنگ کی رقم کی واپسی ہوگی ۔ ۔ ۔ اگر اس ملک کی گورنمنٹ یا اس ملک کا کستم کسی قسم کا کوئی ٹیکس ڈیوٹی لگاتا ہے تو وہ کسٹمر ادا کرے گا۔ میں نے اوپر ذکر کردہ تمام شرائط و ضوابط کو پڑھ لیا ہے اور اس سے اتفاق کرتا/کرتی ہوں۔"
;

// Insurance wording for DOMESTIC shipments only (printed on the receipt, the
// air waybill and the shipping label). International / unspecified orders get
// nothing extra. Urdu (RTL) text, same rules as URDU_NOTICE above.
const URDU_INSURED =
  "یہ پارسل بیمہ شدہ ہے۔ پارسل گم ہونے یا نقصان کی صورت میں کمپنی ہرجانہ ادا کرنے کی ذمہ دار ہوگی۔";
const URDU_NOT_INSURED =
  "یہ پارسل بیمہ شدہ نہیں ہے۔ پارسل گم ہونے یا نقصان کی صورت میں کمپنی کسی قسم کے ہرجانے کی ذمہ دار نہیں ہوگی۔";
// Short forms for the small shipping label.
const URDU_INSURED_SHORT = "بیمہ شدہ — نقصان کی صورت میں کمپنی ہرجانہ ادا کرے گی";
const URDU_POLICY =
  "انشورڈ پارسل کی صورت میں کلیم انشورنس شدہ رقم کے مطابق، جبکہ بغیر انشورنس صرف بکنگ کی رقم واپس کی جائے گی۔میں  کمپنی کی پالیسی پڑھ کر دستخط کر رہا/رہی ہوں۔";
const URDU_NOT_INSURED_SHORT = "بغیر بیمہ — نقصان کی صورت میں کمپنی ذمہ دار نہیں";

/** Bottom terms block — international AWB/receipt only. */
function termsNotice(d: DocData): string {
  if (d.shipmentType !== "international") return "";
  return `<div class="urdu-notice">${URDU_NOTICE}</div>`;
}

/** Insurance line for AWB / receipt. Empty unless the order is domestic. */
function insuranceNotice(d: DocData, usePolicy = false): string {
  if (d.shipmentType !== "domestic") return "";
  const text = usePolicy ? URDU_POLICY : d.isInsured ? URDU_INSURED : URDU_NOT_INSURED;
  return `<div class="urdu-notice urdu-insurance ${d.isInsured ? "ins-yes" : "ins-no"}">${text}</div>`;
}

// Customer/carrier-facing label for an order's declared contents.
// "documents" prints exactly as before (unchanged); any non-documents value
// (currently just "merchandise") prints as "Non-Docs/Parcel" instead of the
// raw internal value.
/**
 * DOMESTIC ONLY: itemised charges table (base, packaging, insurance, discount,
 * total). Returns "" for international orders so their documents are unchanged.
 */
function domesticPricingBlock(d: DocData): string {
  if (d.shipmentType !== "domestic") return "";
  const cur = esc(d.priceCurrency || "PKR");
  const base = d.basePrice ?? 0;
  const packing = d.packingCharges;
  const insurance = d.isInsured ? d.insuranceAmount : 0;
  const subtotal = base + packing + insurance;
  const discountAmt = Math.round((subtotal * d.discountPercent / 100 + Number.EPSILON) * 100) / 100;
  const total = d.price != null ? Number(d.price) : Math.round((subtotal - discountAmt + Number.EPSILON) * 100) / 100;
  const m = (n: number) => n.toFixed(2);
  const row = (label: string, val: string, cls = "") =>
    `<tr class="${cls}"><td>${label}</td><td class="num">${val}</td></tr>`;
  return `<table class="cargo price-table" style="margin-top:10px;">
    <thead><tr><th>Charges</th><th class="num" style="width:30%">Amount (${cur})</th></tr></thead>
    <tbody>
      ${row("Shipping charges", m(base))}
      ${row("Packaging charges", m(packing))}
      ${d.isInsured ? row("Insurance amount", m(insurance)) : ""}
      ${row("Subtotal", m(subtotal), "totrow")}
      ${d.discountPercent > 0 ? row(`Discount (${d.discountPercent}%)`, "- " + m(discountAmt)) : ""}
      ${row("Total payable", m(total), "totrow")}
    </tbody>
  </table>`;
}

function contentsLabel(nature: string | null | undefined): string {
  if (!nature) return "—";
  return nature === "documents" ? nature : "Non-Docs/Parcel";
}

function contactBlock(c: DocContact): string {
  const lines = [
    c.name ? `<strong>${esc(c.name)}</strong>` : "",
    c.company ? esc(c.company) : "",
    c.address ? esc(c.address) : "",
    [c.city, c.postcode].filter(Boolean).map(esc).join(", "),
    c.country ? esc(c.country) : "",
    c.phone ? `Tel: ${esc(c.phone)}` : "",
    c.email ? `Email: ${esc(c.email)}` : "",
  ].filter(Boolean);
  return lines.join("<br>") || "<span class='muted'>—</span>";
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? esc(iso) : d.toISOString().slice(0, 10);
}

function addressLines(c: DocContact): string {
  const rows: string[] = [];
  if (c.address) rows.push(`<div><b>ADD:</b> ${esc(c.address)}</div>`);
  if (c.address2) rows.push(`<div><b>ADD 2:</b> ${esc(c.address2)}</div>`);
  const meta = [
    c.city ? `<b>CITY:</b> ${esc(c.city)}` : "",
    c.state ? `<b>STATE:</b> ${esc(c.state)}` : "",
    c.country ? `<b>COUNTRY:</b> ${esc(c.country)}` : "",
    c.postcode ? `<b>ZIP:</b> ${esc(c.postcode)}` : "",
  ].filter(Boolean);
  if (meta.length) rows.push(`<div class="addr-meta">${meta.join(" &nbsp; ")}</div>`);
  if (c.phone) rows.push(`<div><b>TEL:</b> ${esc(c.phone)}</div>`);
  if (c.cnic) rows.push(`<div><b>CNIC:</b> ${esc(c.cnic)}</div>`);
  if (c.ntn) rows.push(`<div><b>NTN:</b> ${esc(c.ntn)}</div>`);
  return rows.join("");
}

// ============================================================================
// CORE CSS STYLE STACK
// ============================================================================
export const SHARED_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: "Segoe UI", Arial, sans-serif; color: #111; font-size: 11px; }
  .page { width: 210mm; min-height: 297mm; padding: 12mm 12mm 14mm; margin: 0 auto; }
  .muted { color: #888; }
  h1, h2, h3 { margin: 0; }
  table { border-collapse: collapse; width: 100%; }
  .brand img { display: block; height: 42px; width: auto; object-fit: contain; }
  .brand-text { font-size: 20px; font-weight: 800; letter-spacing: -0.5px; color: #0f2f6b; }
  .brand-text small { display:block; font-size: 10px; font-weight: 600; letter-spacing: 2px; color:#7a8aa5; }
  .doc-title { font-size: 15px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; }
  .box { border: 1px solid #333; padding: 6px 8px; }
  .box .lbl { font-size: 8px; text-transform: uppercase; letter-spacing: 0.5px; color:#555; font-weight:700; margin-bottom:3px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0; }
  .grid2 > .box { border-right: 0; }
  .grid2 > .box:last-child { border-right: 1px solid #333; }
  .cargo th, .cargo td { border: 1px solid #333; padding: 4px 6px; text-align: left; vertical-align: top; }
  .cargo th { background: #f0f3f8; font-size: 8px; text-transform: uppercase; letter-spacing: 0.4px; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .totrow td { font-weight: 700; background:#f7f9fc; }
  .barcode img { height: 46px; }
  .flags span { display:inline-block; border:1px solid #b45309; color:#b45309; border-radius:3px; padding:1px 6px; font-size:9px; margin-right:4px; text-transform:uppercase; }
  .sign { display:grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-top: 18px; }
  .sign .line { border-top: 1px solid #333; padding-top: 3px; font-size: 9px; color:#555; margin-top:34px; }
  .foot { margin-top: 14px; font-size: 8px; color:#888; border-top: 1px solid #ddd; padding-top: 6px; }
  .urdu-notice {
    direction: rtl;
    text-align: right;
    unicode-bidi: isolate;
    font-family: "Noto Nastaliq Urdu", "Jameel Noori Nastaleeq", "Urdu Typesetting", "Segoe UI", Arial, sans-serif;
    font-size: 9px;
    line-height: 1.75;
    color: #222;
    margin-top: 10px;
    padding-top: 6px;
    border-top: 1px solid #ccc;
  }
  /* Must come after .urdu-notice so it wins on equal specificity. */
  .urdu-notice.urdu-insurance {
    font-size: 10.5px; font-weight: 700; line-height: 1.9;
    border: 1px solid #333; border-radius: 3px; padding: 4px 8px; margin-bottom: 4px;
  }
`;

// ============================================================================
// TEMPLATE 1: AIR WAYBILL (AWB) — A4
// ============================================================================
export function awbHtml(d: DocData, barcode: string): string {
  const itemRows = d.boxes
    .flatMap((b) => b.items.map((it) => ({ description: it.description, quantity: it.quantity, value: (it.unitValue ?? 0) * (it.quantity ?? 1) })))
    .filter((r) => r.description);
  const goodsRows = (itemRows.length ? itemRows : [{ description: "—", quantity: 0, value: 0 }])
    .map((r) => `<tr>
      <td>${esc(r.description)}</td>
      <td class="num">${r.quantity}</td>
      <td class="num">$ ${r.value.toFixed(2)}</td>
    </tr>`).join("");
  const priceLine = d.price != null
    ? `${Number(d.price).toFixed(2)} ${esc(d.priceCurrency ?? "")}`.trim()
    : "—";
  const totalValue = itemRows.reduce((s, r) => s + r.value, 0);
  const shipDate = fmtDate(d.createdAt);
  const cnic = d.sender.cnic || "—";
  const origin = d.sender.country || "Pakistan";

  return `<!doctype html><html><head><meta charset="utf-8"><style>${urduFontFaceCss}${SHARED_CSS}
    .inv { border: 1.5px solid #000; }
    .inv .title { text-align:center; font-weight:800; letter-spacing:0.6px; font-size:13px; padding:7px 4px; border-bottom:1.5px solid #000; }
    .inv .r { display:flex; }
    .inv .r > div { padding:4px 6px; }
    .inv .bb { border-bottom:1px solid #000; }
    .inv .br { border-right:1px solid #000; }
    .inv .lbl2 { font-weight:800; text-transform:uppercase; font-size:9px; margin-bottom:2px; }
    .inv .kv b { font-weight:800; }
    .addr-meta { margin-top:1px; }
    .gtable th, .gtable td { border:1px solid #000; padding:3px 6px; }
    .gtable th { background:#f0f0f0; text-align:center; text-transform:uppercase; font-size:9px; }
    .undertaking { font-size:9.5px; line-height:1.35; padding:6px; }
    .sig2 { display:flex; gap:24px; padding:10px 8px; }
    .sig2 > div { flex:1; }
    .sig2 .ln { border-bottom:1px solid #000; height:20px; }
    .sig2 .cap { text-align:center; font-weight:700; font-size:9px; margin-top:3px; }
  </style></head><body>
  <div class="page">
    <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
      <div>
        <div class="brand">
          ${logoDataUri ? `<img src="${logoDataUri}" alt="Prep Max Logistics">` : `<div class="brand-text">PREP MAX<small>LOGISTICS</small></div>`}
        </div>
        <div class="muted" style="margin-top:4px;">${esc(d.branchName)} · ${esc(d.branchCity)}</div>
      </div>
      <div style="text-align:right;">
        <div>Tracking: <strong>${esc(d.trackingCode)}</strong></div>
        <div class="barcode" style="margin-top:4px;"><img src="${barcode}" alt="barcode"></div>
      </div>
    </div>

    <div class="inv">
      <div class="title">PROFORMA INVOICE &amp; UNDERTAKING</div>
      <div class="r bb">
        <div class="br" style="flex:8;">
          <div class="lbl2">Shipper</div>
          <div class="kv"><b>Name:</b> <strong>${esc(d.sender.name ?? "—")}</strong></div>
          ${addressLines(d.sender)}
        </div>
        <div style="flex:4;">
          <div class="kv"><b>Ship Date:</b> ${shipDate}</div>
          <div class="kv"><b>AWB #:</b> ${esc(d.awbNumber ?? "—")}</div>
          <div class="kv"><b>Tracking:</b> ${esc(d.trackingCode)}</div>
        </div>
      </div>

      <div class="r bb">
        <div class="br" style="flex:8;">
          <div class="lbl2">Consignee</div>
          <div class="kv"><b>To:</b> <strong>${esc(d.receiver.company || d.receiver.name || "—")}</strong></div>
          ${addressLines(d.receiver)}
        </div>
        <div style="flex:4;">
          ${cnic !== "—" ? `<div class="kv"><b>CNIC:</b> ${esc(cnic)}</div>` : ""}
          <div class="kv"><b>Origin:</b> ${esc(origin)}</div>
          <div class="kv"><b>Service:</b> ${esc(d.serviceType ?? "—")}</div>
          <div class="kv"><b>Act Weight:</b> ${d.totalGrossKg.toFixed(2)} Kg</div>
          <div class="kv"><b>Chargeable:</b> ${d.totalChargeableKg.toFixed(2)} Kg</div>
          <div class="kv"><b>Pcs:</b> ${String(d.pieceCount).padStart(2, "0")}</div>
        </div>
      </div>

      <table class="gtable" style="border:0;">
        <thead><tr>
          <th style="width:64%">Goods Description</th>
          <th style="width:16%">Quantity</th>
          <th style="width:20%">Value ($)</th>
        </tr></thead>
        <tbody>
          ${goodsRows}
          <tr>
            <td style="text-align:center; font-weight:800; text-transform:uppercase;">Total Value</td>
            <td class="num"></td>
            <td class="num" style="font-weight:800;">$ ${totalValue.toFixed(2)}</td>
          </tr>
        </tbody>
    </table>

      ${d.shipmentType === "domestic"
        ? `<div class="bb" style="padding:4px 6px;">${domesticPricingBlock(d)}</div>`
        : `<div class="r bb">
        <div class="kv" style="padding:4px 6px;"><b>Shipping Price:</b> ${priceLine}</div>
      </div>`}

      <div class="bb" style="border-top:1px solid #000;">
        <div style="text-align:center; font-weight:800; text-decoration:underline; padding:5px;">TO WHOM IT MAY CONCERN</div>
      </div>
      <div class="undertaking">
        I, <b>${esc(d.sender.name ?? "the shipper")}</b>, hereby certify that this shipment
        having CNIC: <b>${esc(cnic)}</b>, Tracking No: <b>${esc(d.trackingCode)}</b>, dated:
        <b>${shipDate}</b> is for personal use only. Contents are dry goods. No drugs, narcotics,
         contraband items or any IATA restricted items are included. If any restricted items are
        discovered from this shipment, I shall be held responsible. I/We have read and agree that
        the Terms and Conditions of Carriage as stated on the Shipment Airway Bill apply to this
        shipment.
      </div>
      <div class="sig2">
        <div><div class="ln"></div><div class="cap">Shipper Signature</div></div>
        <div><div class="ln"></div><div class="cap">Thumb Impression</div></div>
      </div>
    </div>

    ${insuranceNotice(d, true)}
    ${termsNotice(d)}

    <div class="foot">
      Issued by Prep Max Logistics · ${esc(d.branchName)}, ${esc(d.branchCity)} · Place of Execution: ${esc(d.branchCity)} · Generated ${fmtDate(new Date().toISOString())}.
    </div>
  </div>
  </body></html>`;
}

// ============================================================================
// TEMPLATE 2: SHIPPING RECEIPT — A4
// ============================================================================
export function receiptHtml(d: DocData, barcode: string): string {

  const pkgRows = d.boxes.map((b, i) => {
    const contents = b.items.map((it) => esc(it.description)).filter(Boolean).join(", ") || (b.label ? esc(b.label) : "—");
    return `<tr>
      <td>${i + 1}</td>
      <td>${contents}</td>
      <td class="num">${b.weightKg.toFixed(2)}</td>
      <td class="num">${b.lengthCm} × ${b.widthCm} × ${b.heightCm}</td>
      <td class="num">${b.chargeableKg.toFixed(2)}</td>
    </tr>`;
  }).join("");

  const declared = d.declaredValue != null ? `${d.declaredValue.toFixed(2)} ${esc(d.currency ?? "")}` : "—";
  const priceLine = d.price != null
    ? `${Number(d.price).toFixed(2)} ${esc(d.priceCurrency ?? "")}`.trim()
    : "—";

  return `<!doctype html><html><head><meta charset="utf-8"><style>${urduFontFaceCss}${SHARED_CSS}
    .kv { display:grid; grid-template-columns: max-content 1fr; gap: 2px 12px; }
    .kv .k { color:#555; }
  </style></head><body>
  <div class="page">
    <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px; border-bottom:2px solid #0f2f6b; padding-bottom:10px;">
      <div>
        <div class="brand">
          ${logoDataUri ? `<img src="${logoDataUri}" alt="Prep Max Logistics">` : `<div class="brand-text">PREP MAX<small>LOGISTICS</small></div>`}
        </div>
        <div class="muted" style="margin-top:4px;">${esc(d.branchName)} · ${esc(d.branchCity)}</div>
      </div>
      <div style="text-align:right;">
        <div class="doc-title">Shipping Receipt</div>
        <div class="muted" style="margin-top:2px;">Date: ${fmtDate(d.createdAt)}</div>
        <div class="barcode" style="margin-top:6px;"><img src="${barcode}" alt="barcode"></div>
      </div>
    </div>

    <div class="grid2" style="margin-bottom:10px;">
      <div class="box" style="border-right:1px solid #333;"><div class="lbl">From (Sender)</div>${contactBlock(d.sender)}</div>
      <div class="box"><div class="lbl">To (Receiver)</div>${contactBlock(d.receiver)}</div>
    </div>

    <div class="box" style="margin-bottom:10px;">
      <div class="kv">
        <div class="k">Tracking number</div><div><strong>${esc(d.trackingCode)}</strong></div>
        <div class="k">Service type</div><div>${esc(d.serviceType ?? "—")}</div>
        <div class="k">Contents</div><div>${esc(contentsLabel(d.contentsNature))}</div>
        <div class="k">Declared value</div><div>${esc(declared)}</div>
        ${d.shipmentType === "domestic" ? "" : `<div class="k">Shipping price</div><div>${esc(priceLine)}</div>`}
        <div class="k">Pieces</div><div>${d.pieceCount}</div>
        <div class="k">Total chargeable weight</div><div><strong>${d.totalChargeableKg.toFixed(2)} kg</strong></div>
      </div>
    </div>
    <div class="lbl" style="margin:6px 0 3px; font-size:8px; text-transform:uppercase; color:#555; font-weight:700;">Package details</div>
    <table class="cargo">
      <thead><tr>
        <th style="width:10%">#</th><th>Contents</th>
        <th style="width:14%" class="num">Weight (kg)</th>
        <th style="width:20%" class="num">Dimensions (cm)</th>
        <th style="width:16%" class="num">Chargeable (kg)</th>
      </tr></thead>
      <tbody>${pkgRows}
        <tr class="totrow"><td class="num">${d.pieceCount}</td><td>Total</td>
          <td class="num">${d.totalGrossKg.toFixed(2)}</td><td></td>
          <td class="num">${d.totalChargeableKg.toFixed(2)}</td></tr>
      </tbody>
    </table>

    ${domesticPricingBlock(d)}

    <div style="margin-top:12px; padding:8px 10px; background:#f0f3f8; border-radius:4px;">
      Track your shipment anytime at Prep Max Logistics using tracking number <strong>${esc(d.trackingCode)}</strong>.
    </div>

    ${insuranceNotice(d, true)}
    ${termsNotice(d)}

    <div class="foot">
      Thank you for shipping with Prep Max Logistics. This receipt confirms your booking${d.notes ? ` · Note: ${esc(d.notes)}` : ""}.
    </div>
  </div>
  </body></html>`;
}

// ============================================================================
// TEMPLATE 3: SHIPPING BILL (courier label / customs-style bill)
// Small fixed-size label. Uses its own `.label-page` class instead of
// `.page`, so it can never collide with / override the A4 `.page` used by
// the AWB and Receipt above. A visible border wraps the whole label.
// The general Urdu terms notice is intentionally NOT rendered on this label;
// only the short domestic insurance line is (domestic orders only).
// ============================================================================
export function shippingBillHtml(d: DocData, barcode: string): string {
  const isDox = d.contentsNature === "documents";
  const doxTag = isDox ? "DOX" : "NON-DOX";
  const carrierLabel = d.carrier ? d.carrier.toUpperCase() : null;
  const routeLine = [
    d.destinationCountry ? d.destinationCountry.toUpperCase() : null,
    d.serviceLevel,
    d.duties,
    carrierLabel ? `VIA ${carrierLabel}` : null,
  ].filter(Boolean).join(" ") || "—";
  const billDate = fmtDate(d.createdAt);
  const origin = [d.branchCity, d.originCountry || d.sender.country].filter(Boolean).join("-").toUpperCase() || "—";

  const fromAddr = [d.sender.address, [d.sender.city, d.sender.postcode].filter(Boolean).join(" ")]
    .filter(Boolean).map(esc).join(" ");

  const toLines = [
    d.receiver.address,
    d.receiver.address2,
    [d.receiver.city, d.receiver.postcode].filter(Boolean).join(" "),
    d.receiver.country,
  ].filter(Boolean).map(esc);

  const pieces = `${String(d.pieceCount).padStart(1, "0")} / ${String(d.pieceCount).padStart(1, "0")}`;

  const insuredRow = d.shipmentType === "domestic"
    ? `<div class="ins-row">${URDU_POLICY}</div>`
    : "";

  return `<!doctype html><html><head><meta charset="utf-8"><style>${urduFontFaceCss}${SHARED_CSS}
    /* Standalone label page — deliberately NOT named .page. */
    .label-page {
      width: 386px;
      height: 575px;
      min-height: 0;
      padding: 6px;
      overflow: hidden;
      font-size: 9px;
      box-sizing: border-box;
      border: 2px solid #000;      /* visible border around the whole label */
      margin: 0 auto;
    }
    .bill { border: 1.5px solid #000; height: 100%; display: flex; flex-direction: column; }
    .bill .top { display:flex; justify-content:space-between; align-items:center; padding:9px 8px; border-bottom:1.5px solid #000; }
    .bill .route { font-size:9px; font-weight:600; }
    .bill .route-date { font-size:9px; margin-top:2px; }
    .bill .doxtag { background:#333; color:#fff; font-weight:800; letter-spacing:0.5px; padding:4px 10px; font-size:10px; }
    .bill .courier { font-size:15px; font-weight:800; letter-spacing:0.3px; }
    .bill .row { display:flex; border-bottom:1.5px solid #000; }
    .bill .row > .cell { padding:9px 8px; }
    .bill .row > .cell.br { border-right:1.5px solid #000; }
    .bill .lbl3 { font-weight:700; font-size:9px; }
    .bill .val3 { font-size:10.5px; font-weight:700; margin-top:2px; }
    .bill .contact { font-weight:700; margin-top:3px; font-size:9px; }
    .bill .banner { background:#c9c9c9; text-align:center; font-weight:800; font-size:14px; padding:6px; letter-spacing:0.5px; }
    .bill .meta { display:flex; border-bottom:1.5px solid #000; }
    .bill .meta > .cell { flex:1; padding:8px; border-right:1px solid #000; }
    .bill .meta > .cell:last-child { border-right:0; }
    .bill .meta .k { font-weight:700; font-size:9px; }
    .bill .meta .v { font-size:10.5px; margin-top:2px; }
    .bill .awb { padding:8px; font-weight:800; font-size:11px; border-bottom:1px solid #000; }
    .bill .barcodewrap { position:relative; padding:10px 8px; display:flex; align-items:center; justify-content:space-between; flex:1 1 auto; }
    .bill .ins-row { direction:rtl; text-align:center; unicode-bidi:isolate; border-top:1.5px solid #000; padding:3px 6px; font-size:7.5px; font-weight:700; line-height:1.8;
      font-family:"Noto Nastaliq Urdu","Jameel Noori Nastaleeq","Urdu Typesetting","Segoe UI",Arial,sans-serif; }
    .bill .barcodewrap { min-height:0; overflow:hidden; }
    .bill .barcodewrap .barcode-img { height:86px; max-height:100%; width:auto; max-width:100%; }
    .bill .barcodewrap .logo-img { position:absolute; right:8px; bottom:0px; top:10px; height:32px; width:auto; object-fit:contain; opacity:0.85; }
  </style></head><body>
  <div class="label-page">
    <div class="bill">
      <div class="top">
        <div>
          <div class="route">${esc(routeLine)}</div>
          <div class="route-date">${esc(billDate)}</div>
        </div>
        <div style="text-align:right;">
          <div class="doxtag">${doxTag}</div>
          <div class="courier" style="margin-top:3px;">${esc(d.branchName || "LOGISTICS")}</div>
        </div>
      </div>

      <div class="row">
        <div class="cell br" style="flex:7;">
          <div class="lbl3">From:</div>
          <div class="val3">${esc(d.sender.name ?? "—")}</div>
          <div>${fromAddr || "<span class='muted'>—</span>"}</div>
        </div>
        <div class="cell" style="flex:5;">
          <div class="lbl3">Origin:</div>
          <div class="val3">${esc(origin)}</div>
        </div>
      </div>

      <div class="row">
        <div class="cell br" style="flex:7;">
          <div class="lbl3">To:</div>
          <div class="val3">${esc(d.receiver.name ?? "—")}</div>
          <div>${toLines.join("<br>") || "<span class='muted'>—</span>"}</div>
        </div>
        <div class="cell" style="flex:5;">
          <div class="lbl3">Contact</div>
          <div class="contact">${esc(d.receiver.name ?? "—")}</div>
          ${d.receiver.phone ? `<div style="margin-top:3px;">${esc(d.receiver.phone)}</div>` : ""}
        </div>
      </div>

      <div class="banner">${esc((d.receiver.country ?? "—").toUpperCase())}</div>

      <div class="meta">
        <div class="cell">
          <div class="k">Contents</div>
          <div class="v">${esc(contentsLabel(d.contentsNature))}</div>
        </div>
        <div class="cell">
          <div class="k">Wt:</div>
          <div class="v">${d.totalGrossKg.toFixed(2)}</div>
        </div>
        <div class="cell">
          <div class="k">Piece</div>
          <div class="v">${pieces}</div>
        </div>
      </div>
      <div class="meta">
        <div class="cell" style="flex:none; width:100%;">
          <div class="k">Ref Code:</div>
          <div class="v">${esc(d.trackingCode)}</div>
        </div>
      </div>

      <div class="awb">Tracking ID - ${esc(d.trackingCode)}</div>
      <div class="barcodewrap">
        <img class="barcode-img" src="${barcode}" alt="barcode">
        ${logoDataUri ? `<img class="logo-img" src="${logoDataUri}" alt="Prep Max Logistics">` : ""}
      </div>
      ${insuredRow}
    </div>
  </div>
  </body></html>`;
}
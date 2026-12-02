/**
 * Parse messy pasted Shopify (or any) store URL lists and extract public emails.
 */
import type { EmailHit } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const TLD_COUNTRY: Record<string, string> = {
  uk: "United Kingdom",
  gb: "United Kingdom",
  us: "United States",
  ca: "Canada",
  au: "Australia",
  nz: "New Zealand",
  de: "Germany",
  fr: "France",
  es: "Spain",
  it: "Italy",
  nl: "Netherlands",
  be: "Belgium",
  ch: "Switzerland",
  at: "Austria",
  se: "Sweden",
  no: "Norway",
  dk: "Denmark",
  fi: "Finland",
  ie: "Ireland",
  pt: "Portugal",
  pl: "Poland",
  cz: "Czechia",
  ro: "Romania",
  hu: "Hungary",
  gr: "Greece",
  tr: "Turkey",
  ru: "Russia",
  ua: "Ukraine",
  in: "India",
  pk: "Pakistan",
  bd: "Bangladesh",
  lk: "Sri Lanka",
  jp: "Japan",
  kr: "South Korea",
  cn: "China",
  tw: "Taiwan",
  hk: "Hong Kong",
  sg: "Singapore",
  my: "Malaysia",
  id: "Indonesia",
  th: "Thailand",
  vn: "Vietnam",
  ph: "Philippines",
  ae: "United Arab Emirates",
  sa: "Saudi Arabia",
  il: "Israel",
  za: "South Africa",
  ng: "Nigeria",
  ke: "Kenya",
  eg: "Egypt",
  br: "Brazil",
  mx: "Mexico",
  ar: "Argentina",
  cl: "Chile",
  co: "Colombia",
  pe: "Peru",
};

/** Accept any messy paste: commas, spaces, newlines, numbered lists, with/without scheme. */
export function parseWebsiteList(raw: string): string[] {
  const text = (raw || "").replace(/\r/g, "\n");
  // Split on newlines, commas, semicolons, pipes, bullets
  const chunks = text
    .split(/[\n,;|•]+/g)
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (let chunk of chunks) {
    // Strip leading list markers: 1.  2)  -  *  (3)
    chunk = chunk.replace(/^\s*(?:[\(\[]?\d+[\)\].:-]|[-*+])\s+/, "").trim();
    // Also split residual whitespace-separated URLs
    const parts = chunk.split(/\s+/).filter(Boolean);
    for (let part of parts) {
      part = part.replace(/^[<("']+|[>("',.]+$/g, "").trim();
      if (!part) continue;
      // Ignore pure numbers / empty
      if (/^\d+$/.test(part)) continue;
      let url = part;
      if (!/^https?:\/\//i.test(url)) {
        // domain-like or path
        if (!/^[a-z0-9.-]+\.[a-z]{2,}([\/?#].*)?$/i.test(url) && !url.includes(".")) {
          continue;
        }
        url = `https://${url}`;
      }
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        // Normalize: origin + optional path without trailing slash noise
        let normalized = `${u.protocol}//${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.replace(/\/+$/, "");
        if (!normalized) continue;
        out.push(normalized);
      } catch {
        continue;
      }
    }
  }
  return [...new Set(out.map((u) => u.toLowerCase().replace(/\/+$/, "")))].slice(0, 1000);
}

function countryFromHost(hostname: string): string {
  const host = hostname.toLowerCase();
  if (host.endsWith(".myshopify.com")) return "Shopify-hosted";
  const parts = host.split(".").filter(Boolean);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1]!;
    if (last === "uk" && parts[parts.length - 2] === "co") return "United Kingdom";
    if (TLD_COUNTRY[last]) return TLD_COUNTRY[last]!;
  }
  return "Unknown";
}

function countryFromHtml(html: string, fallback: string): string {
  const patterns: [RegExp, string][] = [
    [/united states|usa\b|u\.s\.a/i, "United States"],
    [/united kingdom|england|scotland|wales/i, "United Kingdom"],
    [/canada/i, "Canada"],
    [/australia/i, "Australia"],
    [/germany|deutschland/i, "Germany"],
    [/france/i, "France"],
    [/india/i, "India"],
    [/nigeria/i, "Nigeria"],
    [/south africa/i, "South Africa"],
    [/brazil|brasil/i, "Brazil"],
    [/mexico|méxico/i, "Mexico"],
    [/netherlands|holland/i, "Netherlands"],
    [/singapore/i, "Singapore"],
    [/united arab emirates|\buae\b/i, "United Arab Emirates"],
  ];
  const sample = html.slice(0, 80_000);
  for (const [re, name] of patterns) {
    if (re.test(sample)) return name;
  }
  return fallback;
}

const EMAIL_RE =
  /(?:mailto:)?([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/g;

function scoreEmail(email: string): number {
  const e = email.toLowerCase();
  if (/noreply|no-reply|donotreply|sentry|wixpress|example\.com|domain\.com|email\.com|test@/i.test(e)) return 0.1;
  if (/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/i.test(e)) return 0;
  if (/support@|hello@|info@|contact@|sales@|orders@|help@/i.test(e)) return 0.92;
  return 0.75;
}

async function fetchPage(url: string): Promise<string> {
  const uas = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  ];
  let lastErr = "fetch failed";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const origin = new URL(url).origin;
      const res = await fetch(url, {
        redirect: "follow",
        headers: {
          "User-Agent": uas[attempt % uas.length]!,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          "Upgrade-Insecure-Requests": "1",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          Referer: origin + "/",
        },
        signal: AbortSignal.timeout(16_000),
      });
      const html = await res.text();
      const low = html.slice(0, 5000).toLowerCase();
      const challenged =
        low.includes("just a moment") ||
        low.includes("cf-browser-verification") ||
        low.includes("_cf_chl") ||
        low.includes("verify you are human") ||
        low.includes("checking your browser");
      if ((challenged || res.status >= 400) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
        continue;
      }
      if (!res.ok && !html) throw new Error(`HTTP ${res.status}`);
      return html;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "fetch failed";
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw new Error(lastErr);
}

function stripPopups(html: string): string {
  const keywords = [
    "cookie", "consent", "gdpr", "newsletter", "popup", "pop-up", "modal",
    "overlay", "campaign", "promo", "discount", "klaviyo", "privy", "optin",
    "subscribe", "exit-intent", "age-gate", "announcement", "wisepops",
  ];
  // Lightweight tag strip via regex (no DOM on server edge)
  let out = html;
  for (const k of keywords) {
    const re = new RegExp(
      `<[^>]+(?:id|class)=["'][^"']*${k}[^"']*["'][^>]*>[\\s\\S]*?<\\/[^>]+>`,
      "gi",
    );
    out = out.replace(re, " ");
  }
  out = out.replace(/<script[\\s\\S]*?<\\/script>/gi, " ");
  out = out.replace(/<style[\\s\\S]*?<\\/style>/gi, " ");
  return out;
}

function emailsFromHtml(html: string, source: string, country: string): EmailHit[] {
  const found = new Map<string, EmailHit>();
  const cleaned = stripPopups(html)
    .replace(/[a-zA-Z0-9._%+\-]+\s*\[\s*at\s*\]\s*[a-zA-Z0-9.\-]+\s*\[\s*dot\s*\]\s*[a-zA-Z]{2,}/gi, (m) =>
      m.replace(/\s*\[\s*at\s*\]\s*/i, "@").replace(/\s*\[\s*dot\s*\]\s*/gi, "."),
    )
    .replace(/[a-zA-Z0-9._%+\-]+\s+at\s+[a-zA-Z0-9.\-]+\s+dot\s+[a-zA-Z]{2,}/gi, (m) =>
      m.replace(/\s+at\s+/i, "@").replace(/\s+dot\s+/gi, "."),
    );

  let m: RegExpExecArray | null;
  const re = new RegExp(EMAIL_RE.source, "gi");
  while ((m = re.exec(cleaned))) {
    const email = (m[1] || "").toLowerCase();
    if (!email || email.length > 80) continue;
    const conf = scoreEmail(email);
    if (conf < 0.5) continue;
    const prev = found.get(email);
    if (!prev || prev.confidence < conf) {
      found.set(email, {
        email,
        confidence: conf,
        role: /support|help|contact|info|hello|sales|orders/i.test(email) ? "store-contact" : "public",
        context: country,
        source,
        name: "",
        country,
      });
    }
  }
  return [...found.values()];
}

/** Paths commonly exposing contact emails on Shopify stores */
const CONTACT_PATHS = [
  "/pages/contact",
  "/pages/contact-us",
  "/contact",
  "/pages/support",
  "/pages/customer-service",
  "/pages/about",
  "/pages/about-us",
  "/policies/contact-information",
  "/pages/help",
  "/policies/privacy-policy",
];
const HOME_PATHS = ["/"];
const EXTRA_PATHS = [...CONTACT_PATHS, ...HOME_PATHS];

export async function extractShopifyStore(baseUrl: string): Promise<{
  url: string;
  country: string;
  emails: EmailHit[];
  shopifyLikely: boolean;
}> {
  let root: URL;
  try {
    root = new URL(baseUrl.includes("://") ? baseUrl : `https://${baseUrl}`);
  } catch {
    throw new Error(`Invalid URL: ${baseUrl}`);
  }
  const origin = root.origin;
  const hostCountry = countryFromHost(root.hostname);
  let country = hostCountry;
  let shopifyLikely = root.hostname.includes("myshopify.com");
  const merged = new Map<string, EmailHit>();

  const pathsToTry = [...CONTACT_PATHS];
  // homepage only as fallback when contact pages yield nothing
  let usedHome = false;
  for (const path of pathsToTry) {
    const url = path === "/" ? origin : `${origin}${path}`;
    try {
      const html = await fetchPage(url);
      if (/cdn\.shopify\.com|Shopify\.theme|myshopify\.com/i.test(html)) shopifyLikely = true;
      country = countryFromHtml(html, country);
      for (const hit of emailsFromHtml(html, url, country)) {
        const prev = merged.get(hit.email);
        if (!prev || prev.confidence < hit.confidence) merged.set(hit.email, { ...hit, country });
      }
    } catch {
      /* try next path */
    }
  }

  return {
    url: origin,
    country,
    emails: [...merged.values()].sort((a, b) => b.confidence - a.confidence),
    shopifyLikely,
  };
}

export async function extractShopifyBatch(urls: string[]): Promise<{
  hits: EmailHit[];
  byCountry: Record<string, number>;
  stores: number;
  failures: string[];
}> {
  const list = urls.slice(0, 40); // per job chunk
  const merged = new Map<string, EmailHit>();
  const byCountry: Record<string, number> = {};
  const failures: string[] = [];
  let stores = 0;

  for (const url of list) {
    try {
      const result = await extractShopifyStore(url);
      stores += 1;
      for (const hit of result.emails) {
        const key = hit.email.toLowerCase();
        const prev = merged.get(key);
        if (!prev || prev.confidence < hit.confidence) merged.set(key, hit);
      }
    } catch (err) {
      failures.push(`${url}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  for (const hit of merged.values()) {
    const c = hit.country || "Unknown";
    byCountry[c] = (byCountry[c] || 0) + 1;
  }

  return {
    hits: [...merged.values()].sort((a, b) => (a.country || "").localeCompare(b.country || "") || b.confidence - a.confidence),
    byCountry,
    stores,
    failures: failures.slice(0, 30),
  };
}

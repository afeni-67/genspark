import type { EmailHit, ExtractMode } from "./types";

const EMAIL_RE =
  /\b[a-zA-Z0-9](?:[a-zA-Z0-9._%+-]{0,62}[a-zA-Z0-9])?@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z]{2,24})+\b/g;

const BAD_TLD = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "css",
  "js",
  "map",
  "woff",
  "woff2",
  "ttf",
  "ico",
  "html",
  "htm",
  "php",
  "pdf",
]);

const BAD_DOMAIN =
  /(^|\.)(example\.(com|org|net)|domain\.com|email\.com|sentry\.io|wixpress\.com|schema\.org|localhost|yourdomain\.com|company\.com|email\.tld)$/i;

const CRAWL_HINT = /(contact|about|team|editorial|staff|board|author|people|directory)/i;

export type ExtractResult = {
  hits: EmailHit[];
  pdfs: string[];
  pages: string[];
  title: string;
};

function decodeNoise(input: string): string {
  const bracketed = input
    .replace(/&#0*64;|&#x0*40;|&commat;/gi, "@")
    .replace(/&#0*46;|&#x0*2e;/gi, ".")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\[at\]|\(at\)|\{at\}/gi, "@")
    .replace(/\[dot\]|\(dot\)|\{dot\}/gi, ".")
    .replace(/\s*@\s*/g, "@")
    .replace(/([a-z0-9-])\s+\.\s+(?=[a-z]{2})/gi, "$1.");
  return bracketed.replace(
    /([a-z0-9._%+-]{1,64})\s+(?:at)\s+((?:[a-z0-9-]+\s+(?:dot)\s+)+[a-z]{2,24})/gi,
    (_, local: string, domain: string) => `${local}@${domain.replace(/\s+dot\s+/gi, ".")}`,
  );
}

function visibleText(html: string): string {
  return decodeNoise(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "),
  );
}

function titleOf(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? visibleText(m[1]).slice(0, 180) : "";
}

function isPublicHttp(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
    if (h === "0.0.0.0" || h === "::1" || h === "[::1]") return false;
    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a === 10 || a === 127 || a === 0) return false;
      if (a === 169 && b === 254) return false;
      if (a === 192 && b === 168) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function scoreEmail(email: string): { ok: boolean; confidence: number; role: string } {
  const e = email.toLowerCase().replace(/[),.;:]+$/g, "");
  const at = e.lastIndexOf("@");
  if (at < 1) return { ok: false, confidence: 0, role: "" };
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  const labels = domain.split(".");
  const tld = labels[labels.length - 1] || "";
  if (labels.length < 2 || BAD_TLD.has(tld) || tld.length < 2) return { ok: false, confidence: 0, role: "" };
  if (BAD_DOMAIN.test(domain)) return { ok: false, confidence: 0, role: "" };
  // Journal office / editorial board — not paper authors
  if (/^(editor|editors|editorial|office|info|contact|admin|support|noreply|no-reply|submission|submissions|desk|publisher|copyright|help|mailer|newsletter|ijetrm)$/i.test(local)) {
    return { ok: false, confidence: 0, role: "" };
  }
  if (local.length > 64 || domain.length > 120) return { ok: false, confidence: 0, role: "" };
  if (/\.(png|jpe?g|gif|svg|css|js|webp)$/i.test(e)) return { ok: false, confidence: 0, role: "" };

  let confidence = 0.74;
  if (/\.(edu|ac|gov)(\.[a-z]{2})?$/.test(domain) || domain.includes(".edu.")) confidence += 0.14;
  if (local.includes(".")) confidence += 0.04;

  let role = "contact";
  if (/(noreply|no-reply|donotreply|mailer-daemon|bounce)/.test(local)) {
    role = "system";
    confidence -= 0.4;
  } else if (/(editor|editorial)/.test(local)) role = "editor";
  else if (/(submit|submission|manuscript)/.test(local)) role = "submission";
  else if (/(info|hello|contact|office)/.test(local)) role = "desk";
  else role = "author";

  return { ok: confidence >= 0.45, confidence: Math.max(0, Math.min(0.99, confidence)), role };
}

function guessName(context: string, email: string): string {
  const before = context.split(email)[0] ?? "";
  const named = before.match(/([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\s*[<(,]?\s*$/);
  if (named) return named[1];
  const local = email.split("@")[0] ?? "";
  if (!/^[a-z]+[._-][a-z]+$/i.test(local)) return "";
  return local
    .split(/[._-]/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

function roleFromContext(role: string, beforeRaw: string): string {
  const segment = (beforeRaw.split(EMAIL_RE).pop() ?? beforeRaw).toLowerCase();
  const keys: Array<[string, string]> = [
    ["corresponding", "corresponding"],
    ["submission", "submission"],
    ["editor", "editor"],
  ];
  let best = role;
  let bestAt = -1;
  for (const [needle, label] of keys) {
    const at = segment.lastIndexOf(needle);
    if (at > bestAt) {
      bestAt = at;
      best = label;
    }
  }
  return bestAt < 0 ? role : best;
}

export function extractFromText(text: string, source: string, mode: ExtractMode): EmailHit[] {
  const clean = decodeNoise(text || "");
  const found = new Map<string, EmailHit>();
  const re = new RegExp(EMAIL_RE.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean))) {
    const raw = match[0];
    const scored = scoreEmail(raw);
    if (!scored.ok) continue;
    if (mode === "emails-only" && (scored.role === "system" || scored.confidence < 0.55)) continue;
    const email = raw.toLowerCase();
    const beforeRaw = clean.slice(Math.max(0, match.index - 90), match.index);
    const start = Math.max(0, match.index - 72);
    const context = clean.slice(start, match.index + raw.length + 72).replace(/\s+/g, " ").trim();
    const hit: EmailHit = {
      email,
      confidence: Number(scored.confidence.toFixed(2)),
      role: roleFromContext(scored.role, beforeRaw),
      context,
      source,
      name: guessName(context, email),
    };
    const prev = found.get(email);
    if (!prev || prev.confidence < hit.confidence) found.set(email, hit);
  }
  return [...found.values()].sort((a, b) => b.confidence - a.confidence || a.email.localeCompare(b.email));
}

function pdfsAndLinks(html: string, base: string): { hrefs: string[]; pdfs: string[] } {
  const hrefs: string[] = [];
  const pdfs: string[] = [];
  const re = /href\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const abs = new URL(m[1], base).href.split("#")[0];
      if (!isPublicHttp(abs)) continue;
      if (/\.pdf($|\?)/i.test(abs) || /citation_pdf_url/i.test(m[1]) || /\/issues\/files\//i.test(abs)) pdfs.push(abs);
      else hrefs.push(abs);
    } catch {
      /* ignore bad hrefs */
    }
  }
  const meta = html.match(/citation_pdf_url"\s+content="([^"]+)"/i);
  if (meta) {
    try {
      const abs = new URL(meta[1], base).href;
      if (isPublicHttp(abs)) pdfs.push(abs);
    } catch {
      /* ignore */
    }
  }
  // Bare PDF URLs in markup (WordPress journals often embed them this way)
  const bare = html.matchAll(/https?:\/\/[^\s"'<>]+\.pdf/gi);
  for (const bm of bare) {
    const abs = bm[0].replace(/[),.;]+$/, "");
    if (isPublicHttp(abs)) pdfs.push(abs);
  }
  return { hrefs: [...new Set(hrefs)], pdfs: [...new Set(pdfs)] };
}

async function fetchPage(url: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "user-agent": "GensparkExtractor/1.0 (+research; contact via workspace)",
        accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
      },
    });
    if (!res.ok) throw new Error(`Page returned ${res.status}`);
    const buf = await res.arrayBuffer();
    const slice = buf.byteLength > 700_000 ? buf.slice(0, 700_000) : buf;
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  } finally {
    clearTimeout(timer);
  }
}

export async function extractSource(input: {
  text?: string;
  url?: string;
  mode: ExtractMode;
}): Promise<ExtractResult> {
  const pages: string[] = [];
  const blobs: { source: string; text: string }[] = [];
  const pdfs = new Set<string>();
  let title = "";

  if (input.text?.trim()) blobs.push({ source: "pasted text", text: input.text });

  const url = (input.url || "").trim();
  if (url) {
    if (!isPublicHttp(url)) throw new Error("That address is not a public http(s) page.");
    const html = await fetchPage(url);
    pages.push(url);
    title = titleOf(html);
    const host = new URL(url).host;
    const discovered = pdfsAndLinks(html, url);
    discovered.pdfs.forEach((p) => pdfs.add(p));

    // Paper PDFs are the source of truth for author emails.
    // Preview cannot parse PDF binary; it records PDF links for GitHub workers
    // and only falls back to HTML if no PDFs were found (and the page is not editorial).
    if (pdfs.size === 0) {
      const path = new URL(url).pathname.toLowerCase();
      if (!/editorial|about|board|committee|contact/.test(path)) {
        blobs.push({ source: url, text: visibleText(html) });
      }
      const extra = discovered.hrefs
        .filter((h) => {
          try {
            return new URL(h).host === host && CRAWL_HINT.test(new URL(h).pathname);
          } catch {
            return false;
          }
        })
        .slice(0, 4);
      for (const href of extra) {
        try {
          const page = await fetchPage(href);
          pages.push(href);
          if (!title) title = titleOf(page);
          blobs.push({ source: href, text: visibleText(page) });
          pdfsAndLinks(page, href).pdfs.forEach((p) => pdfs.add(p));
        } catch {
          /* ignore */
        }
      }
    }
  }

  const hits = new Map<string, EmailHit>();
  for (const blob of blobs) {
    for (const hit of extractFromText(blob.text, blob.source, input.mode)) {
      const prev = hits.get(hit.email);
      if (!prev || prev.confidence < hit.confidence) hits.set(hit.email, hit);
    }
  }

  return {
    hits: [...hits.values()].sort((a, b) => b.confidence - a.confidence || a.email.localeCompare(b.email)),
    pdfs: [...pdfs].slice(0, 40),
    pages,
    title,
  };
}

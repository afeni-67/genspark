/**
 * Journal identification + archive/issue discovery.
 * Optimized for OJS and WordPress journals like IJETRM (?volume=Month~Year + PDF files).
 * Extraction targets paper PDFs, not editorial-board pages.
 */
import type { JournalArchive, JournalIssue, JournalProbe } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

function abs(base: string, href: string): string {
  try {
    return new URL(href, base).toString().split("#")[0]!;
  } catch {
    return href;
  }
}

function isPublicHttp(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
    return true;
  } catch {
    return false;
  }
}

const BROWSER_UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0",
];

async function fetchText(url: string): Promise<{ html: string; finalUrl: string; status: number }> {
  let lastStatus = 0;
  let lastHtml = "";
  let lastUrl = url;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ua = BROWSER_UAS[attempt % BROWSER_UAS.length]!;
    try {
      const origin = new URL(url).origin;
      const res = await fetch(url, {
        redirect: "follow",
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "Upgrade-Insecure-Requests": "1",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          Referer: origin + "/",
        },
        signal: AbortSignal.timeout(18_000),
      });
      lastStatus = res.status;
      lastHtml = await res.text();
      lastUrl = res.url || url;
      if (isChallenge(lastHtml) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1) + Math.random() * 400));
        continue;
      }
      return { html: lastHtml, finalUrl: lastUrl, status: lastStatus };
    } catch {
      if (attempt === 3) break;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  return { html: lastHtml, finalUrl: lastUrl, status: lastStatus || 0 };
}

function isChallenge(html: string): boolean {
  const h = html.slice(0, 6000).toLowerCase();
  return (
    h.includes("one moment, please") ||
    h.includes("just a moment") ||
    h.includes("checking your browser") ||
    h.includes("cf-browser-verification") ||
    h.includes("cf-challenge") ||
    h.includes("attention required") ||
    h.includes("_cf_chl") ||
    h.includes("verify you are human") ||
    h.includes("enable javascript and cookies") ||
    h.includes("captcha-delivery") ||
    h.includes("px-captcha") ||
    h.includes("challenge-platform") ||
    (h.includes("cloudflare") && (h.includes("ray id") || h.includes("challenge")))
  );
}

function titleOf(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return "";
  return m[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}

function detectPlatform(html: string, url: string): JournalProbe["platform"] {
  const lower = html.toLowerCase();
  const host = (() => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  if (
    lower.includes("pkp-lib") ||
    lower.includes("ojs-") ||
    lower.includes("open journal systems") ||
    /\/index\.php\/[^/]+\/issue\//i.test(url)
  ) {
    return "ojs";
  }
  if (host.includes("wiley") || lower.includes("onlinelibrary.wiley")) return "wiley";
  if (host.includes("elsevier") || host.includes("sciencedirect")) return "elsevier";
  if (host.includes("springer") || host.includes("link.springer")) return "springer";
  // WordPress journals with monthly volume query (e.g. ijetrm.com)
  if (/\?volume=/i.test(html) || /[?&]volume=/i.test(url) || /\/issues\/files\//i.test(html)) {
    return "generic";
  }
  if (/journal|issn|editorial board|volume\s+\d+/i.test(html)) return "generic";
  return "unknown";
}

function extractLinks(html: string, base: string): { href: string; text: string }[] {
  const out: { href: string; text: string }[] = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const href = abs(base, m[1]!);
    const text = m[2]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (href.startsWith("http") || href.startsWith("?")) {
      out.push({ href: href.startsWith("?") ? abs(base, href) : href, text });
    }
  }
  return out;
}

/** IJETRM-style: ?volume=November~2025 */
function volumeIssuesFromHtml(html: string, base: string): JournalIssue[] {
  const issues: JournalIssue[] = [];
  const seen = new Set<string>();
  const re = /[?&]volume=([A-Za-z]+)~(20\d{2})/g;
  let m: RegExpExecArray | null;
  const origin = (() => {
    try {
      const u = new URL(base);
      return `${u.origin}/issue/`;
    } catch {
      return base;
    }
  })();
  while ((m = re.exec(html))) {
    const month = m[1]!;
    const year = m[2]!;
    const key = `${month.toLowerCase()}~${year}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const url = `${origin}?volume=${month}~${year}`;
    issues.push({
      id: `vol-${hashStr(key).toString(36)}`,
      title: `${month} ${year}`,
      url,
      year,
      number: month,
    });
  }
  // Sort newest first (year desc, month approximate)
  const monthOrder = "january,february,march,april,may,june,july,august,september,october,november,december";
  issues.sort((a, b) => {
    const ya = Number(a.year || 0);
    const yb = Number(b.year || 0);
    if (ya !== yb) return yb - ya;
    return monthOrder.indexOf((b.number || "").toLowerCase()) - monthOrder.indexOf((a.number || "").toLowerCase());
  });
  return issues;
}

function issueFromLink(link: { href: string; text: string }, index: number): JournalIssue | null {
  const href = link.href;
  const text = link.text || href;
  // Skip obvious non-issue links
  if (/\/(login|register|search|cart|checkout|privacy|terms|contact)\b/i.test(href)) return null;
  // OJS: /issue/view/123 with "Vol. 11 No. 4 (2026)"
  if (/\/issue\/view\/\d+/i.test(href)) {
    const vol = text.match(/\bVol\.?\s*(\d+)/i)?.[1];
    const num = text.match(/\bNo\.?\s*([\dA-Za-z]+)/i)?.[1];
    const year = text.match(/\b(19|20)\d{2}\b/)?.[0];
    return {
      id: `ojs-${Math.abs(hashStr(href)).toString(36)}`,
      title: text.slice(0, 160) || `Issue ${index + 1}`,
      url: href.split("?")[0]!.split("#")[0]!,
      volume: vol,
      number: num,
      year,
    };
  }
  if (/[?&]volume=/i.test(href)) {
    const vm = href.match(/[?&]volume=([^&]+)/i);
    const raw = decodeURIComponent(vm?.[1] || "").replace(/~/g, " ");
    return {
      id: `iss-${index}-${Math.abs(hashStr(href)).toString(36)}`,
      title: raw || text.slice(0, 120),
      url: href.split("#")[0]!,
      year: raw.match(/20\d{2}/)?.[0],
    };
  }
  if (!/\/issue\/view\//i.test(href) && !/\/issues?\//i.test(href) && !/vol(ume)?[\/_-]?\d+/i.test(href)) {
    if (!/\b(vol\.?\s*\d+|volume\s*\d+|issue\s*\d+|no\.?\s*\d+)\b/i.test(text)) return null;
  }
  // Skip pure editorial / about / contact pages
  if (/editorial|about-us|contact|board|committee|privacy|terms/i.test(href)) return null;
  const vol = text.match(/\b(?:vol\.?|volume)\s*(\d+)\b/i)?.[1];
  const num = text.match(/\b(?:no\.?|number|issue)\s*(\d+)\b/i)?.[1];
  const year = text.match(/\b(19|20)\d{2}\b/)?.[0];
  return {
    id: `iss-${index}-${Math.abs(hashStr(href)).toString(36)}`,
    title: text.slice(0, 160) || `Issue ${index + 1}`,
    url: href.split("?")[0]!.split("#")[0]!,
    volume: vol,
    number: num,
    year,
  };
}

function dedupeIssues(issues: JournalIssue[]): JournalIssue[] {
  const seen = new Set<string>();
  const out: JournalIssue[] = [];
  for (const iss of issues) {
    const key = iss.url.replace(/\/$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(iss);
  }
  return out;
}

function groupByYear(issues: JournalIssue[]): JournalArchive[] {
  const map = new Map<string, JournalIssue[]>();
  for (const iss of issues) {
    const y = iss.year || "Unknown";
    if (!map.has(y)) map.set(y, []);
    map.get(y)!.push(iss);
  }
  return [...map.entries()]
    .sort((a, b) => Number(b[0]) - Number(a[0]))
    .map(([year, list], i) => ({
      id: `arch-year-${year}-${i}`,
      title: `Archive ${year}`,
      url: list[0]?.url || "",
      issues: list,
    }));
}

function normalizeJournalUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase();
    // User often types rael.ua.es; live OJS is raei.ua.es (Alicante Journal of English Studies)
    if (host === "rael.ua.es" || host === "www.rael.ua.es") {
      u.hostname = "raei.ua.es";
      return u.toString();
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}


async function groqMapJournal(seedUrl: string, htmlSnippet: string, linkHints: { href: string; text: string }[]): Promise<{
  issues: JournalIssue[];
  notes: string;
}> {
  const key = process.env.GROQ_API_KEY || (process.env.GROQ_API_KEYS || "").split(",")[0]?.trim();
  if (!key) return { issues: [], notes: "" };
  const body = {
    model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
    temperature: 0.15,
    max_tokens: 900,
    messages: [
      {
        role: "system",
        content:
          "You map academic journal sites. Return JSON only: {issues:[{title,url}], notes:string}. Prefer /issue/view/ and volume URLs. Never invent hosts.",
      },
      {
        role: "user",
        content: JSON.stringify({
          seedUrl,
          htmlSnippet: htmlSnippet.slice(0, 6000),
          links: linkHints.slice(0, 60),
        }).slice(0, 12000),
      },
    ],
  };
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35_000),
    });
    if (!res.ok) return { issues: [], notes: `groq ${res.status}` };
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content || "";
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { issues: [], notes: "" };
    const parsed = JSON.parse(m[0]) as { issues?: { title?: string; url?: string }[]; notes?: string };
    const issues: JournalIssue[] = [];
    for (const [i, row] of (parsed.issues || []).entries()) {
      if (!row?.url || !isPublicHttp(row.url)) continue;
      issues.push({
        id: `groq-${hashStr(row.url)}-${i}`,
        title: (row.title || row.url).slice(0, 160),
        url: row.url,
        year: undefined,
      });
    }
    return { issues, notes: String(parsed.notes || "").slice(0, 200) };
  } catch {
    return { issues: [], notes: "" };
  }
}

export async function probeJournal(rawUrl: string): Promise<JournalProbe> {
  const url = normalizeJournalUrl(rawUrl).replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");

  if (!isPublicHttp(url)) {
    return {
      url,
      title: "",
      platform: "unknown",
      crawlable: false,
      reason: "URL must be a public http(s) journal page.",
      archives: [],
      issues: [],
    };
  }

  let html = "";
  let finalUrl = url;
  let status = 0;
  try {
    const res = await fetchText(url);
    html = res.html;
    finalUrl = res.finalUrl;
    status = res.status;
  } catch (err) {
    return {
      url,
      title: "",
      platform: "unknown",
      crawlable: false,
      reason: `Could not fetch the page (${err instanceof Error ? err.message : "network error"}).`,
      archives: [],
      issues: [],
    };
  }

  if (status >= 400) {
    return {
      url: finalUrl,
      title: titleOf(html),
      platform: "unknown",
      crawlable: false,
      reason: `HTTP ${status} — the journal page is not reachable.`,
      archives: [],
      issues: [],
    };
  }

  if (isChallenge(html)) {
    return {
      url: finalUrl,
      title: "",
      platform: "unknown",
      crawlable: false,
      reason: "The journal site returned a bot-check page. Wait a moment and try Identify again.",
      archives: [],
      issues: [],
    };
  }

  const title = titleOf(html) || finalUrl;
  const platform = detectPlatform(html, finalUrl);
  const links = extractLinks(html, finalUrl);
  const archives: JournalArchive[] = [];

  // Prefer volume=? month archives (IJETRM and similar WP journals)
  let issues = volumeIssuesFromHtml(html, finalUrl);

  // Also try /issue/ if homepage didn't list volumes
  if (issues.length < 3) {
    try {
      const issueIndex = abs(finalUrl, "/issue/");
      const arch = await fetchText(issueIndex);
      const volIssues = volumeIssuesFromHtml(arch.html, arch.finalUrl);
      issues = dedupeIssues([...issues, ...volIssues]);
    } catch {
      /* ignore */
    }
  }

  // OJS / generic issue links
  if (issues.length < 3) {
    const fromLinks = dedupeIssues(
      links
        .map((l, i) => issueFromLink(l, i))
        .filter((x): x is JournalIssue => Boolean(x)),
    );
    issues = dedupeIssues([...issues, ...fromLinks]);
  }

  // OJS archive is the source of truth — walk archive, archive/2, archive/3…
  const ojsArchive = links.find((l) => /\/issue\/archive/i.test(l.href));
  if (ojsArchive || /\/issue\/view\//i.test(html) || /pkp|open journal systems/i.test(html)) {
    const archBase = (ojsArchive?.href || abs(finalUrl, "issue/archive")).replace(/\/+$/, "");
    const allOjs: JournalIssue[] = [];
    for (let page = 1; page <= 15; page++) {
      const archUrl = page === 1 ? archBase : `${archBase}/${page}`;
      try {
        const arch = await fetchText(archUrl);
        if (isChallenge(arch.html) || arch.status >= 400) break;
        const archLinks = extractLinks(arch.html, arch.finalUrl);
        const pageIssues = dedupeIssues(
          archLinks
            .map((l, i) => issueFromLink(l, i + page * 500))
            .filter((x): x is JournalIssue => Boolean(x) && /\/issue\/view\//i.test(x!.url)),
        );
        if (!pageIssues.length) break;
        const before = allOjs.length;
        for (const iss of pageIssues) {
          if (!allOjs.some((x) => x.url === iss.url)) allOjs.push(iss);
        }
        if (allOjs.length === before) break; // no new issues
      } catch {
        break;
      }
    }
    issues = dedupeIssues([...allOjs, ...issues]);
    if (allOjs.length) {
      // Group by year for the left panel (Archive 2026, Archive 2025, …)
      const byYear = new Map<string, JournalIssue[]>();
      for (const iss of allOjs) {
        const y = iss.year || "Unknown";
        if (!byYear.has(y)) byYear.set(y, []);
        byYear.get(y)!.push(iss);
      }
      for (const [year, list] of [...byYear.entries()].sort((a, b) => Number(b[0]) - Number(a[0]))) {
        archives.push({
          id: `ojs-${year}`,
          title: `Archive ${year}`,
          url: archBase,
          issues: list,
        });
      }
    }
  }

  // Classic archive pages
  const archiveHrefs = links
    .filter(
      (l) =>
        /\/issue\/archive/i.test(l.href) ||
        (/\/archives?/i.test(l.href) && !/wordpress/i.test(l.href)),
    )
    .map((l) => l.href);
  for (const [ai, archUrl] of [...new Set(archiveHrefs)].slice(0, 3).entries()) {
    try {
      const arch = await fetchText(archUrl);
      const volIssues = volumeIssuesFromHtml(arch.html, arch.finalUrl);
      const archLinks = extractLinks(arch.html, arch.finalUrl);
      const linked = archLinks
        .map((l, i) => issueFromLink(l, i + (ai + 1) * 200))
        .filter((x): x is JournalIssue => Boolean(x));
      issues = dedupeIssues([...issues, ...volIssues, ...linked]);
    } catch {
      /* ignore */
    }
  }

  if (issues.length < 8) {
    const groq = await groqMapJournal(
      finalUrl,
      html.slice(0, 6000),
      extractLinks(html, finalUrl).slice(0, 60),
    );
    if (groq.issues.length) {
      issues = dedupeIssues([...issues, ...groq.issues]);
      if (groq.notes) {
        // keep for reason below
      }
    }
  }

  issues = issues.slice(0, 800);
  if (!archives.length) {
    archives.push(...groupByYear(issues));
  }

  const paywalled =
    platform === "wiley" ||
    platform === "elsevier" ||
    platform === "springer" ||
    /cloudflare|captcha|subscribe to access|purchase this article/i.test(html);

  let crawlable = true;
  let reason = "";
  if (paywalled && platform !== "generic" && platform !== "ojs") {
    crawlable = false;
    reason = `Detected ${platform} — often paywalled. Paper PDF crawl is limited.`;
  } else if (issues.length > 0) {
    crawlable = true;
    reason = `Found ${issues.length} issue(s) / volume(s). Extraction pulls emails from paper PDFs inside each issue — not from the editorial board.`;
  } else {
    crawlable = true;
    reason =
      "Could not list issues automatically. You can still extract from this exact URL if it is an issue page with paper PDFs.";
    issues = [
      {
        id: "page-self",
        title: `This page — ${title.slice(0, 80)}`,
        url: finalUrl,
      },
    ];
    archives.push({
      id: "arch-self",
      title: "This page",
      url: finalUrl,
      issues,
    });
  }

  return {
    url: finalUrl,
    title,
    platform,
    crawlable,
    reason,
    archives: archives.length ? archives : groupByYear(issues),
    issues,
    homepage: finalUrl,
  };
}

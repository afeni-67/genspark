/**
 * Instant journal identification + archive/issue discovery.
 * Focused on Open Journal Systems (OJS) and generic academic sites.
 * Results feed the email-extraction matrix workers (one job per issue).
 */
import type { JournalArchive, JournalIssue, JournalProbe } from "./types";

const UA =
  "Mozilla/5.0 (compatible; GensparkJournalProbe/1.0; +https://github.com/afeni-67/genspark)";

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

async function fetchText(url: string): Promise<{ html: string; finalUrl: string; status: number }> {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(18_000),
  });
  const html = await res.text();
  return { html, finalUrl: res.url || url, status: res.status };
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
    lower.includes("/$$$call$$$/") ||
    lower.includes("open journal systems") ||
    /\/index\.php\/[^/]+\/issue\//i.test(url) ||
    host.includes("ojs.")
  ) {
    return "ojs";
  }
  if (host.includes("wiley") || lower.includes("onlinelibrary.wiley")) return "wiley";
  if (host.includes("elsevier") || host.includes("sciencedirect")) return "elsevier";
  if (host.includes("springer") || host.includes("link.springer")) return "springer";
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
    if (href.startsWith("http")) out.push({ href, text });
  }
  return out;
}

function issueFromLink(link: { href: string; text: string }, index: number): JournalIssue | null {
  const href = link.href;
  const text = link.text || href;
  // OJS: /issue/view/123 or /issue/view/12/showToc
  if (!/\/issue\/view\//i.test(href) && !/\/issues?\//i.test(href) && !/vol(ume)?[\/_-]?\d+/i.test(href)) {
    // still accept archive issue labels with volume/number in text
    if (!/\b(vol\.?\s*\d+|volume\s*\d+|issue\s*\d+|no\.?\s*\d+)\b/i.test(text)) return null;
  }
  const vol = text.match(/\b(?:vol\.?|volume)\s*(\d+)\b/i)?.[1];
  const num = text.match(/\b(?:no\.?|number|issue)\s*(\d+)\b/i)?.[1];
  const year = text.match(/\b(19|20)\d{2}\b/)?.[0];
  return {
    id: `iss-${index}-${href.length}-${Math.abs(hashStr(href)).toString(36)}`,
    title: text.slice(0, 160) || `Issue ${index + 1}`,
    url: href.split("?")[0]!,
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

export async function probeJournal(rawUrl: string): Promise<JournalProbe> {
  const url = rawUrl.trim();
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

  const title = titleOf(html) || finalUrl;
  const platform = detectPlatform(html, finalUrl);
  const links = extractLinks(html, finalUrl);

  // Find archive entry points
  const archiveHrefs = links
    .filter(
      (l) =>
        /\/issue\/archive/i.test(l.href) ||
        /\/archives?/i.test(l.href) ||
        /archive/i.test(l.text),
    )
    .map((l) => l.href);

  const uniqueArchiveUrls = [...new Set(archiveHrefs)].slice(0, 4);
  const archives: JournalArchive[] = [];
  let issues: JournalIssue[] = [];

  // Issues linked from the homepage
  issues = dedupeIssues(
    links
      .map((l, i) => issueFromLink(l, i))
      .filter((x): x is JournalIssue => Boolean(x)),
  ).slice(0, 40);

  // Crawl each archive page for a fuller issue list
  for (const [ai, archUrl] of uniqueArchiveUrls.entries()) {
    try {
      const arch = await fetchText(archUrl);
      const archLinks = extractLinks(arch.html, arch.finalUrl);
      const archIssues = dedupeIssues(
        archLinks
          .map((l, i) => issueFromLink(l, i + ai * 100))
          .filter((x): x is JournalIssue => Boolean(x)),
      ).slice(0, 80);
      archives.push({
        id: `arch-${ai}`,
        title: titleOf(arch.html) || `Archive ${ai + 1}`,
        url: arch.finalUrl,
        issues: archIssues,
      });
      issues = dedupeIssues([...issues, ...archIssues]);
    } catch {
      archives.push({
        id: `arch-${ai}`,
        title: `Archive ${ai + 1}`,
        url: archUrl,
        issues: [],
      });
    }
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
    reason = `Detected ${platform} — often paywalled / bot-blocked. Public metadata pages may still work; full TOC crawl is limited.`;
  } else if (platform === "ojs") {
    crawlable = true;
    reason =
      issues.length > 0
        ? `Open Journal Systems site. Found ${issues.length} issue link${issues.length === 1 ? "" : "s"}.`
        : "Open Journal Systems site. Open an archive page or paste a direct issue URL if the list is empty.";
  } else if (issues.length > 0) {
    crawlable = true;
    reason = `Found ${issues.length} issue/archive link${issues.length === 1 ? "" : "s"} on this site.`;
  } else if (platform === "generic" || platform === "unknown") {
    crawlable = true;
    reason =
      "Could not list issues automatically. You can still extract from this exact URL (homepage / about / contact pages often list editors).";
    // Offer the page itself as a synthetic "issue"
    issues = [
      {
        id: "page-self",
        title: `This page — ${title.slice(0, 80)}`,
        url: finalUrl,
      },
    ];
  }

  return {
    url: finalUrl,
    title,
    platform,
    crawlable,
    reason,
    archives,
    issues: issues.slice(0, 120),
    homepage: finalUrl,
  };
}

"""Advanced extraction: HTML crawl, obfuscation, PDF text, scoring.

This replaces the old one-regex pass. Junk filenames, placeholders, and
noreply mail are dropped. Full-detail rows keep name, role, and context.
"""
from __future__ import annotations

import io
import re
from html import unescape
from typing import Iterable
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

try:
    from pypdf import PdfReader
except Exception:  # pragma: no cover
    PdfReader = None  # type: ignore

EMAIL_RE = re.compile(
    r"\b[a-zA-Z0-9](?:[a-zA-Z0-9._%+-]{0,62}[a-zA-Z0-9])?@"
    r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z]{2,24})+\b"
)
BAD_TLD = {
    "png", "jpg", "jpeg", "gif", "svg", "webp", "css", "js", "map",
    "woff", "woff2", "ttf", "ico", "html", "htm", "php", "pdf",
}
BAD_DOMAIN = re.compile(
    r"(^|\.)(example\.(com|org|net)|domain\.com|email\.com|sentry\.io|"
    r"wixpress\.com|schema\.org|localhost|yourdomain\.com|company\.com)$",
    re.I,
)
EDITORIAL_LOCAL = re.compile(
    r"^(editor|editors|editorial|office|info|contact|admin|support|noreply|no-reply|"
    r"submission|submissions|desk|publisher|copyright|help|mailer|newsletter|ijetrm)$",
    re.I,
)
CRAWL_HINT = re.compile(r"contact|about|team|editorial|staff|board|author|people|directory|article|issue|archive|toc", re.I)
UA = "GensparkExtractor/1.1 (+research)"

# Extra patterns for obfuscated / split addresses and mailto links
MAILTO_RE = re.compile(r"mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})", re.I)
# Common JS/CSS obfuscations already handled in _decode; also catch unicode dots



def _decode(text: str) -> str:
    text = unescape(text or "")
    # HTML entities and common anti-scrape encodings
    text = text.replace("&#64;", "@").replace("&#x40;", "@").replace("%40", "@")
    text = text.replace("&#46;", ".").replace("&#x2e;", ".").replace("%2e", ".")
    text = re.sub(r"[\uFF20\uFE6B\u0040]", "@", text)  # fullwidth / small commercial at
    text = re.sub(r"[\uFF0E\u2024\u00B7]", ".", text)  # fullwidth / one-dot-leader / middot
    text = re.sub(r"\[at\]|\(at\)|\{at\}", "@", text, flags=re.I)
    text = re.sub(r"\[dot\]|\(dot\)|\{dot\}", ".", text, flags=re.I)
    text = re.sub(r"\s*@\s*", "@", text)
    text = re.sub(r"([a-z0-9-])\s+\.\s+(?=[a-z]{2})", r"\1.", text, flags=re.I)

    def _spaced(match: re.Match[str]) -> str:
        domain = re.sub(r"\s+dot\s+", ".", match.group(2), flags=re.I)
        return f"{match.group(1)}@{domain}"

    return re.sub(
        r"([a-z0-9._%+-]{1,64})\s+at\s+((?:[a-z0-9-]+\s+dot\s+)+[a-z]{2,24})",
        _spaced,
        text,
        flags=re.I,
    )


def _public(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    if host in {"localhost", "0.0.0.0", "::1"} or host.endswith(".local"):
        return False
    parts = host.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        a, b = int(parts[0]), int(parts[1])
        if a in {0, 10, 127} or (a == 169 and b == 254) or (a == 192 and b == 168) or (a == 172 and 16 <= b <= 31):
            return False
    return True


def _score(email: str) -> tuple[bool, float, str]:
    email = email.lower().rstrip("),.;:")
    if "@" not in email:
        return False, 0, ""
    local, domain = email.rsplit("@", 1)
    labels = domain.split(".")
    tld = labels[-1] if labels else ""
    if len(labels) < 2 or tld in BAD_TLD or len(tld) < 2 or BAD_DOMAIN.search(domain):
        return False, 0, ""
    # Drop journal-office / editorial-board addresses — we want paper authors only
    if EDITORIAL_LOCAL.match(local):
        return False, 0, ""
    confidence = 0.74
    if re.search(r"\.(edu|ac|gov)(\.[a-z]{2})?$", domain) or ".edu." in domain:
        confidence += 0.14
    role = "author"
    if re.search(r"noreply|no-reply|donotreply|mailer-daemon|bounce", local):
        role, confidence = "system", confidence - 0.4
    elif re.search(r"editor|editorial", local):
        role = "editor"
    elif re.search(r"submit|submission|manuscript", local):
        role = "submission"
    elif re.search(r"info|hello|contact|office", local):
        role = "desk"
    return confidence >= 0.45, max(0, min(0.99, confidence)), role


def _name(context: str, email: str) -> str:
    before = context.split(email)[0]
    named = re.search(r"([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\s*[<(,]?\s*$", before)
    if named:
        return named.group(1)
    local = email.split("@")[0]
    if re.fullmatch(r"[a-z]+[._-][a-z]+", local, re.I):
        return " ".join(part.capitalize() for part in re.split(r"[._-]", local))
    return ""


def extract_from_text(text: str, source: str, mode: str) -> list[dict]:
    clean = _decode(text)
    found: dict[str, dict] = {}
    for match in EMAIL_RE.finditer(clean):
        raw = match.group(0)
        ok, confidence, role = _score(raw)
        if not ok:
            continue
        if mode == "emails-only" and (role == "system" or confidence < 0.55):
            continue
        email = raw.lower()
        start = max(0, match.start() - 72)
        context = re.sub(r"\s+", " ", clean[start : match.end() + 72]).strip()
        before_raw = clean[max(0, match.start() - 90) : match.start()]
        segment = EMAIL_RE.split(before_raw)[-1].lower()
        best, best_at = role, -1
        for needle, label in (("corresponding", "corresponding"), ("submission", "submission"), ("editor", "editor")):
            at = segment.rfind(needle)
            if at >= best_at and at >= 0:
                best, best_at = label, at
        if best_at >= 0:
            role = best
        hit = {
            "email": email,
            "confidence": round(confidence, 2),
            "role": role,
            "context": context,
            "source": source,
            "name": _name(context, email),
        }
        prev = found.get(email)
        if not prev or prev["confidence"] < hit["confidence"]:
            found[email] = hit
    return sorted(found.values(), key=lambda hit: (-hit["confidence"], hit["email"]))


def _fetch(url: str) -> tuple[bytes, str]:
    response = requests.get(
        url,
        timeout=20,
        headers={"User-Agent": UA, "Accept": "text/html,application/pdf,*/*"},
    )
    response.raise_for_status()
    return response.content, response.headers.get("Content-Type", "")


def _pdf_text(data: bytes) -> str:
    if not PdfReader or not data.startswith(b"%PDF"):
        return ""
    try:
        reader = PdfReader(io.BytesIO(data))
    except Exception:
        return ""
    parts = []
    for page in reader.pages[:40]:
        try:
            parts.append(page.extract_text() or "")
        except Exception:
            continue
    return "\n".join(parts)



def _issue_pdf_urls(start_url: str, html: str) -> list[str]:
    """Collect every paper PDF on an issue page, following pg=/page= pagination."""
    found: list[str] = []
    seen_pages: set[str] = set()
    queue = [start_url]
    pages_html = {start_url: html}

    def pdfs_in(blob: str, base: str) -> list[str]:
        out: list[str] = []
        soup = BeautifulSoup(blob, "html.parser")
        for anchor in soup.find_all("a", href=True):
            href = urljoin(base, anchor["href"]).split("#")[0]
            if not _public(href):
                continue
            path = href.lower().split("?")[0]
            if path.endswith(".pdf") or "/issues/files/" in path or "citation_pdf_url" in href:
                out.append(href)
        for m in re.finditer(r"https?://[^\s<>'\"]+\.pdf", blob, re.I):
            href = m.group(0).rstrip(").,;")
            if _public(href):
                out.append(href)
        return out

    def page_links(blob: str, base: str) -> list[str]:
        links: list[str] = []
        # ?pg=2 / &pg=2 / page=2 / paged=2
        for m in re.finditer(r"""(?:href=["'])([^"']*(?:[?&](?:pg|page|paged)=\d+)[^"']*)["']""", blob, re.I):
            href = urljoin(base, m.group(1).replace("&amp;", "&")).split("#")[0]
            if _public(href):
                links.append(href)
        for m in re.finditer(r"""[?&]((?:pg|page|paged)=\d+)""", blob, re.I):
            # build from start_url
            from urllib.parse import urlparse, parse_qs, urlencode, urlunparse
            u = urlparse(base)
            q = parse_qs(u.query)
            key, val = m.group(1).split("=", 1)
            q[key] = [val]
            # drop other page keys
            for k in list(q):
                if k.lower() in {"pg", "page", "paged"} and k != key:
                    q.pop(k, None)
            new_q = urlencode({k: v[0] for k, v in q.items()})
            links.append(urlunparse((u.scheme, u.netloc, u.path, u.params, new_q, "")))
        return list(dict.fromkeys(links))

    while queue and len(seen_pages) < 30:
        page_url = queue.pop(0)
        key = page_url.replace("http://", "https://").rstrip("/").lower()
        if key in seen_pages:
            continue
        seen_pages.add(key)
        if page_url in pages_html:
            blob = pages_html[page_url]
        else:
            try:
                data, ctype = _fetch(page_url)
            except Exception:
                continue
            if data[:4] == b"%PDF" or "pdf" in (ctype or "").lower():
                found.append(page_url)
                continue
            blob = data.decode("utf-8", "ignore")
        found.extend(pdfs_in(blob, page_url))
        for link in page_links(blob, page_url):
            k2 = link.replace("http://", "https://").rstrip("/").lower()
            if k2 not in seen_pages:
                queue.append(link)

    return list(dict.fromkeys(found))


def extract_source(text: str = "", url: str = "", mode: str = "emails-only") -> dict:
    """Prefer paper PDFs. HTML body is secondary so editorial-board pages do not dominate."""
    blobs: list[tuple[str, str]] = []
    pdfs: list[str] = []
    pages: list[str] = []
    title = ""
    if text.strip():
        blobs.append(("pasted text", text))
    if url:
        if not _public(url):
            raise ValueError("That address is not a public http(s) page.")
        data, ctype = _fetch(url)
        pages.append(url)
        if "pdf" in ctype.lower() or data[:4] == b"%PDF":
            blobs.append((url, _pdf_text(data)))
            pdfs.append(url)
        else:
            html = data.decode("utf-8", "ignore")
            soup = BeautifulSoup(html, "html.parser")
            for tag in soup(["script", "style"]):
                tag.decompose()
            if soup.title and soup.title.string:
                title = soup.title.string.strip()[:180]
            host = urlparse(url).netloc

            # 1) Every paper PDF on this issue, including pg=/page= pagination
            pdfs = _issue_pdf_urls(url, html)

            # 2) Download paper PDFs and extract text (authors live here)
            for pdf in pdfs:
                try:
                    pdata, _ = _fetch(pdf)
                    blobs.append((pdf, _pdf_text(pdata)))
                    pages.append(pdf)
                except Exception:
                    continue

            # 4) Only if almost no PDF text was recovered, fall back lightly to HTML
            #    (still skips pure editorial-looking paths when possible)
            pdf_text_len = sum(len(b[1]) for b in blobs if b[0].lower().endswith(".pdf") or "/issues/files/" in b[0].lower())
            if pdf_text_len < 80:
                path_l = urlparse(url).path.lower()
                if not re.search(r"editorial|about|board|committee|contact-us", path_l):
                    blobs.append((url, soup.get_text(" ", strip=True)))

    hits: dict[str, dict] = {}
    for source, blob in blobs:
        for hit in extract_from_text(blob, source, mode):
            prev = hits.get(hit["email"])
            if not prev or prev["confidence"] < hit["confidence"]:
                hits[hit["email"]] = hit
    ordered = sorted(hits.values(), key=lambda hit: (-hit["confidence"], hit["email"]))
    return {
        "hits": ordered,
        "pdfs": list(dict.fromkeys(pdfs)),
        "pages": pages,
        "title": title,
    }


def merge(groups: Iterable[list[dict]]) -> list[dict]:
    hits: dict[str, dict] = {}
    for group in groups:
        for hit in group:
            prev = hits.get(hit["email"])
            if not prev or prev["confidence"] < hit["confidence"]:
                hits[hit["email"]] = hit
    return sorted(hits.values(), key=lambda hit: (-hit["confidence"], hit["email"]))

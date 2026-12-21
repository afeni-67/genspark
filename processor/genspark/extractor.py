"""Advanced extraction: HTML crawl, obfuscation, PDF text, scoring.

This replaces the old one-regex pass. Junk filenames, placeholders, and
noreply mail are dropped. Full-detail rows keep name, role, and context.
"""
from __future__ import annotations

import io
import re
from html import unescape
from typing import Iterable
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

try:
    from pypdf import PdfReader
except Exception:  # pragma: no cover
    PdfReader = None  # type: ignore

EMAIL_RE = re.compile(
    r"\b[a-zA-Z0-9](?:[a-zA-Z0-9._%+-]{0,62}[a-zA-Z0-9])?@"
    r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,24}\b"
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

def _clean_url(u: str) -> str:
    return re.sub(r"[\u200b-\u200d\u2060\ufeff]", "", (u or "").strip())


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
    # Drop pure journal-office addresses; keep person-like locals even on journal domains
    if EDITORIAL_LOCAL.match(local) and not re.search(r"[._-][a-z]", local):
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


_NAME_STOP = {
    "abstract", "keywords", "journal", "article", "research", "review", "university", "college",
    "institute", "school", "faculty", "department", "division", "center", "centre", "professor",
    "lecturer", "teacher", "student", "author", "authors", "corresponding", "email", "e-mail",
    "mail", "orcid", "editor", "editorial", "board", "volume", "vol", "issue", "issn", "doi",
    "published", "copyright", "received", "accepted", "available", "online", "introduction",
    "conclusion", "references", "figure", "table", "english", "language", "studies", "saudi",
    "arabia", "united", "states", "america", "emirates", "philippines", "oman", "spain", "russia",
    "development",     "london", "page", "kingdom", "publishing", "publisher", "jlds",
    "computer", "science", "engineering", "management", "quality", "defense", "mechanism",
    "mechanisms", "strategy", "strategies", "approach", "approaches", "equipment",
    "organizational", "agility", "enterprise", "enterprises", "transfer", "data",
    "security", "sandbox", "shell", "california", "york", "jersey", "india", "china",
    "using", "towards", "through", "between", "within", "without", "under", "over",
    "analysis", "design", "implementation", "system", "systems", "framework", "model",
    "models", "method", "methods", "results", "conclusion", "introduction", "background",
    "related", "work", "survey", "study", "studies", "case", "application", "applications",
    "construction", "technology", "technologies", "solution", "solutions", "service",
    "services", "company", "corporation", "limited", "group", "inc", "llc", "plc",
    "ltd", "co", "volmar", "using", "based", "new", "old", "research", "paper",
    "article", "journal", "review", "international", "national", "global", "local",
}

ROLE_WORDS = {
    "engineer", "principal", "dr", "doctor", "prof", "professor", "mr", "mrs",
    "ms", "consultant", "researcher", "independent", "scholar", "analyst", "scientist",
}

_NAME_PARTICLES = {
    "de", "del", "della", "der", "den", "da", "di", "du", "la", "le", "van", "von",
    "bin", "binti", "al", "el", "st", "and", "ya", "y",
}


def _fold(value: str) -> str:
    import unicodedata
    return "".join(
        ch for ch in unicodedata.normalize("NFKD", value or "") if not unicodedata.combining(ch)
    )


def _clean_name(raw: str) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    s = re.sub(r"\b(?:corresponding\s+author[s]?|author[s]?|by)\b\s*[:：-]?", " ", s, flags=re.I)
    s = re.sub(r"\b(?:e-?mail|email|mail|correspondence|orcid)\b\s*[:：]?.*$", " ", s, flags=re.I)
    s = re.sub(r"^(?:(?:dr|prof|mr|mrs|ms|miss)\.?\s+)+", "", s.strip(), flags=re.I)
    s = re.sub(r"[\d*†‡✉©®]+\s*", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" ,;:-<>()[]")
    if not s or len(s) > 90:
        return ""
    tokens = s.split()
    if not (1 <= len(tokens) <= 5):
        return ""
    out: list[str] = []
    for token in tokens:
        core = token.strip(".,;:()[]")
        if not core:
            continue
        low = core.lower()
        if low in _NAME_STOP:
            return ""
        # Reject all-caps title/keyword fragments (real names are not ALL CAPS).
        if core.isalpha() and core.isupper() and len(core) > 1:
            return ""
        if low in _NAME_PARTICLES:
            out.append(core)
            continue
        if re.fullmatch(r"[A-Z]\.?", core):
            out.append(core)
            continue
        if not re.match(r"^[A-ZÀ-ÖØ-ÞĀ-Ž][A-Za-zÀ-ÖØ-öø-ÿĀ-ž'’.-]*$", core):
            return ""
        out.append(core)
    if not out:
        return ""
    # At least one real name token (not just an initial or particle).
    if not any(len(t.strip(".")) >= 2 and t.lower() not in _NAME_PARTICLES for t in out):
        return ""
    return " ".join(out)


def _names_in(blob: str) -> list[str]:
    out: list[str] = []
    text = re.sub(r"\([^)]*\)", " ", blob or "")
    text = re.sub(r"\b(?:e-?mail|email)\b\s*[:：].*$", " ", text, flags=re.I)
    for part in re.split(r"\s*(?:,|;|\n|\||&|\band\b)\s*", text):
        name = _clean_name(part)
        if name and name not in out:
            out.append(name)
    return out


def _name_match_score(name: str, email: str) -> float:
    local = _fold(email.split("@")[0]).lower()
    tokens = [
        t for t in re.findall(r"[a-z]+", _fold(name).lower())
        if len(t) >= 2 and t not in _NAME_PARTICLES
    ]
    if not tokens:
        return 0.0
    score = 0.0
    for token in tokens:
        if token in local:
            score += 2.0 + min(len(token), 8) / 10.0
    full = "".join(tokens)
    if full and full in local:
        score += 4.0
    if len(tokens) >= 2:
        initials = "".join(t[0] for t in tokens)
        if tokens[-1] in local and local.startswith(initials[0]):
            score += 0.8
    return score


def _is_role_line(line: str) -> bool:
    """True when the line is only role words, e.g. 'Principal Engineer'."""
    toks = [t for t in re.split(r"\s+", line.strip()) if t]
    if not toks:
        return False
    for t in toks:
        if t.strip(".,;:").lower() not in ROLE_WORDS:
            return False
    return True


def _front_authors(text: str) -> list[str]:
    """Author names from the title block on the first page."""
    head = (text or "")[:3500]
    cut = re.search(r"\b(?:abstract|summary|introduction)\b", head, re.I)
    if cut:
        head = head[: cut.start()]
    names: list[str] = []
    for line in head.splitlines():
        line = re.sub(r"\s+", " ", line).strip()
        if not line or len(line) > 240:
            continue
        # Skip all-caps title/keyword lines and lines with digits.
        if any(tok.isalpha() and tok.isupper() and len(tok) > 2 for tok in line.split()):
            continue
        if any(ch.isdigit() for ch in line):
            continue
        low = line.lower()
        if any(
            word in low
            for word in (
                "university", "college", "institute", "school", "faculty", "department",
                "professor", "lecturer", "research article", "journal", "issn", "doi:",
                "corresponding author", "e-mail", "email:", "abstract",
            )
        ):
            continue
        if len(line) > 300:
            continue
        if _is_role_line(line):
            continue
        for name in _names_in(line):
            if name not in names:
                names.append(name)
    return names


def _names_from_label(before: str, email: str) -> str:
    """Parse 'Corresponding Author: Name, E-mail: ...' style blocks."""
    label = None
    for label in re.finditer(r"\b(?:corresponding\s+author[s]?|author[s]?)\b\s*[:：]", before, re.I):
        pass
    if not label:
        return ""
    block = before[label.end() :]
    block = re.sub(r"\b(?:e-?mail|email|mail)\b\s*[:：]?.*$", " ", block, flags=re.I | re.S)
    block = block[:500]
    names = _names_in(block)
    if not names:
        return ""
    if len(names) == 1:
        return names[0]
    scored = sorted(((_name_match_score(n, email), i, n) for i, n in enumerate(names)), reverse=True)
    if scored and scored[0][0] > 0:
        return scored[0][2]
    return names[0]


def _name_for_email(
    clean: str,
    start: int,
    end: int,
    email: str,
    front_authors: list[str],
    ordered_emails: list[str],
) -> str:
    before = clean[max(0, start - 1400) : start]
    after = clean[end : end + 160]

    # 1) Explicit author / corresponding-author label near the email.
    name = _names_from_label(before, email)
    if name:
        return name

    # 2) Name directly before the email, e.g. 'John Doe <john@example.com>'.
    tail = re.sub(r"\s+", " ", before[-220:]).strip()
    tail = re.sub(r"(?:e-?mail[s]?|email[s]?|mail)\s*[:：]?\s*$", "", tail, flags=re.I).strip()
    tail = tail.strip(" ,;:-<([")
    if tail:
        recent_low = tail[-120:].lower()
        affiliation = any(
            word in recent_low
            for word in (
                "university", "college", "institute", "school", "faculty", "department",
                "professor", "lecturer", "division", "center", "centre", "street", "road",
                "saudi arabia", "philippines", "united arab emirates", "oman", "spain",
            )
        )
        if not affiliation:
            # Collect only trailing Title-Case tokens (with a lowercase letter),
            # so all-caps title/keyword fragments are not absorbed into the name.
            collected: list[str] = []
            for tok in reversed(tail.split()):
                core = tok.strip(".,;:()[]")
                if not core:
                    break
                low = core.lower()
                if low in _NAME_STOP:
                    break
                if low in ROLE_WORDS:
                    continue
                if low in _NAME_PARTICLES:
                    collected.insert(0, core)
                    continue
                if core.isalpha() and core.isupper() and len(core) > 1:
                    break
                if not re.match(r"^[A-ZÀ-ÖØ-ÞĀ-Ž][A-Za-zÀ-ÖØ-öø-ÿĀ-ž'’.-]*$", core):
                    break
                if len(core) > 1 and not any(c.islower() for c in core):
                    break
                collected.insert(0, core)
                if len(collected) >= 4:
                    break
            # Pick the shortest suffix that still matches the email local part,
            # so leading title/affiliation words are dropped.
            best_candidate = ""
            best_score = 0.0
            for size in range(min(4, len(collected)), 1, -1):
                suffix = collected[-size:]
                cand = _clean_name(" ".join(suffix))
                if not cand:
                    continue
                sc = _name_match_score(cand, email)
                if sc > best_score:
                    best_score = sc
                    best_candidate = cand
            if best_candidate and best_score > 0:
                return best_candidate
            if collected:
                candidate = _clean_name(" ".join(collected))
                if candidate:
                    return candidate

    # 3) Name directly after the email, e.g. 'john@example.com (John Doe)'.
    m_after = re.match(r"\s*[),;:-]?\s*[\(\[]?([A-ZÀ-ÖØ-ÞĀ-Ž][A-Za-zÀ-ÖØ-öø-ÿĀ-ž'’.-]+(?:\s+[A-ZÀ-ÖØ-ÞĀ-Ž][A-Za-zÀ-ÖØ-öø-ÿĀ-ž'’.-]+){1,3})[\)\]]?", after)
    if m_after:
        candidate = _clean_name(m_after.group(1))
        if candidate:
            return candidate

    # 4) Match against author names from the paper's title block.
    if front_authors:
        scored = sorted(
            ((_name_match_score(n, email), i, n) for i, n in enumerate(front_authors)),
            reverse=True,
        )
        if scored and scored[0][0] > 0:
            return scored[0][2]
        if len(front_authors) == 1:
            return front_authors[0]
        if len(front_authors) == len(ordered_emails) and len(front_authors) <= 10:
            idx = ordered_emails.index(email)
            return front_authors[idx]

    # 5) Last resort: derive from the email local part (first.last).
    local = email.split("@")[0]
    if re.fullmatch(r"[a-z]+[._-][a-z]+", local, re.I):
        return " ".join(part.capitalize() for part in re.split(r"[._-]", local))
    return ""


def _better_hit(prev: dict | None, hit: dict) -> dict:
    if not prev:
        return hit
    if hit["confidence"] > prev["confidence"] or (not prev.get("name") and hit.get("name")):
        if not hit.get("name") and prev.get("name"):
            hit = {**hit, "name": prev["name"]}
        return hit
    if not prev.get("name") and hit.get("name"):
        return {**prev, "name": hit["name"]}
    return prev


# Helpers: role patterns, qualification lookup, display name, topic extraction
ROLE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\b(dr\.?|doctor)\b", re.I), "Dr."),
    (re.compile(r"\b(prof\.?|professor)\b", re.I), "Prof."),
    (re.compile(r"\b(mr\.?)\b", re.I), "Mr."),
    (re.compile(r"\b(mrs\.?)\b", re.I), "Mrs."),
    (re.compile(r"\b(ms\.?)\b", re.I), "Ms."),
    (re.compile(r"\b((?:principal\s+)?engineer)\b", re.I), "Engr."),
]


def _qualification_for(name: str, clean: str) -> str:
    idx = clean.lower().find((name or "").lower())
    if idx < 0:
        return ""
    window = clean[max(0, idx - 200): idx + 200]
    for rx, label in ROLE_PATTERNS:
        if rx.search(window):
            return label
    return ""


def _display_name(name: str, clean: str) -> str:
    q = _qualification_for(name, clean)
    return f"{q} {name}" if q else name


def _extract_topic(clean: str) -> str:
    lines = [l.strip() for l in clean.splitlines() if l.strip()]
    out: list[str] = []
    for l in lines:
        low = l.lower()
        if re.match(r"^(international|volume|issn|no\.?|doi)", low) or re.fullmatch(r"[\d,.\s]+", l):
            continue
        if "@" in l or re.search(r"\babstract\b", low) or re.search(r"\bkeywords\b", low):
            break
        if not (l.isupper() or l.endswith(":")):
            break
        out.append(l)
    return " ".join(out)


def extract_from_text(text: str, source: str, mode: str) -> list[dict]:
    clean = _decode(text)
    front_authors = _front_authors(clean)
    matches: list[tuple[re.Match[str], str, float, str]] = []
    ordered_emails: list[str] = []
    for match in EMAIL_RE.finditer(clean):
        raw = match.group(0)
        ok, confidence, role = _score(raw)
        if not ok:
            continue
        if mode == "emails-only" and (role == "system" or confidence < 0.50):
            continue
        email = raw.lower()
        if email not in ordered_emails:
            ordered_emails.append(email)
        matches.append((match, email, confidence, role))

    found: dict[str, dict] = {}
    for match, email, confidence, role in matches:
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
            "name": _name_for_email(
                clean, match.start(), match.end(), email, front_authors, ordered_emails
            ),
        }
        found[email] = _better_hit(found.get(email), hit)
    hits = sorted(found.values(), key=lambda hit: (-hit["confidence"], hit["email"]))

    rows: list[dict] = []
    seen: set[tuple[str, str]] = set()

    def _row_add(row: dict) -> None:
        key = (row.get("text") or "", row.get("email") or "")
        if key in seen:
            return
        seen.add(key)
        rows.append(row)

    used_names: set[str] = set()
    for hit in hits:
        name = hit.get("name") or ""
        if name:
            used_names.add(name.lower())
        text_val = _display_name(name, clean) if name else ""
        row = dict(hit)
        row["text"] = text_val
        row["name"] = text_val
        _row_add(row)
    for a in front_authors:
        if a.lower() not in used_names:
            text_val = _display_name(a, clean)
            _row_add({
                "text": text_val,
                "email": "",
                "name": text_val,
                "confidence": 0,
                "role": "",
                "context": "",
                "source": source,
            })
    topic = _extract_topic(clean)
    if topic:
        _row_add({
            "text": topic,
            "email": "",
            "name": topic,
            "confidence": 0,
            "role": "",
            "context": "",
            "source": source,
        })
    return rows


_BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
}


def _is_challenge(data, ctype: str = "") -> bool:
    from genspark.tough_fetch import is_challenge
    return is_challenge(data, ctype)



def _fetch(url: str) -> tuple[bytes, str]:
    """Browser-like GET resilient to bot interstitials."""
    from genspark.tough_fetch import tough_get, is_challenge
    data, ctype = tough_get(url, timeout=25, retries=3)
    return data, ctype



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
            text = (anchor.get_text(" ", strip=True) or "").lower()
            if re.search(r"/article/view/[^/]+/[^/]+/?$", path) or re.search(r"/article/download/[^/]+(?:/[^/]+)?", path):
                out.append(href)
                continue
            if path.endswith(".pdf") or "/issues/files/" in path or "citation_pdf_url" in href:
                out.append(href)
                continue
            if text == "pdf" or text.startswith("pdf ("):
                out.append(href)
        for m in re.finditer(r"https?://[^\s<>'\"]+\.pdf", blob, re.I):
            href = m.group(0).rstrip(").,;")
            if _public(href):
                out.append(href)
        for m in re.finditer(r'citation_pdf_url"\s+content="([^"]+)"', blob, re.I):
            out.append(urljoin(base, m.group(1)))
        return list(dict.fromkeys(out))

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



def _llm_extract_emails(text: str, source: str) -> list[dict]:
    """Groq-assisted email harvest when regex finds nothing (Gemini reserved for AI Studio)."""
    text = (text or "").strip()
    if len(text) < 40:
        return []
    import json as _json
    try:
        from genspark.journal_nav import _groq_chat
    except Exception:
        return []

    prompt = (
        "Extract every email address from the academic paper text below. "
        'Return ONLY a JSON array of lowercase strings, e.g. ["a@b.edu"]. '
        "No commentary.\n\n" + text[:12000]
    )
    out = _groq_chat(
        [
            {
                "role": "system",
                "content": "You extract email addresses. Reply with JSON array only.",
            },
            {"role": "user", "content": prompt},
        ]
    )
    m = re.search(r"\[[\s\S]*\]", out or "")
    if not m:
        return []
    try:
        arr = _json.loads(m.group(0))
    except Exception:
        return []
    hits = []
    for em in arr:
        em = str(em).strip().lower()
        ok, conf, role = _score(em)
        if ok:
            hits.append(
                {
                    "email": em,
                    "confidence": max(conf, 0.7),
                    "role": role or "author",
                    "context": "groq-assist",
                    "source": source,
                    "name": "",
                }
            )
    return hits


def _html_text_with_authors(html: str, limit: int = 25000) -> str:
    soup = BeautifulSoup(html or "", "html.parser")
    authors: list[str] = []
    for meta in soup.find_all("meta", attrs={"name": re.compile(r"^citation_author$", re.I)}):
        value = (meta.get("content") or "").strip()
        if value and value not in authors:
            authors.append(value)
    prefix = ("Authors: " + "; ".join(authors) + "\n") if authors else ""
    return (prefix + soup.get_text(" ", strip=True))[:limit]


def extract_source(text: str = "", url: str = "", mode: str = "emails-only") -> dict:
    """Prefer paper PDFs. HTML body is secondary so editorial-board pages do not dominate."""
    blobs: list[tuple[str, str]] = []
    pdfs: list[str] = []
    pages: list[str] = []
    title = ""
    if text.strip():
        blobs.append(("pasted text", text))
    url = _clean_url(url) if url else ""
    if url:
        if not _public(url):
            raise ValueError("That address is not a public http(s) page.")
        try:
            data, ctype = _fetch(url)
        except Exception as exc:  # noqa: BLE001
            return {
                "hits": [],
                "pdfs": [],
                "pages": [url],
                "title": "",
                "error": str(exc)[:240],
            }
        pages.append(url)
        if _is_challenge(data, ctype):
            return {
                "hits": [],
                "pdfs": [],
                "pages": [url],
                "title": "",
                "error": "Bot-check / challenge page — retry later",
            }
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

            # 1) Direct PDFs on the issue page (WordPress journals, some OJS galleys)
            pdfs = _issue_pdf_urls(url, html)
            if len(pdfs) < 4:
                try:
                    from genspark.journal_nav import enrich_issue_pdfs
                    pdfs = list(dict.fromkeys(pdfs + enrich_issue_pdfs(url)))
                except Exception:
                    pass

            # 2) OJS / PKP (classic + clean URLs like raei.ua.es):
            #    issue page → article/view/{id} → galley PDF article/view/{id}/{galleyId}
            #    or article/download/{id}/{galleyId} or *.pdf
            article_ids: list[str] = []
            article_urls: list[str] = []
            galley_pdfs: list[str] = []

            for a in soup.find_all("a", href=True):
                href = urljoin(url, a["href"]).split("#")[0]
                if not _public(href):
                    continue
                # Same host preferred; allow same registrable domain for ua.es mirrors
                try:
                    h = urlparse(href).netloc.lower()
                except Exception:
                    continue
                if h and h != host and not (host.endswith(".ua.es") and h.endswith(".ua.es")):
                    # still allow pure PDF on CDN later via meta
                    if not href.lower().endswith(".pdf"):
                        continue

                # Direct galley: /article/view/123/456 or /article/view/v068i02/3168
                gm = re.search(r"/article/view/([^/?#]+)/([^/?#]+)/?$", href)
                if gm:
                    galley_pdfs.append(href)
                    article_ids.append(gm.group(1))
                    continue

                # Article landing: /article/view/123 or /article/view/v068i02
                m = re.search(r"/article/view/([^/?#]+)/?$", href)
                if m:
                    article_ids.append(m.group(1))
                    article_urls.append(href)
                    continue

                # Classic download path
                if re.search(r"/article/download/[^/?#]+", href, re.I):
                    galley_pdfs.append(href)
                    continue

                # Generic article paths
                if re.search(r"/(articles?|paper|full)/[\w\-./]+", href, re.I) and not re.search(
                    r"\.(png|jpg|css|js)$", href, re.I
                ):
                    article_urls.append(href)

                # Explicit PDF file links on TOC
                if re.search(r"\.pdf(\?|$)", href, re.I) or "/pdf/" in href.lower():
                    if not re.search(r"copyright|template|form|guide|author.?guid", href, re.I):
                        galley_pdfs.append(href)

            article_ids = list(dict.fromkeys(article_ids))
            article_urls = list(dict.fromkeys(article_urls))
            pdfs.extend(galley_pdfs)

            # Resolve article landing pages in parallel (was serial → very slow).
            def _resolve_article(aid: str) -> tuple[list[str], list[str], list[tuple[str, str]], list[str]]:
                found_pdfs: list[str] = []
                found_pages: list[str] = []
                found_blobs: list[tuple[str, str]] = []
                candidates = [
                    urljoin(url, f"../article/view/{aid}"),
                    urljoin(url, f"/article/view/{aid}"),
                ]
                try:
                    base = f"{urlparse(url).scheme}://{host}"
                    prefix_m = re.search(r"(https?://[^/]+(?:/index\.php/[^/]+)?/)", url)
                    if prefix_m:
                        candidates.append(prefix_m.group(1) + f"article/view/{aid}")
                    candidates.append(f"{base}/article/view/{aid}")
                    candidates.append(f"{base}/index.php/journal/article/view/{aid}")
                except Exception:
                    pass

                art_url = None
                ahtml = ""
                for cand in dict.fromkeys(candidates):
                    try:
                        adata, _ = _fetch(cand)
                    except Exception:
                        continue
                    if adata[:4] == b"%PDF":
                        found_pdfs.append(cand)
                        art_url = cand
                        break
                    ahtml = adata.decode("utf-8", "ignore")
                    if _is_challenge(ahtml):
                        continue
                    if re.search(r"/article/view/\d+/\d+|citation_pdf_url|application/pdf", ahtml, re.I):
                        art_url = cand
                        break
                    if len(ahtml) > 500:
                        art_url = cand
                        break
                if not art_url:
                    return found_pdfs, found_pages, found_blobs, []

                found_pages.append(art_url)
                if not ahtml:
                    try:
                        adata, _ = _fetch(art_url)
                        if adata[:4] == b"%PDF":
                            found_pdfs.append(art_url)
                            return found_pdfs, found_pages, found_blobs, []
                        ahtml = adata.decode("utf-8", "ignore")
                    except Exception:
                        return found_pdfs, found_pages, found_blobs, []

                meta = re.search(r'citation_pdf_url"\s+content="([^"]+)"', ahtml, re.I)
                if meta:
                    found_pdfs.append(urljoin(art_url, meta.group(1)))
                for gm in re.finditer(r'href=["\']([^"\']*article/view/[^/"\']+/[^/"\']+[^"\']*)["\']', ahtml, re.I):
                    found_pdfs.append(urljoin(art_url, gm.group(1).replace("&amp;", "&")))
                for dm in re.finditer(r'href=["\']([^"\']*article/download/[^"\']*)["\']', ahtml, re.I):
                    found_pdfs.append(urljoin(art_url, dm.group(1).replace("&amp;", "&")))
                for pm in re.finditer(r'href=["\']([^"\']+\.pdf[^"\']*)["\']', ahtml, re.I):
                    href = urljoin(art_url, pm.group(1))
                    if re.search(r"copyright|template|form|guide", href, re.I):
                        continue
                    found_pdfs.append(href)
                return found_pdfs, found_pages, found_blobs, [art_url]

            def _resolve_generic(art_url: str) -> tuple[list[str], list[str], list[tuple[str, str]]]:
                found_pdfs: list[str] = []
                found_pages: list[str] = []
                found_blobs: list[tuple[str, str]] = []
                try:
                    adata, _ = _fetch(art_url)
                except Exception:
                    return found_pdfs, found_pages, found_blobs
                if adata[:4] == b"%PDF":
                    found_pdfs.append(art_url)
                    return found_pdfs, found_pages, found_blobs
                ahtml = adata.decode("utf-8", "ignore")
                found_pages.append(art_url)
                meta = re.search(r'citation_pdf_url"\s+content="([^"]+)"', ahtml, re.I)
                if meta:
                    found_pdfs.append(urljoin(art_url, meta.group(1)))
                for pm in re.finditer(r'href=["\']([^"\']+\.pdf[^"\']*)["\']', ahtml, re.I):
                    href = urljoin(art_url, pm.group(1))
                    if re.search(r"copyright|template|form|guide", href, re.I):
                        continue
                    found_pdfs.append(href)
                return found_pdfs, found_pages, found_blobs

            generic_urls = [u for u in article_urls[:80] if not re.search(r"/article/view/[^/?#]+", u)]
            with ThreadPoolExecutor(max_workers=8) as pool:
                futs = [pool.submit(_resolve_article, aid) for aid in article_ids[:100]]
                futs += [pool.submit(_resolve_generic, u) for u in generic_urls]
                for fut in as_completed(futs):
                    try:
                        res = fut.result()
                    except Exception:
                        continue
                    if len(res) == 4:
                        fpdfs, fpages, fblobs, _ = res
                        pdfs.extend(fpdfs)
                        pages.extend(fpages)
                        blobs.extend(fblobs)
                    else:
                        fpdfs, fpages, fblobs = res
                        pdfs.extend(fpdfs)
                        pages.extend(fpages)
                        blobs.extend(fblobs)

            pdfs = [
                p
                for p in dict.fromkeys(pdfs)
                if not re.search(r"copyright_form|paper_template|author_guide", p, re.I)
            ]

            # 3) Download paper PDFs in parallel and extract text
            def _load_pdf(pdf: str) -> tuple[str, str] | None:
                try:
                    from genspark.tough_fetch import tough_get
                    # Prefer /article/download/ when given /article/view/id/galley
                    candidates = [pdf]
                    # Keep the OJS install prefix (e.g. /index.php/IJLLIS) so
                    # sites with a journal path also rewrite view -> download.
                    mview = re.search(
                        r"(https?://[^/]+(?:/index\.php/[^/]+)?)/article/view/([^/?#]+)/([^/?#]+)", pdf
                    )
                    if mview:
                        base, aid, gid = mview.group(1), mview.group(2), mview.group(3)
                        candidates = [
                            f"{base}/article/download/{aid}/{gid}",
                            pdf,
                            f"{base}/article/view/{aid}/{gid}",
                        ]
                    pdata, ctype = b"", ""
                    for cand in candidates:
                        try:
                            pdata, ctype = tough_get(cand, timeout=30, retries=3)
                            if pdata[:4] == b"%PDF" or "pdf" in (ctype or "").lower():
                                break
                            # HTML wrapper — dig for bitstream / citation pdf
                            wrap = pdata.decode("utf-8", "ignore")
                            for pat in (
                                r'citation_pdf_url"\s+content="([^"]+)"',
                                r'href=["\'](https?://rua\.ua\.es/bitstreams/[^"\']+)["\']',
                                r'href=["\']([^"\']*article/download/[^"\']+)["\']',
                                r'(https?://rua\.ua\.es/bitstreams/[^\s"\']+/download)',
                            ):
                                mm = re.search(pat, wrap, re.I)
                                if mm:
                                    pdata, ctype = tough_get(urljoin(cand, mm.group(1)), timeout=35, retries=3)
                                    if pdata[:4] == b"%PDF":
                                        break
                            if pdata[:4] == b"%PDF":
                                break
                        except Exception:
                            continue
                    if pdata[:4] == b"%PDF" or "pdf" in (ctype or "").lower():
                        body = _pdf_text(pdata)
                        return pdf, body
                except Exception:
                    return None
                return None

            with ThreadPoolExecutor(max_workers=8) as pool:
                futs = [pool.submit(_load_pdf, pdf) for pdf in pdfs]
                for fut in as_completed(futs):
                    item = fut.result()
                    if item:
                        pdf, body = item
                        blobs.append((pdf, body))
                        pages.append(pdf)

            # 4) Only article PDFs are used as the source of truth.
            #    (HTML landing pages are intentionally NOT extracted, to avoid
            #     article titles/keywords leaking into names and emails.)
            pass

    rows: list[dict] = []
    seen_rows: set[tuple[str, str]] = set()

    def _row_add(row: dict) -> None:
        key = (row.get("text") or "", row.get("email") or "")
        if key in seen_rows:
            return
        seen_rows.add(key)
        rows.append(row)

    for source, blob in blobs:
        for row in extract_from_text(blob, source, mode):
            _row_add(row)
    # Gemini assist when regex is thin but we have paper text (RAEI/scanned-ish PDFs)
    if len(rows) < 2:
        for source, blob in blobs:
            if len(blob or "") < 80:
                continue
            # Prefer PDF-derived blobs
            if not any(x in (source or "").lower() for x in ("pdf", "article/view", "article/download", "bitstream")):
                if source == url:
                    continue
            for hit in _llm_extract_emails(blob, source):
                row = dict(hit)
                row["text"] = str(row.get("name") or "")
                _row_add(row)
            if len(rows) >= 8:
                break
    return {
        "rows": rows,
        "pdfs": list(dict.fromkeys(pdfs)),
        "pages": pages,
        "title": title,
    }


def merge(groups: Iterable[list[dict]]) -> list[dict]:
    hits: dict[str, dict] = {}
    for group in groups:
        for hit in group:
            hits[hit["email"]] = _better_hit(hits.get(hit["email"]), hit)
    return sorted(hits.values(), key=lambda hit: (-hit["confidence"], hit["email"]))

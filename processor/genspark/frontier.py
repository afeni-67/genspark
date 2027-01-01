"""Persistent article/PDF frontier for bulk email extraction.

Multiple matrix workers can drain one bulk job's frontier without
keeping the full crawl graph only in one process's memory.
"""
from __future__ import annotations

import hashlib
import io
import os
import re
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urljoin, urlparse

from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from genspark import queue
from genspark.tough_fetch import tough_get

# Maximum target emails per extraction job. Groq orchestration keeps the
# frontier working until this number of unique emails is reached.
MAX_TARGET_EMAILS = 50000


def clamp_target(value: Any) -> int:
    try:
        n = int(value or 0)
    except Exception:
        return 0
    if n <= 0:
        return 0
    return min(n, MAX_TARGET_EMAILS)

try:
    from pypdf import PdfReader
except Exception:  # pragma: no cover
    PdfReader = None  # type: ignore

EMAIL = re.compile(
    r"(?<![\w.+-])[a-z0-9][\w.+-]{0,63}@(?:[a-z0-9-]+\.)+[a-z]{2,24}",
    re.I,
)
GROUP = re.compile(
    r"[{\[(]\s*([\w.+-]+(?:\s*[,;|]\s*[\w.+-]+)+)\s*[}\])]\s*@\s*((?:[\w-]+\.)+[a-z]{2,})",
    re.I,
)
ROLE_LOCAL = {
    "editor",
    "editors",
    "editorial",
    "info",
    "noreply",
    "no-reply",
    "support",
    "admin",
    "permissions",
    "office",
    "journal",
    "contact",
    "webmaster",
    "help",
    "mailer",
    "newsletter",
    "submission",
    "submissions",
    "desk",
    "publisher",
    "copyright",
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime | None = None) -> str:
    return (dt or _now()).isoformat()


def ensure_indexes() -> None:
    db = queue.db()
    db.frontier.create_index([("job", 1), ("key", 1)], unique=True)
    db.frontier.create_index([("job", 1), ("state", 1), ("slow", 1), ("rank", 1)])
    db.job_emails.create_index([("job", 1), ("email", 1)], unique=True)
    db.jobs.create_index([("id", 1)], unique=True)


def _key(url: str) -> str:
    u = (url or "").strip().split("#")[0].rstrip("/")
    return hashlib.sha1(u.encode("utf-8", "ignore")).hexdigest()[:24]


def normalize_text(t: str) -> str:
    t = unicodedata.normalize("NFKC", t or "").replace("\u00ad", "")
    t = re.sub(r"\s*[\[({]\s*at\s*[\])}]\s*", "@", t, flags=re.I)
    t = re.sub(r"\s*[\[({]\s*dot\s*[\])}]\s*", ".", t, flags=re.I)
    t = t.replace("&#64;", "@").replace("%40", "@")
    return re.sub(r"[ \t]*@\s*", "@", t)


def extract_emails(text: str) -> set[str]:
    t = normalize_text(text)
    found: set[str] = set()
    for m in GROUP.finditer(t):
        domain = m.group(2)
        for u in re.split(r"[,;|]", m.group(1)):
            u = u.strip()
            if u:
                found.add(f"{u}@{domain}".lower())
    t = GROUP.sub(" ", t)
    for m in EMAIL.finditer(t):
        found.add(m.group(0).lower().rstrip("."))
    out: set[str] = set()
    for e in found:
        local = e.split("@")[0].lower()
        if local in ROLE_LOCAL:
            continue
        if e.endswith(("@example.com", ".png", ".jpg", ".gif")):
            continue
        if not re.match(r"^[a-z0-9][\w.+-]{0,63}@([a-z0-9-]+\.)+[a-z]{2,24}$", e, re.I):
            continue
        out.add(e)
    return out


def pdf_text_window(data: bytes) -> str:
    if not data or data[:4] != b"%PDF" or PdfReader is None:
        return ""
    try:
        reader = PdfReader(io.BytesIO(data))
        n = len(reader.pages)
        if n <= 0:
            return ""
        idxs = sorted({0, 1, max(0, n - 3), max(0, n - 2), max(0, n - 1)} & set(range(n)))
        parts: list[str] = []
        for i in idxs:
            try:
                parts.append(reader.pages[i].extract_text() or "")
            except Exception:
                continue
        return "\n".join(parts)
    except Exception:
        return ""


def fetch_pdf(url: str, *, slow: bool = False) -> tuple[bytes, str]:
    timeout = 45.0 if slow else 25.0
    retries = 3 if slow else 2
    data, ctype = tough_get(url, timeout=timeout, retries=retries)
    if data[:4] != b"%PDF" and "pdf" not in (ctype or "").lower():
        # HTML wrapper — dig for download / bitstream
        wrap = data.decode("utf-8", "ignore")
        for pat in (
            r'citation_pdf_url"\s+content="([^"]+)"',
            r'href=["\'](https?://[^"\']*bitstream[^"\']+)["\']',
            r'href=["\']([^"\']*article/download/[^"\']+)["\']',
            r'href=["\']([^"\']*/article/view/([^/"\']+)/([^/"\']+)[^"\']*)["\']',
            r'(https?://rua\.ua\.es/bitstreams/[^\s"\']+/download)',
        ):
            m = re.search(pat, wrap, re.I)
            if m:
                target = urljoin(url, m.group(1).replace("&amp;", "&"))
                if '/article/view/' in target:
                    target = re.sub(
                        r'/article/view/([^/?#]+)/([^/?#]+)',
                        r'/article/download/\1/\2',
                        target,
                        count=1,
                    )
                data, ctype = tough_get(target, timeout=35.0, retries=3)
                if data[:4] == b"%PDF":
                    break
    if data[:4] != b"%PDF":
        raise RuntimeError("not_pdf")
    if len(data) > 60_000_000:
        raise RuntimeError("too_large")
    return data, url


def _job_scope_seed(job_id: str) -> str:
    """Journal seed URL for a job, used to reject other journals on the host."""
    try:
        job = queue.db().jobs.find_one(
            {"id": job_id}, {"sourceUrl": 1, "sourceText": 1}
        ) or {}
    except Exception:
        return ""
    seed = str(job.get("sourceUrl") or "").strip()
    if not seed.startswith("http"):
        for line in str(job.get("sourceText") or "").splitlines():
            line = line.strip()
            if line.startswith("http"):
                seed = line
                break
    return seed if seed.startswith("http") else ""


def url_in_scope(url: str, seed: str) -> bool:
    """True when a URL belongs to the same journal install as the seed."""
    if not seed:
        return True
    try:
        u = urlparse(url)
        s = urlparse(seed)
    except Exception:
        return True
    if u.scheme not in ("http", "https"):
        return False
    host = (u.hostname or "").lower()
    seed_host = (s.hostname or "").lower()
    base_path = (urlparse(_journal_base(seed)).path or "").rstrip("/")
    if host != seed_host:
        # External PDF repositories are allowed only for real bitstreams.
        if host == "rua.ua.es" and "bitstream" in (u.path or "").lower():
            return True
        # A site-root seed covers every journal on the install, including
        # journals served from sibling subdomains (caos.library.* etc.).
        if not base_path and seed_host:
            parent = ".".join(seed_host.split(".")[-2:])
            return host == parent or host.endswith("." + parent)
        return False
    if not base_path:
        return True
    path = (u.path or "").rstrip("/")
    return path == base_path or path.startswith(base_path + "/")


def _install_root(url: str) -> str:
    """Return the site root when the URL points at an install, not a journal."""
    try:
        p = urlparse((url or "").strip())
    except Exception:
        return ""
    path = (p.path or "").rstrip("/")
    if path in ("", "/index.php"):
        return f"{p.scheme}://{p.netloc}".lower()
    return ""


def _job_journal_seeds(job: dict[str, Any]) -> list[str]:
    """Journal base URLs for a job (all journals when the seed is a site root)."""
    raw: list[str] = []
    source_url = str(job.get("sourceUrl") or "").strip()
    if source_url.startswith("http"):
        raw.append(source_url)
    for line in str(job.get("sourceText") or "").splitlines():
        line = line.strip()
        if line.startswith("http"):
            raw.append(line)
    out: list[str] = []
    seen: set[str] = set()
    for u in raw:
        root = _install_root(u)
        base = _journal_base(u).rstrip("/")
        if not base.startswith("http"):
            continue
        if root and base.lower() == root:
            continue  # install root itself is not a journal
        key = base.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(base)
    return out[:30]


def discover_job_seed_urls(
    job: dict[str, Any], *, deadline_seconds: float = 90.0
) -> tuple[list[str], list[str]]:
    """Discover issue URLs and OAI article URLs for every journal of a job."""
    seeds = _job_journal_seeds(job)
    if not seeds:
        seed = str(job.get("sourceUrl") or "").strip()
        if not seed.startswith("http"):
            for line in str(job.get("sourceText") or "").splitlines():
                line = line.strip()
                if line.startswith("http"):
                    seed = line
                    break
        if seed.startswith("http"):
            seeds = [seed]
    end = time.monotonic() + deadline_seconds
    issues: list[str] = []
    articles: list[str] = []
    for js in seeds:
        if time.monotonic() > end:
            break
        try:
            issues += discover_issues_from_seed(js)
        except Exception:
            pass
        if time.monotonic() > end:
            break
        try:
            from genspark.journal_nav import discover_oai_articles

            articles += discover_oai_articles(js, limit=400)
        except Exception:
            pass
    return list(dict.fromkeys(issues)), list(dict.fromkeys(articles))


def enqueue_urls(
    job_id: str,
    urls: list[str],
    *,
    kind: str = "issue",
    rank_base: int = 0,
    recovered: bool = False,
    scope_seed: str | None = None,
) -> int:
    ensure_indexes()
    db = queue.db()
    if scope_seed is None:
        scope_seed = _job_scope_seed(job_id)
    n = 0
    for i, raw in enumerate(urls):
        u = (raw or "").strip()
        if not u.startswith("http"):
            continue
        if scope_seed and not url_in_scope(u, scope_seed):
            continue
        doc = {
            "job": job_id,
            "key": _key(u),
            "url": u,
            "kind": kind,  # issue | article | pdf
            "state": "pending",
            "slow": False,
            "rank": rank_base + i,
            "attempts": 0,
            "not_before": _iso(),
            "lease": "",
            "owner": "",
            "updatedAt": _iso(),
        }
        if recovered:
            doc["recovered"] = True
        try:
            db.frontier.insert_one(doc)
            n += 1
        except DuplicateKeyError:
            continue
        except Exception:
            # unique index race
            continue
    return n


def claim_item(job_id: str, worker_id: str) -> dict[str, Any] | None:
    ensure_indexes()
    db = queue.db()
    now = _now()
    now_s = _iso(now)
    lease = _iso(now + timedelta(minutes=3))
    return db.frontier.find_one_and_update(
        {
            "job": job_id,
            "$or": [
                {"state": "pending", "not_before": {"$lte": now_s}},
                {"state": "leased", "lease": {"$lt": now_s}},
            ],
        },
        {
            "$set": {
                "state": "leased",
                "owner": worker_id,
                "lease": lease,
                "updatedAt": now_s,
            },
            "$inc": {"attempts": 1},
        },
        sort=[("slow", 1), ("rank", 1)],
        return_document=ReturnDocument.AFTER,
    )


def mark_done(job_id: str, key: str) -> None:
    queue.db().frontier.update_one(
        {"job": job_id, "key": key},
        {"$set": {"state": "done", "updatedAt": _iso(), "owner": "", "lease": ""}},
    )


def mark_retry(job_id: str, key: str, attempts: int, *, slow: bool = True) -> None:
    # Short backoff (10s / 30s / 90s). Long delays used to freeze a bulk job
    # at its current email count while every worker waited for one retry.
    if attempts >= 4:
        queue.db().frontier.update_one(
            {"job": job_id, "key": key},
            {"$set": {"state": "failed", "updatedAt": _iso(), "owner": "", "lease": "", "slow": True}},
        )
        return
    secs = 10 if attempts <= 1 else (30 if attempts == 2 else 90)
    nb = _iso(_now() + timedelta(seconds=secs))
    queue.db().frontier.update_one(
        {"job": job_id, "key": key},
        {
            "$set": {
                "state": "pending",
                "slow": slow,
                "not_before": nb,
                "updatedAt": _iso(),
                "owner": "",
                "lease": "",
            }
        },
    )


def mark_skip(job_id: str, key: str, reason: str = "") -> None:
    queue.db().frontier.update_one(
        {"job": job_id, "key": key},
        {
            "$set": {
                "state": "skipped",
                "reason": reason[:120],
                "updatedAt": _iso(),
                "owner": "",
                "lease": "",
            }
        },
    )


def save_email(
    job_id: str,
    email: str,
    score: float,
    src: str,
    name: str = "",
    role: str = "author",
    context: str = "",
) -> bool:
    """Return True if this email is newly inserted for the job."""
    ensure_indexes()
    db = queue.db()
    email = email.strip().lower()
    name = (name or "").strip()[:120]
    role = (role or "author").strip()[:40]
    context = (context or "").strip()[:300]
    try:
        res = db.job_emails.update_one(
            {"job": job_id, "email": email},
            {
                "$max": {"score": float(score)},
                "$setOnInsert": {
                    "src": src[:300],
                    "name": name,
                    "role": role,
                    "context": context,
                    "createdAt": _iso(),
                },
            },
            upsert=True,
        )
        if res.upserted_id:
            return True
        if name:
            db.job_emails.update_one(
                {
                    "job": job_id,
                    "email": email,
                    "$or": [{"name": ""}, {"name": {"$exists": False}}],
                },
                {"$set": {"name": name, "role": role, "context": context}},
            )
        return False
    except DuplicateKeyError:
        db.job_emails.update_one(
            {"job": job_id, "email": email},
            {"$max": {"score": float(score)}},
        )
        if name:
            db.job_emails.update_one(
                {
                    "job": job_id,
                    "email": email,
                    "$or": [{"name": ""}, {"name": {"$exists": False}}],
                },
                {"$set": {"name": name, "role": role, "context": context}},
            )
        return False


def unique_count(job_id: str) -> int:
    return queue.db().job_emails.count_documents({"job": job_id})


def list_emails(job_id: str, limit: int = 5000) -> list[dict[str, Any]]:
    rows = list(
        queue.db()
        .job_emails.find({"job": job_id}, {"_id": 0})
        .sort("score", -1)
        .limit(limit)
    )
    hits = []
    for r in rows:
        hits.append(
            {
                "email": r.get("email") or "",
                "name": r.get("name") or "",
                "role": r.get("role") or "author",
                "confidence": float(r.get("score") or 0.8),
                "source": r.get("src") or "",
                "context": r.get("context") or "frontier",
            }
        )
    return hits


def pending_or_leased(job_id: str) -> int:
    return queue.db().frontier.count_documents(
        {"job": job_id, "state": {"$in": ["pending", "leased"]}}
    )


def deferred_count(job_id: str) -> int:
    """PDFs held back for a later batch (state='deferred')."""
    return queue.db().frontier.count_documents({"job": job_id, "state": "deferred"})


def release_dead_leases(job_id: str, max_age_seconds: int = 75) -> int:
    """Return frontier items held by dead workers to pending immediately.

    Cancelled GitHub runs leave leased items behind; without this, a new run
    waits for the full lease before it can continue.
    """
    db = queue.db()
    cutoff = _iso(_now() - timedelta(seconds=max_age_seconds))
    alive: set[str] = set()
    for w in db.workers.find({"lastSeen": {"$gt": cutoff}}, {"id": 1}):
        wid = str(w.get("id") or "")
        if wid:
            alive.add(wid)
    leased = list(
        db.frontier.find(
            {"job": job_id, "state": "leased"},
            {"_id": 1, "owner": 1, "lease": 1},
        )
    )
    released = 0
    now_s = _iso()
    for item in leased:
        owner = str(item.get("owner") or "")
        expired = str(item.get("lease") or "") < now_s
        if expired or not owner or owner not in alive:
            res = db.frontier.update_one(
                {"_id": item["_id"], "state": "leased"},
                {
                    "$set": {
                        "state": "pending",
                        "owner": "",
                        "lease": "",
                        "not_before": now_s,
                        "updatedAt": now_s,
                    }
                },
            )
            released += res.modified_count
    return released


def _journal_base(seed: str) -> str:
    """Keep the journal install prefix, e.g. https://host/index.php/journal."""
    p = urlparse((seed or "").strip())
    base = f"{p.scheme}://{p.netloc}"
    path = (p.path or "").rstrip("/")
    m = re.search(r"/(?:issue|article|announcement)(?:/|$)", path, re.I)
    if m:
        path = path[: m.start()]
    if path.lower().endswith("/index.php"):
        path = path[: -len("/index.php")]
    if re.search(r"\.(html?|php|aspx?)$", path, re.I):
        path = path.rsplit("/", 1)[0]
    return base + path


def discover_issues_from_seed(seed: str, max_pages: int = 40) -> list[str]:
    """Enumerate OJS-style issue archive pages until a page adds nothing."""
    seed = (seed or "").strip()
    if not seed.startswith("http"):
        return []
    try:
        p = urlparse(seed)
        root = f"{p.scheme}://{p.netloc}"
    except Exception:
        return []

    jbase = _journal_base(seed)
    candidates = [
        seed if "/issue/" in seed or "archive" in seed else "",
        f"{jbase}/issue/archive",
        f"{jbase}/issue/current",
        f"{root}/issue/archive",
        f"{root}/index.php/issue/archive",
    ]
    # host-specific common paths
    if "jstatsoft" in root:
        candidates.insert(0, f"{root}/index.php/jss/issue/archive")
    candidates = [c for c in dict.fromkeys(candidates) if c]

    found: list[str] = []
    seen: set[str] = set()
    # Archive discovery must never stall the worker. On slow or blocked
    # networks a bad fallback URL used to burn several minutes per page.
    deadline = time.monotonic() + 35.0

    for base in candidates:
        if time.monotonic() > deadline:
            break
        empty_streak = 0
        for page in range(1, max_pages + 1):
            if time.monotonic() > deadline:
                break
            url = base if page == 1 else f"{base.rstrip('/')}/{page}"
            try:
                data, _ = tough_get(url, timeout=10, retries=2)
                html = data.decode("utf-8", "ignore")
            except Exception:
                empty_streak += 1
                if empty_streak >= 2:
                    break
                continue
            links = re.findall(r'href=["\']([^"\']*issue/view/\d+[^"\']*)["\']', html, re.I)
            # jstatsoft style volume links
            links += re.findall(r'href=["\']([^"\']*issue/view/v?\d+[^"\']*)["\']', html, re.I)
            links += re.findall(r'href=["\']([^"\']+/issue/view/\d+)["\']', html, re.I)
            page_new = 0
            for href in links:
                abs_u = urljoin(url, href).split("#")[0]
                if abs_u in seen:
                    continue
                seen.add(abs_u)
                found.append(abs_u)
                page_new += 1
            if page_new == 0:
                empty_streak += 1
                if empty_streak >= 2:
                    break
            else:
                empty_streak = 0
        # One working archive base already enumerated the journal. Probing
        # more fallback bases only adds delay and duplicate URLs.
        if found:
            break

    # Also accept volume URLs already on seed page
    if time.monotonic() < deadline:
        try:
            data, _ = tough_get(seed, timeout=8, retries=1)
            html = data.decode("utf-8", "ignore")
            for href in re.findall(r'href=["\']([^"\']+)["\']', html, re.I):
                abs_u = urljoin(seed, href).split("#")[0]
                if re.search(r"issue/view|/v\d+|volume", abs_u, re.I) and abs_u not in seen:
                    if urlparse(abs_u).netloc == urlparse(seed).netloc:
                        seen.add(abs_u)
                        found.append(abs_u)
        except Exception:
            pass

    return found[:400]


def _page_host(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""


def _extract_issue_links(base_url: str, html: str) -> list[str]:
    """Links to issue/view pages and archive pagination from a page."""
    host = _page_host(base_url)
    out: list[str] = []
    seen: set[str] = set()
    for href in re.findall(r'href=["\']([^"\']+)["\']', html, re.I):
        abs_u = urljoin(base_url, href).split("#")[0]
        low = abs_u.lower()
        if _page_host(abs_u) != host:
            continue
        if abs_u.rstrip("/") == base_url.rstrip("/"):
            continue
        if (
            re.search(r"/issue/view/v?\d+", low)
            or re.search(r"/issue/archive/\d+", low)
        ):
            if abs_u not in seen:
                seen.add(abs_u)
                out.append(abs_u)
    return out


def _extract_pdf_links(base_url: str, html: str) -> list[str]:
    """Article/PDF links from an issue or article page. One URL per article.

    Handles all common OJS URL shapes: numeric IDs, custom slugs
    (/article/view/v068i02/3168), download routes, citation_pdf_url meta tags,
    and direct .pdf / bitstream links.
    """
    pdfs: list[str] = []
    # citation_pdf_url is the official OJS article-PDF pointer.
    for pat in (
        r'citation_pdf_url"\s+content="([^"]+)"',
        r'content="([^"]+)"[^>]*name="citation_pdf_url"',
        r"citation_pdf_url'\s+content='([^']+)'",
    ):
        for m in re.finditer(pat, html, re.I):
            pdfs.append(urljoin(base_url, m.group(1).replace("&amp;", "&")))
    try:
        from genspark.extractor import _issue_pdf_urls

        pdfs.extend(list(_issue_pdf_urls(base_url, html) or []))
    except Exception:
        pass
    for href in re.findall(r'href=["\']([^"\']+)["\']', html, re.I):
        abs_u = urljoin(base_url, href.replace("&amp;", "&")).split("#")[0]
        low = abs_u.lower()
        if (
            re.search(r"/article/view/[^/]+/[^/?#]+", low)
            or "/article/download/" in low
            or ".pdf" in low.split("?")[0]
            or "bitstream" in low
            or re.search(r"/article/view/[^/?#]+$", low)
        ):
            pdfs.append(abs_u)
    # Prefer a galley/download URL for each article; skip the bare article page
    # when a galley link already exists on the issue page.
    by_article: dict[str, str] = {}
    extras: list[str] = []
    for u in pdfs:
        m = re.search(
            r"(https?://[^/]+(?:/index\.php/[^/]+)?)/article/view/([^/?#]+)/([^/?#]+)",
            u,
        )
        if m:
            c = f"{m.group(1)}/article/download/{m.group(2)}/{m.group(3)}"
            by_article.setdefault(m.group(2), c)
            continue
        md = re.search(r"/article/download/([^/?#]+)(?:/([^/?#]+))?", u)
        if md:
            by_article.setdefault(md.group(1), u)
            continue
        mv = re.search(r"/article/view/([^/?#]+)$", u)
        if mv:
            by_article.setdefault(mv.group(1), u)
            continue
        extras.append(u)
    out: list[str] = []
    seen: set[str] = set()
    for u in list(by_article.values()) + extras:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out[:150]


def expand_issue_page(page_url: str) -> tuple[str, list[str]]:
    """Link extraction only, no guessing.

    Archive or volume page → ("issue", issue links).
    Issue page → ("pdf", article/PDF links).
    """
    try:
        data, _ = tough_get(page_url, timeout=30, retries=3)
        html = data.decode("utf-8", "ignore")
    except Exception:
        return "pdf", []
    low_url = page_url.lower()
    issue_links = _extract_issue_links(page_url, html)
    pdf_links = _extract_pdf_links(page_url, html)
    # Article pages can show issue links in the sidebar. Always read them as
    # article → PDF pages, never as issue archives.
    if "/article/view/" in low_url or "/article/download/" in low_url:
        return "pdf", pdf_links
    # An issue/view page lists papers, not child issues. Sidebars on article
    # pages also show issue links, so only treat archive-like pages as listings.
    is_issue_page = re.search(r"/issue/(view|download)/", low_url) is not None
    is_archive = (
        "/issue/archive" in low_url
        or re.search(r"/issues?/?$", low_url) is not None
        or low_url.rstrip("/").count("/") <= 3
    )
    if issue_links and not is_issue_page and (is_archive or not pdf_links):
        return "issue", issue_links
    return "pdf", pdf_links


def expand_issue_to_pdfs(issue_url: str) -> list[str]:
    """Issue page → article/galley/pdf URLs (link extraction only)."""
    kind, links = expand_issue_page(issue_url)
    if kind == "issue":
        return []
    return links


def _groq_fix_budget(job_id: str, limit: int = 30) -> bool:
    """Allow a limited number of Groq recovery calls per job."""
    try:
        res = queue.db().jobs.find_one_and_update(
            {
                "id": job_id,
                "$or": [{"groqFixes": {"$exists": False}}, {"groqFixes": {"$lt": limit}}],
            },
            {"$inc": {"groqFixes": 1}},
            return_document=ReturnDocument.AFTER,
        )
        return res is not None
    except Exception:
        return False


def _recover_urls(job_id: str, url: str, err: str, kind: str, *, rank: int = 0) -> int:
    """Ask Groq for replacement URLs when a journal page/PDF fails."""
    if not _groq_fix_budget(job_id):
        return 0
    try:
        from genspark.journal_nav import groq_recover_links

        alts = groq_recover_links(url, err, kind=kind)
    except Exception as exc:  # noqa: BLE001
        print(f"[groq-fix] failed for {url[:70]}: {exc}", flush=True)
        return 0
    alts = [u for u in alts if u and u != url]
    if not alts:
        return 0
    n = enqueue_urls(job_id, alts, kind=kind, rank_base=rank, recovered=True)
    print(f"[groq-fix] {kind} {url[:60]} → +{n} URLs ({err[:70]})", flush=True)
    return n


def _groq_extract_budget(job_id: str, limit: int = 250) -> bool:
    """Allow a limited number of Groq email-extraction calls per job."""
    try:
        res = queue.db().jobs.find_one_and_update(
            {
                "id": job_id,
                "$or": [{"groqExtracts": {"$exists": False}}, {"groqExtracts": {"$lt": limit}}],
            },
            {"$inc": {"groqExtracts": 1}},
            return_document=ReturnDocument.AFTER,
        )
        return res is not None
    except Exception:
        return False


def _claim_groq_round(job_id: str, limit: int = 6) -> int:
    """Claim one Groq orchestration round for a job (shared across workers)."""
    try:
        res = queue.db().jobs.find_one_and_update(
            {
                "id": job_id,
                "$or": [{"groqRounds": {"$exists": False}}, {"groqRounds": {"$lt": limit}}],
            },
            {"$inc": {"groqRounds": 1}},
            return_document=ReturnDocument.AFTER,
        )
        return int((res or {}).get("groqRounds") or 0) if res else 0
    except Exception:
        return 0


def _groq_orchestrate_discovery(
    job: dict[str, Any], seed: str, target: int, uniq: int, round_no: int = 1
) -> int:
    """Use Groq to identify and enqueue more crawl sources for a job.

    Two paths run together: the page-driven journal navigator and a direct
    source-suggestion prompt that returns real archive/issue/PDF URL patterns.
    """
    job_id = str(job.get("id") or "")
    seed = (seed or str(job.get("sourceUrl") or "")).strip()
    added = 0
    if seed.startswith("http"):
        try:
            from genspark.journal_nav import map_journal

            mapped = map_journal(seed, max_steps=6)
            nav_page = [
                u
                for u in list(mapped.get("issue_urls") or [])
                + list(mapped.get("article_urls") or [])
                if isinstance(u, str)
            ]
            if nav_page:
                added += enqueue_urls(
                    job_id, nav_page, kind="issue", rank_base=20_000 + round_no * 1_000
                )
        except Exception as exc:  # noqa: BLE001
            print(f"[groq] navigator round {round_no} failed: {exc}", flush=True)
    try:
        from genspark.journal_nav import groq_suggest_sources

        db = queue.db()
        sample = [
            str(r.get("url") or "")
            for r in db.frontier.find(
                {"job": job_id, "kind": {"$in": ["issue", "article"]}}, {"url": 1}
            ).limit(12)
        ]
        ctx = {
            "target_emails": target,
            "unique_emails": uniq,
            "round": round_no,
            "source_url": str(job.get("sourceUrl") or ""),
            "sample_urls": sample,
        }
        suggestions = groq_suggest_sources(seed, ctx, limit=20)
        for s in suggestions:
            u = str(s.get("url") or "")
            if not u:
                continue
            kind = str(s.get("kind") or "article")
            added += enqueue_urls(
                job_id, [u], kind=kind, rank_base=25_000 + round_no * 1_000
            )
    except Exception as exc:  # noqa: BLE001
        print(f"[groq] suggest round {round_no} failed: {exc}", flush=True)
    if added:
        print(
            f"[groq] orchestrator round {round_no}: +{added} URLs "
            f"({uniq}/{target or '∞'} emails)",
            flush=True,
        )
    return added


def process_item(job_id: str, item: dict[str, Any], worker_id: str) -> int:
    """Process one frontier item. Returns number of *new* emails saved."""
    url = item.get("url") or ""
    key = item.get("key") or _key(url)
    kind = item.get("kind") or "issue"
    attempts = int(item.get("attempts") or 1)
    new_n = 0

    try:
        if kind in ("issue", "article"):
            next_kind, links = "pdf", []
            try:
                next_kind, links = expand_issue_page(url)
            except Exception as exc:  # noqa: BLE001
                print(f"[{worker_id}] expand error {url[:70]}: {exc}", flush=True)
            if links and next_kind == "issue":
                # Archive / volume page: enqueue the real issue links.
                n = enqueue_urls(
                    job_id,
                    links,
                    kind="issue",
                    rank_base=int(item.get("rank") or 0) * 100,
                )
                mark_done(job_id, key)
                print(f"[{worker_id}] archive → {n} issues · {url[:80]}", flush=True)
                return 0
            if not links:
                # No guessing. Extract links only; record empty pages honestly.
                queue.db().jobs.update_one({"id": job_id}, {"$inc": {"emptyIssues": 1}})
                mark_skip(job_id, key, "no_pdf_links")
                print(f"[{worker_id}] no paper links on page {url[:80]}", flush=True)
                return 0
            n = enqueue_urls(job_id, links, kind="pdf", rank_base=int(item.get("rank") or 0) * 100)
            mark_done(job_id, key)
            print(f"[{worker_id}] expand {kind} → {n} papers · {url[:80]}", flush=True)
            return 0

        # PDF item
        # ONE-TIME opt-in: skipFirstPdfs on job, gated to jisem-journal.com only.
        # Counts each PDF touch once via atomic skipPdfsProcessed on the job doc.
        try:
            job_meta = queue.db().jobs.find_one(
                {"id": job_id},
                {"skipFirstPdfs": 1, "sourceUrl": 1},
            ) or {}
            skip_n = int(job_meta.get("skipFirstPdfs") or 0)
            src_u = (job_meta.get("sourceUrl") or "").lower()
            if skip_n > 0 and "jisem-journal.com" in src_u:
                updated = queue.db().jobs.find_one_and_update(
                    {
                        "id": job_id,
                        "$or": [
                            {"skipPdfsProcessed": {"$exists": False}},
                            {"skipPdfsProcessed": {"$lt": skip_n}},
                        ],
                    },
                    {"$inc": {"skipPdfsProcessed": 1}},
                    return_document=ReturnDocument.AFTER,
                )
                if updated is not None:
                    used = int(updated.get("skipPdfsProcessed") or 0)
                    mark_skip(job_id, key, f"skip-first-{skip_n}")
                    print(
                        f"[{worker_id}] JISEM skip PDF {used}/{skip_n} (no extract) {url[:70]}",
                        flush=True,
                    )
                    return 0
        except Exception as skip_exc:  # noqa: BLE001
            print(f"[{worker_id}] skipFirstPdfs check failed: {skip_exc}", flush=True)

        slow = bool(item.get("slow"))
        data, final = fetch_pdf(url, slow=slow)
        text = pdf_text_window(data)
        try:
            from genspark.extractor import extract_from_text

            meta = queue.db().jobs.find_one({"id": job_id}, {"extractMode": 1}) or {}
            mode = meta.get("extractMode") or "full-details"
            hits = extract_from_text(text, final or url, mode)
        except Exception:
            hits = [{"text": "", "email": em} for em in extract_emails(text)]
        # Groq-assisted harvest when the regex found no address in the PDF.
        has_any = any(
            isinstance(h, dict) and str(h.get("email") or "").strip() for h in (hits or [])
        )
        if not has_any and len(text or "") >= 120 and _groq_extract_budget(job_id):
            try:
                from genspark.extractor import _llm_extract_emails

                ghits = _llm_extract_emails(text, final or url)
                if ghits:
                    hits = list(hits or []) + list(ghits)
                    print(
                        f"[{worker_id}] groq found +{len(ghits)} emails in {url[:70]}",
                        flush=True,
                    )
            except Exception as gexc:  # noqa: BLE001
                print(f"[{worker_id}] groq extract failed: {gexc}", flush=True)
        for hit in hits:
            em = str(hit.get("email") or "").strip().lower()
            if not em:
                continue
            score = 0.85
            if any(k in text.lower() for k in ("corresponding", "e-mail", "email", "orcid")):
                score = max(score, 0.92)
            if save_email(
                job_id,
                em,
                score,
                final or url,
                name=str(hit.get("text") or ""),
                role="author",
                context="frontier",
            ):
                new_n += 1
        mark_done(job_id, key)
        if new_n:
            print(f"[{worker_id}] +{new_n} emails from PDF {url[:70]}", flush=True)
        return new_n
    except Exception as exc:  # noqa: BLE001
        msg = str(exc).lower()
        # Do not guess replacement PDF URLs. Only use real links from pages.
        if "too_large" in msg:
            mark_skip(job_id, key, msg[:80])
            return 0
        if "not_pdf" in msg:
            # Files can fail once (rate limit, garbled body, temporary HTML
            # error page). Retry before giving up instead of silently skipping.
            if attempts <= 3:
                mark_retry(job_id, key, attempts, slow=False)
            else:
                mark_skip(job_id, key, msg[:80])
            return 0
        mark_retry(job_id, key, attempts, slow=True)
        print(f"[{worker_id}] retry {url[:70]}: {exc}", flush=True)
        return 0


def _openalex_source_id(issn: str) -> str:
    """Resolve an ISSN to an OpenAlex source id (cached on the job doc)."""
    issn = (issn or "").strip()
    if not issn:
        return ""
    try:
        import urllib.request, json
        url = f"https://api.openalex.org/sources?filter=issn:{issn}"
        req = urllib.request.Request(url, headers={"User-Agent": "genspark/1.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            d = json.loads(r.read())
        res = (d.get("results") or [])
        if res:
            return str(res[0].get("id") or "").rstrip("/").split("/")[-1]
    except Exception:
        pass
    return ""


def discover_openalex_pdfs(job: dict[str, Any], limit: int = 500) -> tuple[list[str], str]:
    """Fetch a batch of direct PDF URLs from OpenAlex for a journal (by ISSN).

    Returns (pdf_urls, next_cursor). Cursor is stored on the job doc so the
    next batch can continue where this one stopped.
    """
    issn = str(job.get("issn") or "").strip()
    if not issn:
        return [], ""
    source_id = str(job.get("openalexSourceId") or "").strip()
    if not source_id:
        source_id = _openalex_source_id(issn)
        if source_id:
            try:
                queue.db().jobs.update_one(
                    {"id": job.get("id")}, {"$set": {"openalexSourceId": source_id}}
                )
            except Exception:
                pass
    if not source_id:
        return [], ""
    api_key = os.environ.get("OPENALEX_API_KEY", "").strip()
    pdfs: list[str] = []
    deadline = time.monotonic() + 60.0
    try:
        import urllib.request, json, urllib.parse
        if api_key:
            # Cursor paging unlocks the full catalog (>10k works).
            cursor = str(job.get("openalexCursor") or "*").strip() or "*"
            while len(pdfs) < limit and time.monotonic() < deadline and cursor:
                params = {
                    "filter": f"primary_location.source.id:{source_id}",
                    "per-page": "100",
                    "cursor": cursor,
                    "select": "primary_location,publication_date",
                    "sort": "publication_date:desc",
                }
                params["api_key"] = api_key
                url = "https://api.openalex.org/works?" + urllib.parse.urlencode(params)
                req = urllib.request.Request(url, headers={"User-Agent": "genspark/1.0"})
                with urllib.request.urlopen(req, timeout=30) as r:
                    d = json.loads(r.read())
                res = d.get("results") or []
                if not res:
                    cursor = ""
                    break
                for w in res:
                    pl = w.get("primary_location") or {}
                    pu = pl.get("pdf_url")
                    if pu and isinstance(pu, str) and pu.startswith("http"):
                        pdfs.append(pu)
                        if len(pdfs) >= limit:
                            break
                cursor = str(d.get("meta", {}).get("next_cursor") or "").strip()
        else:
            # Anonymous page paging caps at 100 pages (10k works).
            page = int(job.get("openalexPage") or 1)
            while len(pdfs) < limit and time.monotonic() < deadline:
                if page > 100:
                    break
                params = {
                    "filter": f"primary_location.source.id:{source_id}",
                    "per-page": "100",
                    "page": str(page),
                    "select": "primary_location,publication_date",
                    "sort": "publication_date:desc",
                }
                url = "https://api.openalex.org/works?" + urllib.parse.urlencode(params)
                req = urllib.request.Request(url, headers={"User-Agent": "genspark/1.0"})
                with urllib.request.urlopen(req, timeout=30) as r:
                    d = json.loads(r.read())
                res = d.get("results") or []
                if not res:
                    break
                for w in res:
                    pl = w.get("primary_location") or {}
                    pu = pl.get("pdf_url")
                    if pu and isinstance(pu, str) and pu.startswith("http"):
                        pdfs.append(pu)
                        if len(pdfs) >= limit:
                            break
                page += 1
            # Persist next page
            try:
                queue.db().jobs.update_one(
                    {"id": job.get("id")},
                    {"$set": {"openalexPage": page}},
                )
            except Exception:
                pass
    except Exception as exc:  # noqa: BLE001
        print(f"[openalex] {exc}", flush=True)
    # Persist cursor for next batch (cursor mode)
    if api_key:
        try:
            queue.db().jobs.update_one(
                {"id": job.get("id")},
                {"$set": {"openalexCursor": cursor}},
            )
        except Exception:
            pass
    # Dedupe
    seen: set[str] = set()
    out: list[str] = []
    for u in pdfs:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out[:limit], ""


def _resolve_job_issn(job: dict[str, Any]) -> str:
    """Return ISSN for a job, parsing it from the source URL/title if needed."""
    issn = str(job.get("issn") or "").strip()
    if issn:
        return issn
    for cand in (job.get("sourceUrl") or "", job.get("sourceText") or "", job.get("title") or ""):
        try:
            from urllib.parse import urlparse, parse_qs
            q = parse_qs(urlparse(str(cand)).query)
            for key in ("issn", "ISSN"):
                if q.get(key):
                    issn = str(q[key][0]).strip()
                    if issn:
                        return issn
        except Exception:
            pass
        m = re.search(r"issn[=:\s]*\(?([0-9]{4}-?[0-9]{3}[0-9Xx])\)?", str(cand), re.I)
        if m:
            return m.group(1).strip()
    return ""


def seed_job_frontier(job: dict[str, Any]) -> int:
    """Load initial issue URLs from job into frontier (once)."""
    job_id = job.get("id") or ""
    ensure_indexes()
    db = queue.db()
    # Resolve ISSN (from job doc or source URL) and persist it.
    issn = _resolve_job_issn(job)
    if issn and not job.get("issn"):
        job["issn"] = issn
        try:
            db.jobs.update_one({"id": job_id}, {"$set": {"issn": issn}})
        except Exception:
            pass
    # already seeded?
    if db.frontier.count_documents({"job": job_id}, limit=1):
        return 0
    urls: list[str] = []
    for line in (job.get("sourceText") or "").replace(",", "\n").splitlines():
        line = line.strip()
        if line.startswith("http"):
            urls.append(line)
    seed = (job.get("sourceUrl") or "").strip()
    if seed.startswith("http") and seed not in urls:
        urls.insert(0, seed)
    # Expand archive + OAI discovery for every journal of the job. When the
    # seed is a site root, sourceText lists the individual journals.
    jseeds = _job_journal_seeds(job)
    if not jseeds and seed.startswith("http"):
        jseeds = [seed]
    for js in jseeds:
        archive_url = f"{js.rstrip('/')}/issue/archive"
        if archive_url not in urls:
            urls.append(archive_url)
    issue_extra, oai_articles = discover_job_seed_urls(job)
    for u in issue_extra:
        if u not in urls:
            urls.append(u)
    added = enqueue_urls(job_id, urls, kind="issue", rank_base=0)
    # OAI-PMH is the standard OJS article index. It gives every article URL
    # even when the theme has no archive page or custom pagination.
    if oai_articles:
        added += enqueue_urls(job_id, oai_articles, kind="article", rank_base=5000)
    # OpenAlex: for journals that expose an ISSN (e.g. IEEE Xplore, where the
    # OJS issue pages are not scrapable), fetch direct PDF URLs from OpenAlex.
    _issn = _resolve_job_issn(job)
    if _issn:
        job["issn"] = _issn
        pdfs, _ = discover_openalex_pdfs(job, limit=500)
        if pdfs:
            added += enqueue_urls(job_id, pdfs, kind="pdf", rank_base=10000, scope_seed="")
            print(f"[seed] openalex seeded {len(pdfs)} pdfs", flush=True)
    return added


def run_frontier_bulk(job: dict[str, Any], worker_id: str, deadline: float) -> dict[str, Any]:
    """Drain / help drain a bulk job via Mongo frontier. Safe for multi-worker."""
    job_id = job["id"]
    target = clamp_target(job.get("targetEmails"))
    ensure_indexes()

    seeded = seed_job_frontier(job)
    if seeded:
        queue.patch(job_id, stage=f"Frontier seeded with {seeded} issue URLs", progress=5)

    released = release_dead_leases(job_id)
    if released:
        print(f"[{worker_id}] released {released} dead leases", flush=True)

    # Mark enumeration intent on job
    queue.patch(job_id, stage="Frontier workers extracting…", progress=8)

    last_emails_n = -1
    last_emails_at = 0.0
    last_beat = 0.0
    last_release = 0.0
    idle_rounds = 0
    while time.time() < deadline:
        now_b = time.time()
        if now_b - last_beat >= 15:
            last_beat = now_b
            try:
                queue.beat(worker_id, "busy", 0, job_id)
            except Exception:
                pass
        if now_b - last_release >= 20:
            last_release = now_b
            try:
                release_dead_leases(job_id)
            except Exception:
                pass
        cur = queue.db().jobs.find_one({"id": job_id}, {"status": 1}) or {}
        if cur.get("status") not in ("running", "queued"):
            return {"summary": "stopped", "count": unique_count(job_id)}
        uniq = unique_count(job_id)
        if target > 0 and uniq >= target:
            _try_finish_bulk(job_id, worker_id, target)
            hits = list_emails(job_id, limit=target)
            summary = (
                f"Done — {len(hits)} unique emails (hit target {target}) via frontier."
            )
            return {"summary": summary, "count": len(hits)}

        item = claim_item(job_id, worker_id)
        if item:
            idle_rounds = 0
            process_item(job_id, item, worker_id)
            uniq = unique_count(job_id)
            pct = min(95, 5 + int(90 * uniq / max(target or 1, 1))) if target else min(95, 10 + uniq // 5)
            patch: dict[str, Any] = {
                "stage": f"Frontier… {uniq}" + (f"/{target}" if target else "") + " unique emails",
                "progress": pct,
                "emailsTotal": uniq,
            }
            now_t = time.time()
            if uniq != last_emails_n and (now_t - last_emails_at >= 0.8 or uniq - last_emails_n >= 5):
                patch["emails"] = list_emails(job_id, limit=300)
                last_emails_n = uniq
                last_emails_at = now_t
            queue.patch(job_id, **patch)
            continue

        # nothing to claim
        pending = pending_or_leased(job_id)
        if pending == 0:
            if deferred_count(job_id) > 0:
                # A held batch exists for later. Finish without expanding.
                _try_finish_bulk(job_id, worker_id, target)
                cur = queue.db().jobs.find_one({"id": job_id}, {"status": 1}) or {}
                if cur.get("status") not in ("running", "queued"):
                    hits = list_emails(job_id, limit=max(target or 5000, 5000))
                    return {"summary": "finished", "count": len(hits)}
                idle_rounds = 0
                time.sleep(2)
                continue
            # try one more discovery expansion from every journal of the job
            seed = (job.get("sourceUrl") or "").strip()
            more_issues, more_articles = discover_job_seed_urls(job, deadline_seconds=45.0)
            # only enqueue truly new
            added = enqueue_urls(job_id, more_issues, kind="issue", rank_base=10_000)
            added += enqueue_urls(job_id, more_articles, kind="article", rank_base=15_000)
            # OpenAlex: keep feeding PDFs for ISSN-backed journals.
            _j = queue.db().jobs.find_one({"id": job_id}) or job
            _issn = _resolve_job_issn(_j)
            if added == 0 and _issn:
                _j["issn"] = _issn
                pdfs, _ = discover_openalex_pdfs(_j, limit=500)
                if pdfs:
                    added += enqueue_urls(job_id, pdfs, kind="pdf", rank_base=10_000, scope_seed="")
                    queue.patch(job_id, stage=f"OpenAlex +{len(pdfs)} PDFs", progress=15)
            if added:
                queue.patch(job_id, stage=f"Re-enumerated +{added} issue URLs", progress=15)
                idle_rounds = 0
                continue
            # Groq orchestration: identify more sources until the target is met.
            if seed and (target == 0 or uniq < target):
                rnd = _claim_groq_round(job_id, 6) if target > 0 else 0
                if rnd:
                    try:
                        added = _groq_orchestrate_discovery(job, seed, target, uniq, rnd)
                        if added:
                            queue.patch(
                                job_id,
                                stage=f"Groq orchestrator round {rnd} +{added} URLs · {uniq}"
                                + (f"/{target}" if target else "")
                                + " emails",
                                progress=15,
                            )
                            idle_rounds = 0
                            continue
                    except Exception as exc:  # noqa: BLE001
                        print(f"[{worker_id}] groq orchestration failed: {exc}", flush=True)
                elif idle_rounds == 0:
                    try:
                        from genspark.journal_nav import map_journal

                        mapped = map_journal(seed, max_steps=6)
                        nav_page = [
                            u
                            for u in list(mapped.get("issue_urls") or [])
                            + list(mapped.get("article_urls") or [])
                            if isinstance(u, str)
                        ]
                        added = enqueue_urls(job_id, nav_page, kind="issue", rank_base=20_000)
                        if added:
                            queue.patch(
                                job_id,
                                stage=f"Groq navigator +{added} URLs · {uniq}"
                                + (f"/{target}" if target else "")
                                + " emails",
                                progress=15,
                            )
                            idle_rounds = 0
                            continue
                    except Exception as exc:  # noqa: BLE001
                        print(f"[{worker_id}] groq navigation failed: {exc}", flush=True)
            idle_rounds += 1
            if idle_rounds >= 3:
                # Finish only under the shared finisher lock, and only after a
                # last re-check that no URLs appeared meanwhile.
                _try_finish_bulk(job_id, worker_id, target)
                cur = queue.db().jobs.find_one({"id": job_id}, {"status": 1}) or {}
                if cur.get("status") not in ("running", "queued"):
                    hits = list_emails(job_id, limit=max(target or 5000, 5000))
                    return {"summary": "finished", "count": len(hits)}
                idle_rounds = 0
                time.sleep(2)
                continue
        else:
            # others working — wait briefly
            time.sleep(3)
            idle_rounds += 1
            if idle_rounds > 40:
                # help finish: don't hang forever if peers died
                hits = list_emails(job_id, limit=max(target or 5000, 5000))
                if target and len(hits) >= target:
                    queue.complete(
                        job_id,
                        stage=f"Done — {target} unique emails (hit target) via frontier."[:240],
                        emails=hits[:target],
                        progress=100,
                    )
                    return {"summary": "target", "count": target}
                time.sleep(2)

    # deadline: leave job running for another worker if under target
    uniq = unique_count(job_id)
    hits = list_emails(job_id, limit=200)
    queue.patch(
        job_id,
        status="queued",  # requeue for another worker window
        stage=f"Lease ended with {uniq}" + (f"/{target}" if target else "") + " emails — continuing on next worker",
        progress=min(95, 5 + int(90 * uniq / max(target or 1, 1))) if target else 50,
        claimedBy="",
        finisher="",
        emails=hits,
    )
    return {"summary": "redispatch", "count": uniq}


def _owner_alive(job: dict[str, Any], max_age_seconds: int = 90) -> bool:
    claimed = (job.get("claimedBy") or "").strip()
    if not claimed:
        return False
    try:
        w = queue.db().workers.find_one({"id": claimed}, {"lastSeen": 1}) or {}
        seen = str(w.get("lastSeen") or "")
        if not seen:
            return False
        dt = datetime.fromisoformat(seen.replace("Z", "+00:00"))
        return (_now() - dt).total_seconds() < max_age_seconds
    except Exception:
        return False


def _try_finish_bulk(job_id: str, worker_id: str, target: int) -> None:
    """One worker completes the job; may also expand with Groq if still under target."""
    target = clamp_target(target)
    db = queue.db()
    stale_cutoff = _iso(_now() - timedelta(minutes=2))
    claimed = db.jobs.find_one_and_update(
        {
            "id": job_id,
            "status": "running",
            "$or": [
                {"finisher": {"$exists": False}},
                {"finisher": ""},
                {"finisherAt": {"$lt": stale_cutoff}},
            ],
        },
        {"$set": {"finisher": worker_id, "finisherAt": _iso(), "updatedAt": _iso()}},
        return_document=ReturnDocument.AFTER,
    )
    if not claimed:
        return
    try:
        cur_job = db.jobs.find_one({"id": job_id}, {"status": 1}) or {}
        if cur_job.get("status") != "running":
            db.jobs.update_one({"id": job_id}, {"$set": {"finisher": "", "finisherAt": ""}})
            return
        # Dead workers must not block completion with a leased item.
        release_dead_leases(job_id)
        uniq = unique_count(job_id)
        if target > 0 and uniq >= target:
            hits = list_emails(job_id, limit=target)
            summary = f"Done — {len(hits)} unique emails (hit target {target}) via frontier."
            queue.complete(job_id, stage=summary[:240], emails=hits[:target], progress=100)
            return
        if pending_or_leased(job_id) > 0:
            db.jobs.update_one({"id": job_id}, {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}})
            return
        if deferred_count(job_id) > 0:
            # A held batch exists for later. Complete without expanding.
            hits = list_emails(job_id, limit=max(target or 5000, 5000))
            summary = (
                f"Done — {len(hits)} unique emails via frontier. "
                f"{deferred_count(job_id)} PDFs are deferred for the next batch."
            )
            queue.complete(job_id, stage=summary[:240], emails=hits, progress=100)
            return
        job = db.jobs.find_one({"id": job_id}, {"sourceUrl": 1, "sourceText": 1, "issn": 1, "openalexCursor": 1, "openalexSourceId": 1}) or {}
        seed = (job.get("sourceUrl") or "").strip()
        added = 0
        try:
            more_issues, more_articles = discover_job_seed_urls(job, deadline_seconds=45.0)
            added = enqueue_urls(job_id, more_issues, kind="issue", rank_base=30_000)
            added += enqueue_urls(job_id, more_articles, kind="article", rank_base=35_000)
            _issn = _resolve_job_issn(job)
            if added == 0 and _issn:
                job["issn"] = _issn
                pdfs, _ = discover_openalex_pdfs(job, limit=500)
                added += enqueue_urls(job_id, pdfs, kind="pdf", rank_base=30_000, scope_seed="")
        except Exception as exc:  # noqa: BLE001
            print(f"[{worker_id}] re-enumerate failed: {exc}", flush=True)
        if added:
            db.jobs.update_one({"id": job_id}, {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}})
            queue.patch(job_id, stage=f"Re-enumerated +{added} issue URLs", progress=15)
            return
        if seed and (target == 0 or uniq < target):
            rnd = _claim_groq_round(job_id, 6) if target > 0 else 1
            if rnd:
                try:
                    added = _groq_orchestrate_discovery(
                        {"id": job_id, "sourceUrl": seed}, seed, target, uniq, rnd
                    )
                    if added:
                        db.jobs.update_one(
                            {"id": job_id},
                            {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}},
                        )
                        queue.patch(
                            job_id,
                            stage=f"Groq orchestrator round {rnd} +{added} URLs · {uniq}"
                            + (f"/{target}" if target else "")
                            + " emails",
                            progress=15,
                        )
                        return
                except Exception as exc:  # noqa: BLE001
                    print(f"[{worker_id}] groq orchestration failed: {exc}", flush=True)
            else:
                try:
                    from genspark.journal_nav import map_journal

                    mapped = map_journal(seed, max_steps=6)
                    nav_page = [
                        u
                        for u in list(mapped.get("issue_urls") or [])
                        + list(mapped.get("article_urls") or [])
                        if isinstance(u, str)
                    ]
                    added = enqueue_urls(job_id, nav_page, kind="issue", rank_base=40_000)
                    if added:
                        db.jobs.update_one(
                            {"id": job_id},
                            {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}},
                        )
                        queue.patch(job_id, stage=f"Groq navigator +{added} URLs · {uniq} emails", progress=15)
                        return
                except Exception as exc:  # noqa: BLE001
                    print(f"[{worker_id}] groq navigation failed: {exc}", flush=True)
        # Final guard: never complete while any frontier item can still run.
        if pending_or_leased(job_id) > 0:
            db.jobs.update_one({"id": job_id}, {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}})
            return
        hits = list_emails(job_id, limit=max(target or 5000, 5000))
        if not hits:
            queue.fail(
                job_id,
                f"0 emails extracted: no paper PDFs were opened (target was {target}). "
                "Check the journal link or start a new extraction.",
            )
            return
        summary = (
            f"Done — {len(hits)} unique emails"
            + (f" (target was {target}; archive exhausted)" if target else "")
            + " via frontier."
        )
        queue.complete(job_id, stage=summary[:240], emails=hits, progress=100)
    except Exception as exc:  # noqa: BLE001
        print(f"[{worker_id}] finish failed: {exc}", flush=True)
        db.jobs.update_one({"id": job_id}, {"$set": {"finisher": "", "finisherAt": "", "updatedAt": _iso()}})


def run_frontier_help(job: dict[str, Any], worker_id: str, deadline: float) -> dict[str, Any]:
    """Extra matrix workers join a running bulk job and drain its frontier.

    Each matrix worker runs several parallel lanes (FRONTIER_LANES, default 3)
    so a single slow PDF cannot block the worker and 15 workers give ~45
    concurrent fetches.
    """
    job_id = job.get("id") or ""
    if not job_id:
        return {"summary": "no job", "count": 0}
    target = clamp_target(job.get("targetEmails"))
    ensure_indexes()
    db = queue.db()
    released = release_dead_leases(job_id)
    if released:
        print(f"[{worker_id}] helper released {released} dead leases", flush=True)
    try:
        lanes = max(1, min(6, int(os.environ.get("FRONTIER_LANES") or 3)))
    except Exception:
        lanes = 3

    def _lane() -> int:
        processed = 0
        last_emails_n = -1
        last_emails_at = 0.0
        last_beat = 0.0
        last_release = 0.0
        while time.time() < deadline:
            now_b = time.time()
            if now_b - last_beat >= 15:
                last_beat = now_b
                try:
                    queue.beat(worker_id, "busy", 0, job_id)
                except Exception:
                    pass
            if now_b - last_release >= 20:
                last_release = now_b
                try:
                    release_dead_leases(job_id)
                except Exception:
                    pass
            cur = db.jobs.find_one({"id": job_id}, {"status": 1}) or {}
            if cur.get("status") != "running":
                break
            uniq = unique_count(job_id)
            if target > 0 and uniq >= target:
                break
            item = claim_item(job_id, worker_id)
            if not item:
                # All remaining items may be leased by other workers or by a
                # dead worker whose lease has not expired yet. Wait for them
                # instead of quitting and leaving the job stuck as "running".
                if pending_or_leased(job_id) <= 0:
                    break
                time.sleep(2)
                continue
            process_item(job_id, item, worker_id)
            processed += 1
            uniq = unique_count(job_id)
            pct = (
                min(95, 5 + int(90 * uniq / max(target or 1, 1)))
                if target
                else min(95, 10 + uniq // 5)
            )
            patch: dict[str, Any] = {
                "stage": f"Frontier… {uniq}" + (f"/{target}" if target else "") + " unique emails",
                "progress": pct,
            }
            now_t = time.time()
            if uniq != last_emails_n and (now_t - last_emails_at >= 0.8 or uniq - last_emails_n >= 5):
                patch["emails"] = list_emails(job_id, limit=300)
                last_emails_n = uniq
                last_emails_at = now_t
            queue.patch(job_id, **patch)
            if target > 0 and uniq >= target:
                _try_finish_bulk(job_id, worker_id, target)
                break
        return processed

    total = 0
    with ThreadPoolExecutor(max_workers=lanes) as pool:
        futs = [pool.submit(_lane) for _ in range(lanes)]
        for fut in futs:
            try:
                total += int(fut.result() or 0)
            except Exception as exc:  # noqa: BLE001
                print(f"[{worker_id}] helper lane failed: {exc}", flush=True)

    try:
        release_dead_leases(job_id)
        cur = db.jobs.find_one({"id": job_id}, {"status": 1, "claimedBy": 1}) or {}
        if cur.get("status") == "running" and pending_or_leased(job_id) == 0:
            # Shared finisher lock makes this safe even if the owner is alive.
            _try_finish_bulk(job_id, worker_id, target)
    except Exception:
        pass
    return {"summary": f"helper processed {total} items", "count": unique_count(job_id)}

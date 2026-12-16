"""Persistent article/PDF frontier for bulk email extraction.

Multiple matrix workers can drain one bulk job's frontier without
keeping the full crawl graph only in one process's memory.
"""
from __future__ import annotations

import hashlib
import io
import re
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urljoin, urlparse

from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from genspark import queue
from genspark.tough_fetch import tough_get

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
    timeout = 90.0 if slow else 35.0
    retries = 5 if slow else 3
    data, ctype = tough_get(url, timeout=timeout, retries=retries)
    if data[:4] != b"%PDF" and "pdf" not in (ctype or "").lower():
        # HTML wrapper — dig for download / bitstream
        wrap = data.decode("utf-8", "ignore")
        for pat in (
            r'citation_pdf_url"\s+content="([^"]+)"',
            r'href=["\'](https?://[^"\']*bitstream[^"\']+)["\']',
            r'href=["\']([^"\']*article/download/[^"\']+)["\']',
            r'(https?://rua\.ua\.es/bitstreams/[^\s"\']+/download)',
        ):
            m = re.search(pat, wrap, re.I)
            if m:
                data, ctype = tough_get(urljoin(url, m.group(1)), timeout=90.0, retries=5)
                if data[:4] == b"%PDF":
                    break
    if data[:4] != b"%PDF":
        raise RuntimeError("not_pdf")
    if len(data) > 25_000_000:
        raise RuntimeError("too_large")
    return data, url


def enqueue_urls(
    job_id: str,
    urls: list[str],
    *,
    kind: str = "issue",
    rank_base: int = 0,
) -> int:
    ensure_indexes()
    db = queue.db()
    n = 0
    for i, raw in enumerate(urls):
        u = (raw or "").strip()
        if not u.startswith("http"):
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
    lease = _iso(now + timedelta(minutes=10))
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
    # backoff 2 / 10 / 30 minutes
    mins = 2 if attempts <= 1 else (10 if attempts == 2 else 30)
    if attempts >= 4:
        queue.db().frontier.update_one(
            {"job": job_id, "key": key},
            {"$set": {"state": "failed", "updatedAt": _iso(), "owner": "", "lease": "", "slow": True}},
        )
        return
    nb = _iso(_now() + timedelta(minutes=mins))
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


def save_email(job_id: str, email: str, score: float, src: str) -> bool:
    """Return True if this email is newly inserted for the job."""
    ensure_indexes()
    db = queue.db()
    email = email.strip().lower()
    try:
        res = db.job_emails.update_one(
            {"job": job_id, "email": email},
            {
                "$max": {"score": float(score)},
                "$setOnInsert": {"src": src[:300], "createdAt": _iso()},
            },
            upsert=True,
        )
        return bool(res.upserted_id)
    except DuplicateKeyError:
        db.job_emails.update_one(
            {"job": job_id, "email": email},
            {"$max": {"score": float(score)}},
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
                "name": "",
                "role": "author",
                "confidence": float(r.get("score") or 0.8),
                "source": r.get("src") or "",
                "context": "frontier",
            }
        )
    return hits


def pending_or_leased(job_id: str) -> int:
    return queue.db().frontier.count_documents(
        {"job": job_id, "state": {"$in": ["pending", "leased"]}}
    )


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

    for base in candidates:
        empty_streak = 0
        for page in range(1, max_pages + 1):
            url = base if page == 1 else f"{base.rstrip('/')}/{page}"
            try:
                data, _ = tough_get(url, timeout=28, retries=3)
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
        if len(found) >= 20:
            break

    # Also accept volume URLs already on seed page
    try:
        data, _ = tough_get(seed, timeout=25, retries=3)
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


def expand_issue_to_pdfs(issue_url: str) -> list[str]:
    """Issue page → article/galley/pdf URLs."""
    try:
        from genspark.extractor import _issue_pdf_urls
    except Exception:
        _issue_pdf_urls = None  # type: ignore
    try:
        data, _ = tough_get(issue_url, timeout=30, retries=3)
        html = data.decode("utf-8", "ignore")
    except Exception:
        return []
    pdfs: list[str] = []
    if _issue_pdf_urls:
        try:
            pdfs = list(_issue_pdf_urls(issue_url, html) or [])
        except Exception:
            pdfs = []
    # Always collect galley + download patterns
    for href in re.findall(r'href=["\']([^"\']+)["\']', html, re.I):
        abs_u = urljoin(issue_url, href).split("#")[0]
        low = abs_u.lower()
        if (
            re.search(r"/article/view/\d+/\d+", low)
            or "/article/download/" in low
            or low.endswith(".pdf")
            or "bitstream" in low
        ):
            pdfs.append(abs_u)
        elif re.search(r"/article/view/\d+$", low):
            pdfs.append(abs_u)
    # rewrite view/A/G → download/A/G
    out: list[str] = []
    seen: set[str] = set()
    for u in pdfs:
        m = re.search(r"(https?://[^/]+)/article/view/(\d+)/(\d+)", u)
        candidates = [u]
        if m:
            candidates.insert(0, f"{m.group(1)}/article/download/{m.group(2)}/{m.group(3)}")
        for c in candidates:
            if c not in seen:
                seen.add(c)
                out.append(c)
    if not out:
        # Heuristics found nothing (unusual journal platform) — let Groq map it.
        try:
            from genspark.journal_nav import enrich_issue_pdfs

            out = [u for u in enrich_issue_pdfs(issue_url) if isinstance(u, str) and u.startswith("http")]
        except Exception:
            out = []
    return out[:80]


def process_item(job_id: str, item: dict[str, Any], worker_id: str) -> int:
    """Process one frontier item. Returns number of *new* emails saved."""
    url = item.get("url") or ""
    key = item.get("key") or _key(url)
    kind = item.get("kind") or "issue"
    attempts = int(item.get("attempts") or 1)
    new_n = 0

    try:
        if kind in ("issue", "article"):
            pdfs = expand_issue_to_pdfs(url)
            if not pdfs and kind == "issue":
                # try treat as pdf directly
                pdfs = [url]
            n = enqueue_urls(job_id, pdfs, kind="pdf", rank_base=int(item.get("rank") or 0) * 100)
            mark_done(job_id, key)
            print(f"[{worker_id}] expand {kind} → {n} pdfs · {url[:80]}", flush=True)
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
        emails = extract_emails(text)
        for em in emails:
            score = 0.85
            if any(k in text.lower() for k in ("corresponding", "e-mail", "email", "orcid")):
                score = 0.92
            if save_email(job_id, em, score, final or url):
                new_n += 1
        mark_done(job_id, key)
        if new_n:
            print(f"[{worker_id}] +{new_n} emails from PDF {url[:70]}", flush=True)
        return new_n
    except Exception as exc:  # noqa: BLE001
        msg = str(exc).lower()
        if "not_pdf" in msg or "too_large" in msg:
            mark_skip(job_id, key, msg[:80])
            return 0
        mark_retry(job_id, key, attempts, slow=True)
        print(f"[{worker_id}] retry {url[:70]}: {exc}", flush=True)
        return 0


def seed_job_frontier(job: dict[str, Any]) -> int:
    """Load initial issue URLs from job into frontier (once)."""
    job_id = job.get("id") or ""
    ensure_indexes()
    db = queue.db()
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
    # expand archive enumeration from seed
    extra = discover_issues_from_seed(seed or (urls[0] if urls else ""))
    for u in extra:
        if u not in urls:
            urls.append(u)
    return enqueue_urls(job_id, urls, kind="issue", rank_base=0)


def run_frontier_bulk(job: dict[str, Any], worker_id: str, deadline: float) -> dict[str, Any]:
    """Drain / help drain a bulk job via Mongo frontier. Safe for multi-worker."""
    job_id = job["id"]
    target = int(job.get("targetEmails") or 0)
    ensure_indexes()

    seeded = seed_job_frontier(job)
    if seeded:
        queue.patch(job_id, stage=f"Frontier seeded with {seeded} issue URLs", progress=5)

    # Mark enumeration intent on job
    queue.patch(job_id, stage="Frontier workers extracting…", progress=8)

    idle_rounds = 0
    while time.time() < deadline:
        uniq = unique_count(job_id)
        if target > 0 and uniq >= target:
            hits = list_emails(job_id, limit=target)
            summary = (
                f"Done — {len(hits)} unique emails (hit target {target}) via frontier."
            )
            queue.complete(job_id, stage=summary[:240], emails=hits[:target], progress=100)
            return {"summary": summary, "count": len(hits)}

        item = claim_item(job_id, worker_id)
        if item:
            idle_rounds = 0
            process_item(job_id, item, worker_id)
            uniq = unique_count(job_id)
            pct = min(95, 5 + int(90 * uniq / max(target or 1, 1))) if target else min(95, 10 + uniq // 5)
            # throttle full email list
            patch: dict[str, Any] = {
                "stage": f"Frontier… {uniq}" + (f"/{target}" if target else "") + " unique emails",
                "progress": pct,
            }
            if uniq % 5 == 0:
                patch["emails"] = list_emails(job_id, limit=200)
            queue.patch(job_id, **patch)
            continue

        # nothing to claim
        pending = pending_or_leased(job_id)
        if pending == 0:
            # try one more discovery expansion from sourceUrl
            seed = (job.get("sourceUrl") or "").strip()
            more = discover_issues_from_seed(seed, max_pages=40) if seed else []
            # only enqueue truly new
            added = enqueue_urls(job_id, more, kind="issue", rank_base=10_000)
            if added:
                queue.patch(job_id, stage=f"Re-enumerated +{added} issue URLs", progress=15)
                idle_rounds = 0
                continue
            # Groq navigator: find issues/papers the heuristics missed.
            if seed and idle_rounds == 0 and (target == 0 or uniq < target):
                try:
                    from genspark.journal_nav import map_journal

                    mapped = map_journal(seed, max_steps=6)
                    nav_pdf = [u for u in (mapped.get("pdf_urls") or []) if isinstance(u, str)]
                    nav_page = [
                        u
                        for u in list(mapped.get("issue_urls") or [])
                        + list(mapped.get("article_urls") or [])
                        if isinstance(u, str)
                    ]
                    added = enqueue_urls(job_id, nav_page, kind="issue", rank_base=20_000)
                    added += enqueue_urls(job_id, nav_pdf, kind="pdf", rank_base=20_000)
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
                hits = list_emails(job_id, limit=max(target or 5000, 5000))
                summary = (
                    f"Done — {len(hits)} unique emails"
                    + (f" (target was {target}; archive exhausted)" if target else "")
                    + " via frontier."
                )
                queue.complete(job_id, stage=summary[:240], emails=hits, progress=100)
                return {"summary": summary, "count": len(hits)}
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
        emails=hits,
    )
    return {"summary": "redispatch", "count": uniq}

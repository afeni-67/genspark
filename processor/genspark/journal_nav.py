"""Groq-powered journal navigator — maps any journal to issues/PDF routes."""
from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urljoin, urlparse

from genspark.tough_fetch import tough_get


def _groq_keys() -> list[str]:
    raw = os.environ.get("GROQ_API_KEYS") or os.environ.get("GROQ_API_KEY") or ""
    keys = [k.strip() for k in raw.split(",") if k.strip()]
    if keys:
        return keys
    try:
        from genspark.queue import db

        rows = list(db().groq_keys.find({"enabled": {"$ne": False}}, {"key": 1}).limit(8))
        return [str(r.get("key") or "").strip() for r in rows if r.get("key")]
    except Exception:
        return []


def _fetch_page(url: str) -> tuple[str, str]:
    data, ctype = tough_get(url, timeout=25, retries=3)
    text = data.decode("utf-8", "ignore") if data[:4] != b"%PDF" else ""
    return text, ctype


def _link_digest(html: str, base: str, limit: int = 80) -> list[dict[str, str]]:
    links: list[dict[str, str]] = []
    seen: set[str] = set()
    for m in re.finditer(r'<a[^>]+href=["\']([^"\']+)["\'][^>]*>([\s\S]*?)</a>', html, re.I):
        href = urljoin(base, m.group(1).replace("&amp;", "&")).split("#")[0]
        if not href.startswith("http"):
            continue
        try:
            if urlparse(href).netloc != urlparse(base).netloc:
                # allow known repo hosts
                if "rua.ua.es" not in href and "bitstream" not in href.lower():
                    continue
        except Exception:
            continue
        text = re.sub(r"<[^>]+>", " ", m.group(2))
        text = re.sub(r"\s+", " ", text).strip()[:80]
        if href in seen:
            continue
        seen.add(href)
        low = href.lower()
        kind = "other"
        if re.search(r"/issue/view/\d+", low) or re.search(r"[?&]volume=", low):
            kind = "issue"
        elif "archive" in low or "past-issue" in low:
            kind = "archive"
        elif re.search(r"/article/view/\d+/\d+", low) or low.endswith(".pdf"):
            kind = "pdf"
        elif re.search(r"/article/view/\d+", low):
            kind = "article"
        elif "download" in low or "bitstream" in low:
            kind = "pdf"
        links.append({"url": href, "text": text, "kind": kind})
        if len(links) >= limit:
            break
    return links


DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b"
GROQ_UA = "GensparkProcessor/1.1 (+research)"
_models_cache: dict[str, list[str]] = {}


def _is_chat_model(name: str) -> bool:
    low = (name or "").lower()
    bad = ("whisper", "orpheus", "prompt-guard", "guard", "tts", "embed")
    return bool(low) and not any(b in low for b in bad)


def groq_models(keys: list[str] | None = None) -> list[str]:
    """Return usable chat model ids for the first working key, in preference order."""
    keys = keys if keys is not None else _groq_keys()
    if not keys:
        return [os.environ.get("GROQ_MODEL") or DEFAULT_GROQ_MODEL]
    cache_key = keys[0][:12]
    cached = _models_cache.get(cache_key)
    available: list[str] = []
    if cached:
        available = cached
    else:
        for key in keys[:2]:
            try:
                req = urllib.request.Request(
                    "https://api.groq.com/openai/v1/models",
                    headers={
                        "Authorization": f"Bearer {key}",
                        "User-Agent": GROQ_UA,
                    },
                )
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = json.loads(resp.read().decode("utf-8", "ignore"))
                available = [
                    str(m.get("id"))
                    for m in (data.get("data") or [])
                    if _is_chat_model(str(m.get("id") or ""))
                ]
                if available:
                    _models_cache[cache_key] = available
                    break
            except Exception:
                continue
    preferred: list[str] = []
    env_model = (os.environ.get("GROQ_MODEL") or "").strip()
    for m in [env_model, DEFAULT_GROQ_MODEL, "openai/gpt-oss-20b", "qwen/qwen3.8-27b"]:
        if m and m not in preferred:
            preferred.append(m)
    if available:
        # Put models confirmed by the API first, then any configured model.
        ordered = [m for m in preferred if m in available]
        ordered += [m for m in available if m not in ordered]
        ordered += [m for m in preferred if m not in ordered]
        return ordered
    return preferred


def _groq_post(key: str, model: str, messages: list[dict[str, str]], max_tokens: int = 1200) -> tuple[int, str]:
    body = json.dumps(
        {
            "model": model,
            "temperature": 0.15,
            "max_tokens": max_tokens,
            "messages": messages,
        }
    ).encode()
    req = urllib.request.Request(
        "https://api.groq.com/openai/v1/chat/completions",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {key}",
            "User-Agent": GROQ_UA,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            data = json.loads(resp.read().decode("utf-8", "ignore"))
        return 200, (
            ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        ).strip()
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read().decode("utf-8", "ignore")[:300]
        except Exception:
            detail = ""
        return exc.code, detail


def _groq_chat(messages: list[dict[str, str]], model: str | None = None) -> str:
    keys = _groq_keys()
    if not keys:
        return ""
    models = groq_models(keys)
    if model:
        models = [model] + [m for m in models if m != model]
    last = ""
    for key in keys[:4]:
        for candidate in models[:6]:
            code, text = _groq_post(key, candidate, messages)
            if code == 200:
                return text
            last = f"{candidate}: HTTP {code} {text[:120]}"
            low = text.lower()
            # Model gone or no access: try the next available model.
            if code in (400, 404) and any(
                w in low for w in ("model_not_found", "does not exist", "not found", "no access")
            ):
                continue
            # Auth / rate limit: move to the next key.
            break
    return last


def map_journal(seed_url: str, max_steps: int = 6) -> dict[str, Any]:
    """
    Navigate a journal site with Groq guidance.
    Returns {issue_urls, pdf_urls, article_urls, notes, steps}.
    """
    seed = (seed_url or "").strip()
    if not seed.startswith("http"):
        return {"issue_urls": [], "pdf_urls": [], "article_urls": [], "notes": "bad url", "steps": []}

    issue_urls: list[str] = []
    pdf_urls: list[str] = []
    article_urls: list[str] = []
    visited: set[str] = set()
    queue: list[str] = [seed]
    steps: list[str] = []
    notes: list[str] = []

    # Always try common OJS entry points
    try:
        p = urlparse(seed)
        root = f"{p.scheme}://{p.netloc}"
        for path in ("/issue/archive", "/issue/current", "/archives", "/index.php/issue/archive"):
            queue.append(urljoin(root + "/", path.lstrip("/")))
    except Exception:
        pass

    # Dedupe queue
    seen_q: set[str] = set()
    queue = [u for u in queue if not (u in seen_q or seen_q.add(u))]

    step = 0
    while queue and step < max_steps:
        url = queue.pop(0)
        if url in visited:
            continue
        visited.add(url)
        step += 1
        try:
            html, ctype = _fetch_page(url)
        except Exception as exc:  # noqa: BLE001
            steps.append(f"fetch-fail {url}: {exc}")
            continue
        if not html or len(html) < 80:
            steps.append(f"empty {url}")
            continue

        links = _link_digest(html, url)
        for L in links:
            if L["kind"] == "issue":
                issue_urls.append(L["url"])
            elif L["kind"] == "pdf":
                pdf_urls.append(L["url"])
            elif L["kind"] == "article":
                article_urls.append(L["url"])

        # Heuristic expand archive links
        for L in links:
            if L["kind"] in ("archive", "issue") and L["url"] not in visited and len(queue) < 40:
                queue.append(L["url"])

        # Ask Groq what to open next / what patterns mean
        digest = {
            "page": url,
            "title": (re.search(r"<title[^>]*>([\s\S]*?)</title>", html, re.I) or [None, ""])[1][:120],
            "links": links[:50],
            "known_issues": len(set(issue_urls)),
            "known_pdfs": len(set(pdf_urls)),
        }
        prompt = (
            "You are mapping an academic journal website for email extraction from paper PDFs.\n"
            "Given this page digest (JSON), reply with ONLY JSON:\n"
            "{\n"
            '  "journal_title": string,\n'
            '  "platform": "ojs"|"wordpress"|"custom"|"unknown",\n'
            '  "issue_urls": [urls that are full issue listings],\n'
            '  "pdf_or_galley_urls": [direct paper PDF or OJS galley URLs],\n'
            '  "next_fetch": [up to 5 important URLs still needed: archives, older issues],\n'
            '  "pdf_pattern": "how PDFs are linked, e.g. /article/view/ID/GALLEY or rua.ua.es/bitstreams",\n'
            '  "notes": "one short sentence"\n'
            "}\n"
            "Prefer newest issues first. Never invent hostnames.\n\n"
            f"{json.dumps(digest)[:10000]}"
        )
        out = _groq_chat(
            [
                {
                    "role": "system",
                    "content": "Journal cartographer. JSON only. Help find issues and paper PDFs.",
                },
                {"role": "user", "content": prompt},
            ]
        )
        m = re.search(r"\{[\s\S]*\}", out or "")
        if not m:
            steps.append(f"llm-skip {url}")
            continue
        try:
            plan = json.loads(m.group(0))
        except Exception:
            steps.append(f"llm-badjson {url}")
            continue

        for u in plan.get("issue_urls") or []:
            if isinstance(u, str) and u.startswith("http"):
                issue_urls.append(u)
        for u in plan.get("pdf_or_galley_urls") or []:
            if isinstance(u, str) and u.startswith("http"):
                pdf_urls.append(u)
        for u in plan.get("next_fetch") or []:
            if isinstance(u, str) and u.startswith("http") and u not in visited and len(queue) < 40:
                queue.append(u)
        if plan.get("notes"):
            notes.append(str(plan.get("notes"))[:160])
        if plan.get("pdf_pattern"):
            notes.append("pdf_pattern: " + str(plan.get("pdf_pattern"))[:120])
        steps.append(
            f"mapped {url} → issues={len(plan.get('issue_urls') or [])} "
            f"pdfs={len(plan.get('pdf_or_galley_urls') or [])} next={len(plan.get('next_fetch') or [])}"
        )

    def uniq(seq: list[str]) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for u in seq:
            u = u.strip()
            if u and u not in seen:
                seen.add(u)
                out.append(u)
        return out

    return {
        "issue_urls": uniq(issue_urls)[:300],
        "pdf_urls": uniq(pdf_urls)[:500],
        "article_urls": uniq(article_urls)[:500],
        "notes": notes[:12],
        "steps": steps[:20],
    }


def groq_suggest_sources(seed_url: str, context: dict[str, Any] | None = None, limit: int = 20) -> list[dict[str, str]]:
    """Ask Groq to identify more crawl sources for a journal (or a site).

    Returns a list of {"url", "kind"} where kind is issue | article | pdf.
    The URLs are only suggestions; the frontier still checks scope and dedupe.
    """
    seed = (seed_url or "").strip()
    if not seed.startswith("http"):
        return []
    host = ""
    try:
        host = urlparse(seed).netloc.lower()
    except Exception:
        pass
    ctx = context or {}
    prompt = (
        "You orchestrate a journal email-extraction crawl. Identify more real pages to open "
        "so the crawler reaches its email target.\n"
        f"Seed URL: {seed}\n"
        f"Host: {host}\n"
        f"Job context (JSON): {json.dumps(ctx)[:4000]}\n\n"
        "Use only URLs you can infer from the site's real patterns: archive pagination "
        "(/issue/archive/2, /issue/archive/3, ...), issue pages (/issue/view/N), volume pages, "
        "OJS OAI endpoints, sitemaps, and article/galley PDF links (/article/view/ID/GALLEY, "
        "/article/download/ID/GALLEY, /bitstreams/..., *.pdf).\n"
        "Prefer older issues and archives when the crawl is already deep. Never invent unrelated hosts.\n"
        "Reply with ONLY JSON:\n"
        '{"sources": [{"url": "https://...", "kind": "issue|article|pdf"}]}\n'
        f"Return at most {limit} sources. No commentary."
    )
    out = _groq_chat(
        [
            {
                "role": "system",
                "content": "Journal crawl orchestrator. JSON only. Never invent unrelated hosts.",
            },
            {"role": "user", "content": prompt},
        ]
    )
    m = re.search(r"\{[\s\S]*\}", out or "")
    if not m:
        return []
    try:
        parsed = json.loads(m.group(0))
    except Exception:
        return []
    rows = parsed.get("sources") if isinstance(parsed, dict) else parsed
    found: list[dict[str, str]] = []
    seen: set[str] = set()
    for row in rows or []:
        if isinstance(row, str):
            u, kind = row, "article"
        elif isinstance(row, dict):
            u = str(row.get("url") or "").strip()
            kind = str(row.get("kind") or "article").strip().lower()
        else:
            continue
        if not u.startswith("http") or u in seen:
            continue
        try:
            h = urlparse(u).netloc.lower()
        except Exception:
            continue
        if host and h != host and "bitstream" not in u.lower():
            continue
        if kind not in ("issue", "article", "pdf"):
            kind = "article"
        seen.add(u)
        found.append({"url": u, "kind": kind})
        if len(found) >= limit:
            break
    return found


def _local_alt_urls(url: str) -> list[str]:
    """Cheap local alternates (view ↔ download) before asking Groq."""
    alts: list[str] = []
    m = re.search(r"(https?://[^/]+(?:/index\.php/[^/]+)?)/article/view/(\d+)/(\d+)", url)
    if m:
        alts.append(f"{m.group(1)}/article/download/{m.group(2)}/{m.group(3)}")
    m = re.search(r"(https?://[^/]+(?:/index\.php/[^/]+)?)/article/download/(\d+)/(\d+)", url)
    if m:
        alts.append(f"{m.group(1)}/article/view/{m.group(2)}/{m.group(3)}")
    m = re.search(r"(https?://[^/]+(?:/index\.php/[^/]+)?)/article/view/(\d+)/?$", url)
    if m:
        alts.append(f"{m.group(1)}/article/download/{m.group(2)}")
    base = url.split("?")[0]
    if base != url:
        alts.append(base)
    seen: set[str] = set()
    out: list[str] = []
    for u in alts:
        if u and u != url and u not in seen:
            seen.add(u)
            out.append(u)
    return out


def groq_recover_links(url: str, error: str = "", kind: str = "pdf", limit: int = 10) -> list[str]:
    """Spin up Groq when a page/PDF fails, to propose replacement URLs."""
    out = _local_alt_urls(url)
    prompt = (
        "A journal extraction request failed. Find replacement URLs to try.\n"
        f"URL: {url}\nKind: {kind}\nError: {error[:300]}\n"
        "Reply with ONLY JSON: {\"urls\": [\"https://...\"]}.\n"
        "Rules: same journal host is preferred. Use the site's real URL patterns "
        "(OJS: /article/view/ID/GALLEY, /article/download/ID/GALLEY, /issue/view/ID; "
        "WordPress: /issues/files/*.pdf). Suggest archive/issue pages if the PDF is gone. "
        "Never invent unrelated hosts. Return at most 8 URLs."
    )
    out_text = _groq_chat(
        [
            {
                "role": "system",
                "content": "Journal URL repair assistant. JSON only. Never return the failed URL itself.",
            },
            {"role": "user", "content": prompt},
        ]
    )
    m = re.search(r"\{[\s\S]*\}", out_text or "")
    if not m:
        m = re.search(r"\[[\s\S]*\]", out_text or "")
    if m:
        try:
            parsed = json.loads(m.group(0))
            rows = parsed.get("urls") if isinstance(parsed, dict) else parsed
            for u in rows or []:
                if isinstance(u, str) and u.startswith("http") and u != url and u not in out:
                    out.append(u.strip())
        except Exception:
            pass
    return out[:limit]


def _oai_endpoints(seed: str) -> list[str]:
    """Candidate OAI-PMH endpoints for an OJS journal."""
    try:
        from genspark.frontier import _journal_base

        jbase = _journal_base(seed).rstrip("/")
    except Exception:
        return []
    p = urlparse(seed)
    root = f"{p.scheme}://{p.netloc}"
    out = [
        f"{jbase}/oai",
        f"{root}/oai",
        f"{jbase}/index.php/oai",
    ]
    seen: set[str] = set()
    return [u for u in out if u.startswith("http") and not (u in seen or seen.add(u))]


def discover_oai_articles(seed: str, limit: int = 400, max_pages: int = 6) -> list[str]:
    """Enumerate OJS articles through OAI-PMH.

    OJS ships a standard OAI endpoint at /oai (or /index.php/<journal>/oai).
    This works on every OJS theme/version, even when archive pagination is
    custom, JavaScript driven, or behind clean URLs. Returns article view URLs.
    """
    seed = (seed or "").strip()
    if not seed.startswith("http"):
        return []
    deadline = time.monotonic() + 35.0
    found: list[str] = []
    seen: set[str] = set()
    for endpoint in _oai_endpoints(seed):
        if time.monotonic() > deadline or len(found) >= limit:
            break
        url = f"{endpoint}?verb=ListRecords&metadataPrefix=oai_dc"
        token = ""
        page = 0
        got_any = False
        while page < max_pages and time.monotonic() < deadline and len(found) < limit:
            page += 1
            fetch_url = (
                f"{endpoint}?verb=ListRecords&resumptionToken={token}"
                if token
                else url
            )
            try:
                data, _ = tough_get(fetch_url, timeout=15, retries=2)
                text = data.decode("utf-8", "ignore")
            except Exception:
                break
            if "<OAI-PMH" not in text and "oai_dc" not in text:
                break
            got_any = True
            for m in re.finditer(r"<dc:identifier>([^<]+)</dc:identifier>", text, re.I):
                raw = m.group(1).strip()
                if not raw.startswith("http"):
                    continue
                href = raw.replace("&amp;", "&").split("#")[0]
                if not re.search(r"/article/view/[^/]+(/[^/?#]+)?", href, re.I):
                    continue
                if href not in seen:
                    seen.add(href)
                    found.append(href)
                if len(found) >= limit:
                    break
            tm = re.search(r"<resumptionToken[^>]*>([^<]+)</resumptionToken>", text, re.I)
            token = tm.group(1).strip() if tm else ""
            if not token:
                break
        if got_any:
            break
    return found[:limit]


def enrich_issue_pdfs(issue_url: str) -> list[str]:
    """Map a single issue page → paper/galley URLs via heuristics + Groq."""
    try:
        html, _ = _fetch_page(issue_url)
    except Exception as exc:  # noqa: BLE001
        try:
            return [u for u in groq_recover_links(issue_url, str(exc), kind="issue") if u.startswith("http")]
        except Exception:
            return []
    links = _link_digest(html, issue_url, limit=120)
    pdfs = [L["url"] for L in links if L["kind"] in ("pdf", "article")]
    # Groq refine if thin
    if len(pdfs) < 3:
        digest = {"page": issue_url, "links": links[:60]}
        out = _groq_chat(
            [
                {
                    "role": "system",
                    "content": "Find paper PDF/galley links on a journal issue page. JSON only.",
                },
                {
                    "role": "user",
                    "content": (
                        'Return {"pdf_urls":[...]} only.\n' + json.dumps(digest)[:8000]
                    ),
                },
            ]
        )
        m = re.search(r"\{[\s\S]*\}", out or "")
        if m:
            try:
                plan = json.loads(m.group(0))
                for u in plan.get("pdf_urls") or []:
                    if isinstance(u, str) and u.startswith("http"):
                        pdfs.append(u)
            except Exception:
                pass
    seen: set[str] = set()
    out: list[str] = []
    for u in pdfs:
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out[:80]

"""Extract public contact emails from storefront websites (Shopify-oriented)."""
from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
)

PATHS = [
    "/",
    "/pages/contact",
    "/pages/contact-us",
    "/pages/about",
    "/pages/about-us",
    "/contact",
    "/pages/support",
    "/policies/contact-information",
    "/pages/customer-service",
]

TLD_COUNTRY = {
    "uk": "United Kingdom",
    "gb": "United Kingdom",
    "us": "United States",
    "ca": "Canada",
    "au": "Australia",
    "de": "Germany",
    "fr": "France",
    "es": "Spain",
    "it": "Italy",
    "nl": "Netherlands",
    "in": "India",
    "ng": "Nigeria",
    "za": "South Africa",
    "br": "Brazil",
    "mx": "Mexico",
    "sg": "Singapore",
    "ae": "United Arab Emirates",
    "nz": "New Zealand",
    "ie": "Ireland",
    "se": "Sweden",
    "no": "Norway",
    "dk": "Denmark",
    "jp": "Japan",
    "ph": "Philippines",
    "pk": "Pakistan",
}

EMAIL_RE = re.compile(
    r"(?:mailto:)?([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})",
    re.I,
)

SKIP = re.compile(
    r"noreply|no-reply|donotreply|sentry\.|wixpress|example\.com|domain\.com|"
    r"email\.com|test@|placeholder|your@|cdn\.shopify|myshopify\.com$",
    re.I,
)


def _country_host(host: str) -> str:
    host = host.lower()
    if host.endswith(".myshopify.com"):
        return "Shopify-hosted"
    parts = host.split(".")
    if len(parts) >= 2:
        last = parts[-1]
        if last == "uk" and len(parts) >= 3 and parts[-2] == "co":
            return "United Kingdom"
        if last in TLD_COUNTRY:
            return TLD_COUNTRY[last]
    return "Unknown"


def _country_html(html: str, fallback: str) -> str:
    patterns = [
        (r"united states|\busa\b|u\.s\.a", "United States"),
        (r"united kingdom|england|scotland", "United Kingdom"),
        (r"canada", "Canada"),
        (r"australia", "Australia"),
        (r"germany|deutschland", "Germany"),
        (r"france", "France"),
        (r"india", "India"),
        (r"nigeria", "Nigeria"),
        (r"south africa", "South Africa"),
        (r"brazil|brasil", "Brazil"),
        (r"mexico|m[eé]xico", "Mexico"),
        (r"singapore", "Singapore"),
        (r"united arab emirates|\buae\b", "United Arab Emirates"),
    ]
    sample = html[:80_000]
    for pat, name in patterns:
        if re.search(pat, sample, re.I):
            return name
    return fallback


def _score(email: str) -> float:
    e = email.lower()
    if SKIP.search(e):
        return 0.1
    if re.search(r"\.(png|jpg|jpeg|gif|svg|webp|css|js)$", e):
        return 0.0
    if re.search(r"support@|hello@|info@|contact@|sales@|orders@|help@|service@", e):
        return 0.95
    return 0.78


def _fetch(url: str) -> str:
    try:
        import cloudscraper  # type: ignore

        session = cloudscraper.create_scraper(
            browser={"browser": "chrome", "platform": "windows", "mobile": False}
        )
    except Exception:
        session = requests.Session()
    r = session.get(
        url,
        timeout=18,
        headers={
            "User-Agent": UA,
            "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
        },
        allow_redirects=True,
    )
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}")
    return r.text


def _emails_from_html(html: str, source: str, country: str) -> list[dict[str, Any]]:
    # deobfuscate [at] / [dot]
    cleaned = re.sub(
        r"([a-zA-Z0-9._%+\-]+)\s*\[\s*at\s*\]\s*([a-zA-Z0-9.\-]+)\s*\[\s*dot\s*\]\s*([a-zA-Z]{2,})",
        r"\1@\2.\3",
        html,
        flags=re.I,
    )
    cleaned = re.sub(
        r"([a-zA-Z0-9._%+\-]+)\s+at\s+([a-zA-Z0-9.\-]+)\s+dot\s+([a-zA-Z]{2,})",
        r"\1@\2.\3",
        cleaned,
        flags=re.I,
    )
    found: dict[str, dict[str, Any]] = {}
    for m in EMAIL_RE.finditer(cleaned):
        email = (m.group(1) or "").lower().strip()
        if not email or len(email) > 80:
            continue
        conf = _score(email)
        if conf < 0.5:
            continue
        role = "store-contact" if re.search(r"support|help|contact|info|hello|sales|orders|service", email) else "public"
        prev = found.get(email)
        if not prev or prev["confidence"] < conf:
            found[email] = {
                "email": email,
                "confidence": conf,
                "role": role,
                "context": country,
                "source": source,
                "name": "",
                "country": country,
            }
    return list(found.values())


def extract_store(base_url: str) -> dict[str, Any]:
    raw = base_url.strip()
    if not raw.startswith("http"):
        raw = "https://" + raw
    parsed = urlparse(raw)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    host_country = _country_host(parsed.hostname or "")
    country = host_country
    merged: dict[str, dict[str, Any]] = {}
    shopify = "myshopify.com" in (parsed.hostname or "")

    for path in PATHS:
        url = origin if path == "/" else origin + path
        try:
            html = _fetch(url)
        except Exception:
            continue
        if re.search(r"cdn\.shopify\.com|Shopify\.theme|myshopify\.com", html, re.I):
            shopify = True
        country = _country_html(html, country)
        for hit in _emails_from_html(html, url, country):
            prev = merged.get(hit["email"])
            if not prev or prev["confidence"] < hit["confidence"]:
                hit["country"] = country
                merged[hit["email"]] = hit
        # JSON-LD / meta
        for m in re.finditer(r'"email"\s*:\s*"([^"]+@[^"]+)"', html, re.I):
            email = m.group(1).lower()
            conf = _score(email)
            if conf >= 0.5 and (email not in merged or merged[email]["confidence"] < conf):
                merged[email] = {
                    "email": email,
                    "confidence": conf,
                    "role": "store-contact",
                    "context": country,
                    "source": url,
                    "name": "",
                    "country": country,
                }

    return {
        "url": origin,
        "country": country,
        "emails": sorted(merged.values(), key=lambda h: (-h["confidence"], h["email"])),
        "shopifyLikely": shopify,
    }


def extract_batch(urls: list[str]) -> dict[str, Any]:
    list_urls = urls[:40]
    merged: dict[str, dict[str, Any]] = {}
    by_country: dict[str, int] = {}
    failures: list[str] = []
    stores = 0

    def one(u: str):
        return extract_store(u)

    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = {pool.submit(one, u): u for u in list_urls}
        for fut in as_completed(futs):
            u = futs[fut]
            try:
                result = fut.result()
                stores += 1
                for hit in result["emails"]:
                    e = hit["email"]
                    prev = merged.get(e)
                    if not prev or prev["confidence"] < hit["confidence"]:
                        merged[e] = hit
            except Exception as exc:  # noqa: BLE001
                failures.append(f"{u}: {exc}")

    for hit in merged.values():
        c = hit.get("country") or "Unknown"
        by_country[c] = by_country.get(c, 0) + 1

    hits = sorted(
        merged.values(),
        key=lambda h: ((h.get("country") or ""), -h["confidence"], h["email"]),
    )
    return {
        "hits": hits,
        "byCountry": by_country,
        "stores": stores,
        "failures": failures[:30],
    }


def parse_urls(raw: str) -> list[str]:
    text = (raw or "").replace("\r", "\n")
    chunks = re.split(r"[\n,;|•]+", text)
    out: list[str] = []
    for chunk in chunks:
        chunk = re.sub(r"^\s*(?:[\(\[]?\d+[\)\].:-]|[-*+])\s+", "", chunk.strip())
        for part in chunk.split():
            part = part.strip("<>\"'(),.")
            if not part or part.isdigit():
                continue
            if not re.match(r"^https?://", part, re.I):
                if "." not in part:
                    continue
                part = "https://" + part
            try:
                u = urlparse(part)
                if u.scheme not in ("http", "https") or not u.hostname:
                    continue
                path = u.path if u.path not in ("", "/") else ""
                norm = f"{u.scheme}://{u.hostname.lower()}{path}".rstrip("/")
                out.append(norm)
            except Exception:
                continue
    # unique preserve order
    seen = set()
    uniq = []
    for u in out:
        k = u.lower()
        if k not in seen:
            seen.add(k)
            uniq.append(u)
    return uniq[:1000]

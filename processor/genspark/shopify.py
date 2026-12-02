"""Fast parallel extraction of public emails from storefront websites (Shopify-oriented)."""
from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any
from urllib.parse import urlparse

import requests

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
)

# Contact / policy first — homepage is last (most promo/cookie modals).
CONTACT_PATHS = [
    "/pages/contact",
    "/pages/contact-us",
    "/contact",
    "/pages/support",
    "/pages/customer-service",
    "/pages/help",
    "/policies/contact-information",
    "/pages/about",
    "/pages/about-us",
    "/pages/faq",
    "/policies/privacy-policy",
    "/pages/privacy-policy",
]
HOME_PATHS = ["/"]
PATHS = CONTACT_PATHS + HOME_PATHS

TLD_COUNTRY = {
    "uk": "United Kingdom", "gb": "United Kingdom", "us": "United States",
    "ca": "Canada", "au": "Australia", "de": "Germany", "fr": "France",
    "es": "Spain", "it": "Italy", "nl": "Netherlands", "in": "India",
    "ng": "Nigeria", "za": "South Africa", "br": "Brazil", "mx": "Mexico",
    "sg": "Singapore", "ae": "United Arab Emirates", "nz": "New Zealand",
    "ie": "Ireland", "se": "Sweden", "no": "Norway", "dk": "Denmark",
    "jp": "Japan", "ph": "Philippines", "pk": "Pakistan", "bd": "Bangladesh",
    "my": "Malaysia", "id": "Indonesia", "th": "Thailand", "vn": "Vietnam",
    "pl": "Poland", "pt": "Portugal", "be": "Belgium", "ch": "Switzerland",
    "at": "Austria", "tr": "Turkey", "il": "Israel", "kr": "South Korea",
    "hk": "Hong Kong", "tw": "Taiwan", "ar": "Argentina", "cl": "Chile",
    "co": "Colombia", "pe": "Peru", "ke": "Kenya", "eg": "Egypt",
}

EMAIL_RE = re.compile(
    r"(?:mailto:)?([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,24})",
    re.I,
)

SKIP = re.compile(
    r"noreply|no-reply|donotreply|do-not-reply|sentry\.|wixpress|example\.com|"
    r"domain\.com|email\.com|test@|placeholder|your@|cdn\.shopify|"
    r"myshopify\.com$|webpack|sentry\.io|github\.com|schema\.org|"
    r"w3\.org|googleapis|gstatic|cloudflare|jquery",
    re.I,
)

_session = None


def _session_get():
    return None  # tough_get manages sessions

    try:
        import cloudscraper  # type: ignore

        _session = cloudscraper.create_scraper(
            browser={"browser": "chrome", "platform": "windows", "mobile": False}
        )
    except Exception:
        _session = requests.Session()
        _session.headers.update({"User-Agent": UA})
    return _session


def _country_host(host: str) -> str:
    host = (host or "").lower()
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
        (r"netherlands|holland", "Netherlands"),
        (r"pakistan", "Pakistan"),
        (r"bangladesh", "Bangladesh"),
    ]
    sample = html[:60_000]
    for pat, name in patterns:
        if re.search(pat, sample, re.I):
            return name
    return fallback


def _score(email: str) -> float:
    e = email.lower()
    if SKIP.search(e):
        return 0.05
    if re.search(r"\.(png|jpg|jpeg|gif|svg|webp|css|js|map)$", e):
        return 0.0
    if len(e) > 80 or e.count("@") != 1:
        return 0.0
    if re.search(r"support@|hello@|info@|contact@|sales@|orders@|help@|service@|team@|mail@", e):
        return 0.96
    return 0.8


def _fetch(url: str, timeout: float = 18.0) -> str:
    from genspark.tough_fetch import tough_get
    data, _ = tough_get(url, timeout=timeout, retries=4)
    return data.decode("utf-8", "ignore")[:400_000]


def _deobfuscate(html: str) -> str:
    html = re.sub(
        r"([a-zA-Z0-9._%+\-]+)\s*\[\s*at\s*\]\s*([a-zA-Z0-9.\-]+)\s*\[\s*dot\s*\]\s*([a-zA-Z]{2,})",
        r"\1@\2.\3",
        html,
        flags=re.I,
    )
    html = re.sub(
        r"([a-zA-Z0-9._%+\-]+)\s+at\s+([a-zA-Z0-9.\-]+)\s+dot\s+([a-zA-Z]{2,})",
        r"\1@\2.\3",
        html,
        flags=re.I,
    )
    html = re.sub(r"&#64;|%40", "@", html)
    return html



def strip_popups(html: str) -> str:
    """Remove cookie banners, newsletter modals, campaign overlays from HTML.
    These rarely hold store contact emails and add noise / false paths.
    """
    try:
        from bs4 import BeautifulSoup
    except Exception:
        return html
    soup = BeautifulSoup(html, "html.parser")
    # id/class keywords used by Shopify apps + consent tools
    keywords = (
        "cookie", "consent", "gdpr", "privacy-banner", "cc-banner",
        "newsletter", "popup", "pop-up", "modal", "overlay", "drawer",
        "campaign", "promo", "promotion", "discount", "klaviyo",
        "privy", "justuno", "optin", "subscribe", "exit-intent",
        "age-gate", "announcement-bar", "needsclick", "wisepops",
        "smile-", "attn-", "pepperjam", "shopify-section-popup",
    )
    for tag in list(soup.find_all(True)):
        try:
            cid = " ".join(tag.get("id") if isinstance(tag.get("id"), list) else [tag.get("id") or ""]).lower()
            cls = " ".join(tag.get("class") or []).lower()
            role = (tag.get("role") or "").lower()
            aria = (tag.get("aria-label") or "").lower()
            blob = f"{cid} {cls} {role} {aria}"
            if any(k in blob for k in keywords):
                # Keep footer/header shells that might include real contact lines
                if tag.name in ("footer", "header", "main", "body", "html"):
                    continue
                tag.decompose()
        except Exception:
            continue
    # Also drop script/style (not needed for emails)
    for tag in soup(["script", "style", "noscript", "svg"]):
        tag.decompose()
    return str(soup)


def _emails_from_html(html: str, source: str, country: str) -> list[dict[str, Any]]:
    cleaned = _deobfuscate(strip_popups(html))
    found: dict[str, dict[str, Any]] = {}

    # mailto + plain emails
    for m in EMAIL_RE.finditer(cleaned):
        email = (m.group(1) or "").lower().strip().rstrip(".")
        conf = _score(email)
        if conf < 0.5:
            continue
        role = (
            "store-contact"
            if re.search(r"support|help|contact|info|hello|sales|orders|service|team", email)
            else "public"
        )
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

    # JSON-LD / meta email fields
    for m in re.finditer(r'"email"\s*:\s*"([^"]+@[^"]+)"', cleaned, re.I):
        email = m.group(1).lower().strip()
        conf = _score(email)
        if conf >= 0.5 and (email not in found or found[email]["confidence"] < conf):
            found[email] = {
                "email": email,
                "confidence": conf,
                "role": "store-contact",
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
    country = _country_host(parsed.hostname or "")
    merged: dict[str, dict[str, Any]] = {}
    shopify = "myshopify.com" in (parsed.hostname or "")

    def fetch_path(path: str) -> tuple[str, str] | None:
        url = origin if path == "/" else origin + path
        try:
            html = _fetch(url)
            return url, html
        except Exception:
            return None

    def ingest(url: str, html: str) -> None:
        nonlocal country, shopify
        if re.search(r"cdn\.shopify\.com|Shopify\.theme|myshopify\.com", html, re.I):
            shopify = True
        country = _country_html(html, country)
        for hit in _emails_from_html(html, url, country):
            prev = merged.get(hit["email"])
            if not prev or prev["confidence"] < hit["confidence"]:
                hit["country"] = country
                merged[hit["email"]] = hit

    # 1) Contact / about / policy pages first (few promo popups vs homepage)
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(fetch_path, p) for p in CONTACT_PATHS]
        for fut in as_completed(futs):
            item = fut.result()
            if item:
                ingest(item[0], item[1])

    # 2) Homepage only if we still have weak coverage (promo-heavy)
    if len(merged) < 1:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futs = [pool.submit(fetch_path, p) for p in HOME_PATHS]
            for fut in as_completed(futs):
                item = fut.result()
                if item:
                    ingest(item[0], item[1])

    return {
        "url": origin,
        "country": country,
        "emails": sorted(merged.values(), key=lambda h: (-h["confidence"], h["email"])),
        "shopifyLikely": shopify,
    }


def extract_batch(
    urls: list[str],
    store_workers: int = 16,
    on_progress: Any = None,
) -> dict[str, Any]:
    """Extract many stores in parallel. on_progress(merged_hits, stores_done, failures)."""
    list_urls = urls[:80]
    merged: dict[str, dict[str, Any]] = {}
    by_country: dict[str, int] = {}
    failures: list[str] = []
    stores = 0

    def one(u: str):
        return extract_store(u)

    with ThreadPoolExecutor(max_workers=store_workers) as pool:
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
            if on_progress and (stores + len(failures)) % 3 == 0:
                try:
                    on_progress(list(merged.values()), stores, failures)
                except Exception:
                    pass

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
        "failures": failures[:40],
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
    seen: set[str] = set()
    uniq: list[str] = []
    for u in out:
        k = u.lower()
        if k not in seen:
            seen.add(k)
            uniq.append(u)
    return uniq[:1000]

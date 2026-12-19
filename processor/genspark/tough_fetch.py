"""Browser-like fetch that resists common bot walls / interstitial pages."""
from __future__ import annotations

import random
import threading
import time
from typing import Optional
from urllib.parse import urlparse

import requests

try:
    import urllib3

    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
except Exception:
    pass

# Hosts whose TLS chain is incomplete (missing intermediate cert). Python
# rejects them while browsers still open them. Retry those hosts with
# verify=False instead of failing the whole journal.
_INSECURE_HOSTS: set[str] = set()
_INSECURE_LOCK = threading.Lock()


def _host_of(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""


def _is_insecure_host(host: str) -> bool:
    with _INSECURE_LOCK:
        return host in _INSECURE_HOSTS


def _mark_insecure_host(host: str) -> None:
    if host:
        with _INSECURE_LOCK:
            _INSECURE_HOSTS.add(host)

try:
    import brotli as _brotli  # type: ignore
    _HAS_BROTLI = True
except Exception:
    try:
        import brotlicffi as _brotli  # type: ignore
        _HAS_BROTLI = True
    except Exception:
        _brotli = None  # type: ignore
        _HAS_BROTLI = False

# Never advertise brotli unless requests can decode it. Without the brotli
# package, requests leaves the response as raw brotli bytes (garbage), which
# made whole journal sites look like they had 0 PDF links and 0 emails.
ACCEPT_ENCODING = "gzip, deflate, br" if _HAS_BROTLI else "gzip, deflate"

CHROME_UAS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0",
]

CHALLENGE_MARKERS = (
    "just a moment",
    "one moment, please",
    "checking your browser",
    "cf-browser-verification",
    "cf-challenge",
    "_cf_chl",
    "attention required",
    "enable javascript and cookies",
    "please wait while we verify",
    "bot detection",
    "access denied",
    "unusual traffic",
    "verify you are human",
    "captcha-delivery",
    "px-captcha",
    "human verification",
    "ddos-guard",
    "challenge-platform",
)


def looks_garbled(data: bytes, content_type: str = "") -> bool:
    """True when a text response still looks compressed/binary."""
    if not data or len(data) < 200:
        return False
    ct = (content_type or "").lower()
    if "pdf" in ct or data[:4] == b"%PDF":
        return False
    if not any(x in ct for x in ("html", "text", "xml", "json")):
        return False
    head = data[:4000]
    if b"\x00" in head:
        return True
    bad = sum(1 for b in head if b < 9 or 13 < b < 32)
    return bad > max(4, int(len(head) * 0.02))


def _brotli_decode(data: bytes) -> bytes | None:
    if not _brotli or not data:
        return None
    try:
        return _brotli.decompress(data)
    except Exception:
        return None


def is_challenge(html_or_bytes: str | bytes, content_type: str = "") -> bool:
    if isinstance(html_or_bytes, bytes):
        head = html_or_bytes[:6000].decode("utf-8", "ignore").lower()
    else:
        head = (html_or_bytes or "")[:6000].lower()
    if any(m in head for m in CHALLENGE_MARKERS):
        return True
    # Very short HTML with challenge-like title
    if "cloudflare" in head and ("challenge" in head or "ray id" in head):
        return True
    return False


def _headers(url: str, ua: str) -> dict[str, str]:
    host = ""
    try:
        host = urlparse(url).hostname or ""
    except Exception:
        pass
    origin = ""
    try:
        p = urlparse(url)
        origin = f"{p.scheme}://{p.netloc}"
    except Exception:
        pass
    return {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": ACCEPT_ENCODING,
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Sec-CH-UA": '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
        "Sec-CH-UA-Mobile": "?0",
        "Sec-CH-UA-Platform": '"Windows"',
        "Connection": "keep-alive",
        **({"Referer": origin + "/"} if origin else {}),
    }


_local = threading.local()


def _plain_session() -> requests.Session:
    """Reuse one plain requests session per thread (fast path, no scraper)."""
    sess = getattr(_local, "session", None)
    if sess is None:
        sess = requests.Session()
        _local.session = sess
    return sess


def _make_session(ua: str):
    """Cloudscraper session for pages that actually hit a bot wall."""
    try:
        import cloudscraper  # type: ignore

        sess = cloudscraper.create_scraper(
            browser={"browser": "chrome", "platform": "windows", "mobile": False},
            delay=8,
        )
    except Exception:
        sess = requests.Session()
    sess.headers.update({"User-Agent": ua})
    return sess


def tough_get(
    url: str,
    *,
    timeout: float = 28.0,
    retries: int = 4,
    session: Optional[requests.Session] = None,
) -> tuple[bytes, str]:
    """
    GET with browser headers, cloudscraper when available, UA rotation, backoff on walls.
    Returns (body_bytes, content_type). Raises RuntimeError after retries.
    """
    last_err: Exception | None = None
    data = b""
    ctype = ""

    # Institutional repos (RAEI → rua.ua.es bitstreams) need longer timeouts
    low = (url or "").lower()
    if any(x in low for x in ("rua.ua.es", "bitstream", "/download", "article/view/", "article/download/")):
        timeout = max(timeout, 40.0)
        retries = max(retries, 2)

    saw_challenge = False
    identity_only = False
    for attempt in range(max(retries, 1)):
        ua = CHROME_UAS[attempt % len(CHROME_UAS)]
        if session is not None:
            sess = session
        elif saw_challenge:
            sess = _make_session(ua)
        else:
            sess = _plain_session()
            sess.headers["User-Agent"] = ua
        # refresh UA each attempt when using shared session
        try:
            hdrs = _headers(url, ua)
            if identity_only:
                hdrs["Accept-Encoding"] = "identity"
            if any(x in low for x in ("bitstream", "/download", ".pdf", "article/view/", "article/download/")):
                hdrs["Accept"] = "application/pdf,application/octet-stream,*/*;q=0.8"
                hdrs["Referer"] = "https://raei.ua.es/"
                hdrs["Sec-Fetch-Site"] = "cross-site"
            sess.headers.update(hdrs)
            insecure = _is_insecure_host(_host_of(url))
            if insecure:
                try:
                    resp = sess.get(url, timeout=timeout, allow_redirects=True, verify=False)
                except TypeError:
                    resp = sess.get(url, timeout=timeout, allow_redirects=True)
            else:
                resp = sess.get(url, timeout=timeout, allow_redirects=True)
            data = resp.content or b""
            ctype = resp.headers.get("Content-Type", "") or ""
            encoding = (resp.headers.get("Content-Encoding") or "").lower()
            if "br" in encoding and not _HAS_BROTLI:
                decoded = _brotli_decode(data)
                if decoded is None:
                    last_err = RuntimeError("brotli response could not be decoded")
                    identity_only = True
                    time.sleep(0.3)
                    continue
                data = decoded
            elif looks_garbled(data, ctype):
                decoded = _brotli_decode(data)
                if decoded is not None:
                    data = decoded
                else:
                    last_err = RuntimeError("undecoded compressed body")
                    identity_only = True
                    time.sleep(0.3)
                    continue
            # Soft accept 403/503 bodies — sometimes still HTML we can parse
            challenged = is_challenge(data, ctype)
            if resp.status_code >= 400 and not data:
                last_err = RuntimeError(f"HTTP {resp.status_code}")
                time.sleep(0.8 + attempt * 1.1 + random.random())
                continue
            if challenged and attempt < retries - 1:
                saw_challenge = True
                time.sleep(0.8 + attempt * 1.1 + random.random() * 0.5)
                # new session next attempt
                session = None
                continue
            if resp.status_code >= 400 and challenged:
                last_err = RuntimeError(f"Bot wall HTTP {resp.status_code}")
                time.sleep(0.5)
                continue
            # Success (even if residual challenge on last try — caller decides)
            return data, ctype
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            msg = str(exc).lower()
            if "certificate verify failed" in msg or "ssl" in msg and "certificate" in msg:
                host = _host_of(url)
                if host and not _is_insecure_host(host):
                    _mark_insecure_host(host)
                    print(f"[tough_fetch] incomplete TLS chain on {host} — retrying without cert check", flush=True)
                    continue
            time.sleep(0.7 + attempt * 0.9 + random.random() * 0.5)
            session = None

    raise RuntimeError(f"Fetch failed for {url}: {last_err}")

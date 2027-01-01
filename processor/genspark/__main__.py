"""Long-running claim loop. Empty queue does not exit early and does not kill the worker."""
from __future__ import annotations

import os
import tempfile
import time
import traceback
from pathlib import Path

from genspark.agent import run_gemini
from genspark.extractor import extract_source
from genspark.shopify import extract_batch, parse_urls
from genspark import queue


def worker_id() -> str:
    run = os.environ.get("GITHUB_RUN_ID") or "local"
    matrix = os.environ.get("MATRIX_INDEX", "")
    if matrix != "":
        return f"gha-{run}-m{matrix}"
    return f"gha-{run}"


def handle(job: dict, wid: str) -> None:
    job_id = job["id"]
    kind = job.get("type") or "ai-agent"
    queue.patch(job_id, stage="Reading the claimed job", progress=20)
    if kind == "shopify-extraction":
        queue.patch(job_id, stage="Shopify store crawl", progress=5)
        raw = job.get("sourceText") or ""
        urls = parse_urls(raw)
        total = max(len(urls), 1)

        def on_progress(hits, stores_done, failures):
            pct = min(95, int(100 * stores_done / total))
            queue.patch(
                job_id,
                stage=f"Shopify {stores_done}/{total} stores · {len(hits)} emails",
                progress=max(5, pct),
                emails=hits,
            )

        try:
            result = extract_batch(urls, store_workers=16, on_progress=on_progress)
        except Exception as exc:  # noqa: BLE001
            print(traceback.format_exc(), flush=True)
            queue.complete(
                job_id,
                stage=f"Shopify error: {str(exc)[:160]}",
                emails=[],
                pdfs=[],
                resultText=str(exc)[:800],
            )
            return
        hits = result.get("hits") or []
        byc = result.get("byCountry") or {}
        country_line = ", ".join(
            f"{k}: {v}" for k, v in sorted(byc.items(), key=lambda kv: -kv[1])[:12]
        )
        summary = (
            f"Done — {len(hits)} emails from {result.get('stores', 0)} stores"
            + (f" · {country_line}" if country_line else "")
            + "."
        )
        if result.get("failures"):
            summary += f" Failures: {len(result['failures'])}."
        queue.complete(
            job_id,
            stage=summary[:240],
            emails=hits,
            pdfs=[],
            resultText=summary + ("\n" + "\n".join(result.get("failures") or [])[:500]),
        )
        print(
            f"[{wid}] shopify batch {job_id}: {len(hits)} emails from {result.get('stores')}",
            flush=True,
        )
        return

    if kind == "email-extraction":
        """
        Bulk (targetEmails > 0): Mongo frontier shared by matrix workers.
        Single-issue jobs: in-process continuous extract (legacy path).
        """
        target_early = int(job.get("targetEmails") or 0)
        if target_early > 0:
            from genspark.frontier import run_frontier_bulk
            import time as _time
            deadline = _time.time() + 5 * 3600 + 30 * 60  # ~5h30m
            print(f"[{wid}] frontier bulk job {job_id} target={target_early}", flush=True)
            run_frontier_bulk(job, wid, deadline)
            return

        queue.patch(job_id, stage="Starting continuous extract…", progress=2)
        mode = job.get("extractMode") or "emails-only"
        target = int(job.get("targetEmails") or 0)
        raw_text = (job.get("sourceText") or "").strip()
        single_url = (job.get("sourceUrl") or "").strip()
        # Strip zero-width / word-joiner junk from URLs
        import re as _re
        def _clean(u: str) -> str:
            return _re.sub(r"[\u200b-\u200d\u2060\ufeff]", "", (u or "").strip())

        single_url = _clean(single_url)

        urls: list[str] = []
        for line in raw_text.replace(",", "\n").splitlines():
            line = _clean(line)
            if line.startswith("http"):
                urls.append(line)
        if not urls and single_url.startswith("http"):
            urls = [single_url]
        # unique preserve order
        seen_u: set[str] = set()
        urls = [u for u in urls if not (u in seen_u or seen_u.add(u))]  # type: ignore

        merged: list[dict] = []
        seen_rows: set[tuple[str, str]] = set()
        pdfs_all: list[str] = []
        processed: set[str] = set()
        # Resume: previously processed URLs stored in resultText header or sourceText notes
        for line in (job.get("resultText") or "").splitlines():
            if line.startswith("PROCESSED:"):
                processed.add(_clean(line[10:]))

        def _merge(hits: list) -> None:
            for h in hits or []:
                if not isinstance(h, dict):
                    continue
                key = (str(h.get("text") or ""), str(h.get("email") or ""))
                if key in seen_rows:
                    continue
                seen_rows.add(key)
                merged.append(h)

        def _expand_archive(seed: str) -> list[str]:
            """Discover more issue/article listing URLs when still under target."""
            seed = _clean(seed)
            if not seed.startswith("http"):
                return []
            # Groq navigator — same idea as manually probing RAEI
            try:
                from genspark.journal_nav import map_journal
                mapped = map_journal(seed, max_steps=5)
                nav = list(mapped.get("issue_urls") or []) + list(mapped.get("article_urls") or [])
                if nav:
                    print(f"[{wid}] journal_nav {seed}: {len(nav)} urls · {mapped.get('notes')}", flush=True)
                    seen2: set[str] = set()
                    out_nav = []
                    for u in nav:
                        u = _clean(u)
                        if u not in seen2 and u not in processed and u not in urls:
                            seen2.add(u)
                            out_nav.append(u)
                    if out_nav:
                        return out_nav[:400]
            except Exception as nav_exc:
                print(f"[{wid}] journal_nav fail: {nav_exc}", flush=True)
            out: list[str] = []
            try:
                from urllib.parse import urljoin, urlparse
                from genspark.tough_fetch import tough_get
                from bs4 import BeautifulSoup
                data, _ = tough_get(seed, timeout=28, retries=3)
                html = data.decode("utf-8", "ignore")
                if len(html) < 200:
                    return []
                soup = BeautifulSoup(html, "html.parser")
                host = urlparse(seed).netloc.lower()
                candidates = [
                    urljoin(seed, "/issue/archive"),
                    urljoin(seed, "/issue/current"),
                    urljoin(seed, "/archives"),
                    urljoin(seed, "/index.php/issue/archive"),
                    seed,
                ]
                # also follow archive links found on seed page
                for a in soup.find_all("a", href=True):
                    href = urljoin(seed, a["href"]).split("#")[0]
                    low = href.lower()
                    if any(x in low for x in ("/issue/archive", "/issue/view", "/archives", "volume", "past-issue")):
                        candidates.append(href)
                seen_c: set[str] = set()
                for cand in candidates:
                    if cand in seen_c:
                        continue
                    seen_c.add(cand)
                    try:
                        d2, _ = tough_get(cand, timeout=24, retries=2)
                        h2 = d2.decode("utf-8", "ignore")
                    except Exception:
                        continue
                    s2 = BeautifulSoup(h2, "html.parser")
                    for a in s2.find_all("a", href=True):
                        href = urljoin(cand, a["href"]).split("#")[0]
                        try:
                            if urlparse(href).netloc.lower() != host:
                                continue
                        except Exception:
                            continue
                        low = href.lower()
                        if re.search(r"/issue/view/\d+", low) or re.search(r"/issue/\?volume=", low):
                            out.append(href)
                        elif re.search(r"/article/view/\d+", low):
                            out.append(href)
            except Exception as exc:  # noqa: BLE001
                print(f"[{wid}] expand_archive fail: {exc}", flush=True)
            seen2: set[str] = set()
            uniq = []
            for u in out:
                u = _clean(u)
                if u not in seen2 and u not in processed and u not in urls:
                    seen2.add(u)
                    uniq.append(u)
            return uniq[:400]

        from concurrent.futures import ThreadPoolExecutor, as_completed

        batch_size = 6 if target > 0 else 2
        expansions = 0
        max_expansions = 24 if target > 0 else 1
        issues_done = 0

        while True:
            if target > 0 and len(merged) >= target:
                break

            remaining = [u for u in urls if u not in processed]
            if not remaining:
                if target > 0 and expansions < max_expansions and len(merged) < target:
                    seed = single_url or (urls[0] if urls else "")
                    try:
                        from urllib.parse import urlparse
                        p = urlparse(seed)
                        root = f"{p.scheme}://{p.netloc}"
                    except Exception:
                        root = seed.rstrip("/")
                    candidates = [
                        root + "/",
                        root + "/issue/archive",
                        root + "/issue/archive/" + str((expansions % 10) + 1),
                        root + "/archives",
                        root + "/index.php/jss/issue/archive",
                        seed,
                    ]
                    more: list[str] = []
                    for cand in candidates:
                        try:
                            got = _expand_archive(cand)
                        except Exception:
                            got = []
                        for u in got or []:
                            if u not in processed and u not in urls and u not in more:
                                more.append(u)
                        if len(more) >= 20:
                            break
                    expansions += 1
                    if more:
                        urls.extend(more)
                        queue.patch(
                            job_id,
                            stage=f"Expanded archive +{len(more)} listings · {len(merged)}/{target or '∞'} emails · try {expansions}",
                            progress=min(95, 5 + int(90 * len(merged) / max(target or 1, 1))),
                        )
                        remaining = [u for u in urls if u not in processed]
                    # Only stop after several empty expansion attempts under target
                    if not remaining and expansions >= max_expansions:
                        break
                    if not remaining:
                        continue
                else:
                    break

            # Process next batch
            queue.beat(wid, "busy", 0, job_id)
            batch = remaining[:batch_size]
            with ThreadPoolExecutor(max_workers=min(batch_size, len(batch))) as pool:
                futs = {pool.submit(extract_source, "", u, mode): u for u in batch}
                for fut in as_completed(futs):
                    u = futs[fut]
                    processed.add(u)
                    try:
                        result = fut.result()
                    except Exception as exc:  # noqa: BLE001
                        print(f"[{wid}] issue fail {u}: {exc}", flush=True)
                        continue
                    _merge(result.get("rows") or [])
                    for p in result.get("pdfs") or []:
                        if p and p not in pdfs_all:
                            pdfs_all.append(p)
                    issues_done += 1

                    hits_now = len(merged)
                    if target > 0:
                        pct = min(95, 5 + int(90 * hits_now / max(target, 1)))
                        stage = (
                            f"Streaming extract… {hits_now}/{target} emails · "
                            f"{issues_done} issues · {len(pdfs_all)} PDFs"
                        )
                    else:
                        pct = min(95, 10 + issues_done * 5)
                        stage = f"Extracting… {hits_now} emails · {issues_done} issues · {len(pdfs_all)} PDFs"
                    patch_fields = {"stage": stage[:240], "progress": pct, "emailsTotal": hits_now}
                    # Full email array only every 3 issues — avoids multi-MB Mongo + Render polls
                    if issues_done % 3 == 0 or (target > 0 and hits_now >= target):
                        patch_fields["emails"] = merged[:250]
                    queue.patch(job_id, **patch_fields)
                    print(f"[{wid}] {stage}", flush=True)

                    if target > 0 and hits_now >= target:
                        break

            if target > 0 and len(merged) >= target:
                break

            if not batch:
                # Should not happen if remaining was non-empty; keep looping for expand
                continue

        if not merged:
            msg = (
                f"0 emails extracted from {issues_done} issue(s), "
                f"{len(pdfs_all)} PDFs opened. The site may have blocked the fetch "
                "or had no paper PDFs. Retry the job."
            )
            queue.fail(job_id, msg)
            print(f"[{wid}] email job {job_id}: FAILED {msg}", flush=True)
            return
        hits = sorted(
            merged,
            key=lambda h: (str(h.get("email") or "")),
        )
        if target > 0 and len(hits) >= target:
            hits = hits[:target]
            summary = (
                f"Done — {len(hits)} unique emails (hit target {target}) from "
                f"{issues_done} issues, {len(pdfs_all)} PDFs."
            )
        elif target > 0:
            summary = (
                f"Done — {len(hits)} unique emails (target was {target}; archives exhausted) from "
                f"{issues_done} issues, {len(pdfs_all)} PDFs."
            )
        else:
            summary = (
                f"Done — {len(hits)} unique emails from {issues_done} issues, {len(pdfs_all)} PDFs."
            )

        # Checkpoint processed list for resume (kept short)
        ck = "\n".join(f"PROCESSED:{u}" for u in list(processed)[:80])
        queue.complete(
            job_id,
            stage=summary[:240],
            emails=hits,
            pdfs=pdfs_all[:200],
            resultText=(summary + "\n" + ck)[:8000],
        )
        print(f"[{wid}] email job {job_id}: {summary}", flush=True)
        return

    # AI agent / Gemini CLI harness
    queue.patch(job_id, stage="Harness picked up the job", progress=12)
    queue.step(job_id, f"Job claimed by {wid}")
    folder = tempfile.mkdtemp(prefix="genspark-agent-")

    # Live status pulse so the UI behaves like AI Studio while the CLI runs.
    from threading import Event, Thread

    stopped = Event()
    began = time.time()

    last_step_at = {"t": 0.0}

    def on_step(text: str) -> None:
        now = time.time()
        # Keep steps readable: skip identical spam faster than 1.5s.
        if text.startswith("Thinking:") and now - last_step_at["t"] < 1.0:
            return
        last_step_at["t"] = now
        queue.step(job_id, text)

    def pulse() -> None:
        while not stopped.wait(1):
            elapsed = int(time.time() - began)
            queue.patch(
                job_id,
                stage=f"Gemini CLI responding… {elapsed}s",
                progress=min(88, 20 + elapsed // 2),
            )

    heartbeat = Thread(target=pulse, daemon=True)
    heartbeat.start()
    try:
        queue.step(job_id, "Processor is starting the Gemini CLI harness")
        text = run_gemini(job.get("prompt") or "", Path(folder), on_step=on_step)
        stopped.set()
        heartbeat.join(timeout=1)
        elapsed = int(time.time() - began)
        queue.step(job_id, f"Finished in {elapsed}s")
        queue.complete(job_id, stage="Agent finished", resultText=text, emails=[], pdfs=[])
        print(f"[{wid}] agent finished {job_id}", flush=True)
    except Exception as exc:  # noqa: BLE001
        stopped.set()
        heartbeat.join(timeout=1)
        queue.step(job_id, f"Error: {str(exc)[:160]}")
        print(traceback.format_exc(), flush=True)
        queue.complete(
            job_id,
            stage=f"Agent error: {str(exc)[:160]}",
            resultText=str(exc)[:2000],
            emails=[],
            pdfs=[],
        )
    finally:
        stopped.set()


def _job_types_filter() -> list[str] | None:
    """JOB_TYPES=email-extraction → matrix email workers only claim email jobs.
    Empty / unset → single processor claims any job (AI agent + mixed).
    """
    raw = (os.environ.get("JOB_TYPES") or "").strip()
    if not raw:
        return None
    return [p.strip() for p in raw.split(",") if p.strip()]


def run_loop(max_runtime_seconds: int = 5 * 3600 + 45 * 60, idle_sleep: float | None = None) -> None:
    wid = worker_id()
    job_types = _job_types_filter()
    is_matrix = bool(os.environ.get("MATRIX_INDEX"))
    # The single harness polls every 0.1s for near-instant pickup, like live
    # chat. Matrix workers poll slower to keep MongoDB writes reasonable.
    poll_sleep = idle_sleep if idle_sleep is not None else (1.0 if is_matrix else 0.1)
    # Exactly one harness may run. Matrix workers are not counted here.
    if not is_matrix:
        try:
            if queue.live_harness_workers() >= 1:
                print(f"[{wid}] a harness is already live — this duplicate run steps aside.", flush=True)
                return
        except Exception:
            print(traceback.format_exc(), flush=True)
    claimed = 0
    started = time.time()
    last_reclaim = 0.0
    mode = f"types={job_types}" if job_types else "any-job"
    print(
        f"[{wid}] listening ({mode}) and polling every {poll_sleep}s. "
        "While a job is responding this loop does not poll.",
        flush=True,
    )
    while time.time() - started < max_runtime_seconds:
        try:
            # Requeue dead leases occasionally, not on every half-second poll.
            if time.time() - last_reclaim > 20:
                last_reclaim = time.time()
                queue.reclaim_stale()
            job = queue.claim_next(wid, job_types=job_types)
            if not job:
                # Idle matrix workers may help a running bulk job briefly, but
                # leave slots for other jobs. Each job keeps its own claimer.
                if is_matrix and (not job_types or "email-extraction" in job_types):
                    helper = queue.find_helpable_bulk()
                    if helper:
                        try:
                            # Two overlapping 15-worker matrix runs mean 30
                            # workers can help one bulk job (1 owner + 29).
                            max_helpers = max(0, int(os.environ.get("FRONTIER_MAX_HELPERS") or 29))
                        except Exception:
                            max_helpers = 4
                        busy_here = 0
                        try:
                            busy_here = queue.live_workers_on_job(helper.get("id") or "")
                        except Exception:
                            busy_here = 0
                        if max_helpers > 0 and busy_here < 1 + max_helpers:
                            from genspark.frontier import run_frontier_help

                            print(
                                f"[{wid}] joining bulk job {helper.get('id')} as helper ({busy_here}/{1 + max_helpers})",
                                flush=True,
                            )
                            queue.beat(wid, "busy", claimed, helper.get("id") or "")
                            # Short help window: return to the queue quickly so a
                            # new job never waits behind a long bulk crawl.
                            run_frontier_help(helper, wid, time.time() + 120)
                queue.beat(wid, "idle", claimed)
                time.sleep(poll_sleep)
                continue
            claimed += 1
            queue.beat(wid, "busy", claimed, job.get("id") or "")
            print(f"[{wid}] claimed {job.get('id')} type={job.get('type')}", flush=True)
            try:
                # handle() is synchronous: no claim_next runs until the response
                # is written back, so the harness never polls while responding.
                handle(job, wid)
            except Exception as exc:  # noqa: BLE001
                queue.fail(job.get("id") or "", str(exc))
                print(traceback.format_exc(), flush=True)
            queue.beat(wid, "idle", claimed)
        except Exception:
            print(traceback.format_exc(), flush=True)
            time.sleep(1)
    queue.beat(wid, "idle", claimed)
    print(f"[{wid}] runtime budget reached after {claimed} jobs", flush=True)


if __name__ == "__main__":
    hours = float(os.environ.get("MAX_HOURS") or "5.75")
    run_loop(max_runtime_seconds=int(hours * 3600))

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
        queue.patch(job_id, stage="Extracting addresses", progress=10)
        mode = job.get("extractMode") or "emails-only"
        target = int(job.get("targetEmails") or 0)
        raw_text = (job.get("sourceText") or "").strip()
        single_url = (job.get("sourceUrl") or "").strip()

        # Bulk mode: many issue URLs in sourceText, one library job, run until target
        urls: list[str] = []
        if target > 0 and raw_text:
            for line in raw_text.replace(",", "\n").splitlines():
                line = line.strip()
                if line.startswith("http"):
                    urls.append(line)
            # unique preserve order
            seen_u: set[str] = set()
            urls = [u for u in urls if not (u in seen_u or seen_u.add(u))]  # type: ignore
        elif single_url:
            urls = [single_url]
        elif raw_text.startswith("http"):
            urls = [raw_text.split()[0]]

        merged: dict[str, dict] = {}
        pdfs_all: list[str] = []
        issues_done = 0

        def _merge(hits: list) -> None:
            for h in hits or []:
                if not isinstance(h, dict):
                    continue
                email = str(h.get("email") or "").strip().lower()
                if not email:
                    continue
                prev = merged.get(email)
                if not prev or float(prev.get("confidence") or 0) < float(h.get("confidence") or 0):
                    merged[email] = h

        # Process issues in parallel batches for speed
        from concurrent.futures import ThreadPoolExecutor, as_completed

        batch_size = 4 if target > 0 else 1
        i = 0
        while i < len(urls):
            if target > 0 and len(merged) >= target:
                break
            batch = urls[i : i + batch_size]
            i += batch_size
            with ThreadPoolExecutor(max_workers=batch_size) as pool:
                futs = {
                    pool.submit(extract_source, "", u, mode): u for u in batch
                }
                for fut in as_completed(futs):
                    u = futs[fut]
                    try:
                        result = fut.result()
                    except Exception as exc:  # noqa: BLE001
                        print(f"[{wid}] issue fail {u}: {exc}", flush=True)
                        continue
                    _merge(result.get("hits") or [])
                    for p in result.get("pdfs") or []:
                        if p not in pdfs_all:
                            pdfs_all.append(p)
                    issues_done += 1
            # Live progress into Mongo so the UI streams
            hits_now = list(merged.values())
            if target > 0:
                pct = min(99, int(100 * len(hits_now) / max(target, 1)))
                queue.patch(
                    job_id,
                    stage=f"Bulk {len(hits_now)}/{target} unique · {issues_done} issues · {len(pdfs_all)} PDFs",
                    progress=max(5, pct),
                    emails=hits_now,
                    pdfs=pdfs_all[:500],
                )
                print(f"[{wid}] bulk {job_id}: {len(hits_now)}/{target} after {issues_done} issues", flush=True)
            if target > 0 and len(merged) >= target:
                break

        hits = list(merged.values())
        if target > 0:
            hits = hits[:target]
            summary = (
                f"Done — {len(hits)} unique emails (target {target}) from {issues_done} issues, "
                f"{len(pdfs_all)} PDFs."
            )
        else:
            summary = (
                f"Done — {len(hits)} address{'es' if len(hits) != 1 else ''} kept"
                + (f", {len(pdfs_all)} PDFs opened." if pdfs_all else ".")
            )
        queue.complete(
            job_id,
            stage=summary[:240],
            emails=hits,
            pdfs=pdfs_all[:500],
            resultText=summary,
        )
        print(f"[{wid}] extracted {len(hits)} from {job_id}", flush=True)
        return

    queue.patch(job_id, stage="Gemini CLI harness", progress=40)
    with tempfile.TemporaryDirectory(prefix="genspark-") as folder:
        text = run_gemini(job.get("prompt") or "", Path(folder))
    queue.complete(job_id, stage="Agent finished", resultText=text, emails=[], pdfs=[])
    print(f"[{wid}] agent finished {job_id}", flush=True)


def _job_types_filter() -> list[str] | None:
    """JOB_TYPES=email-extraction → matrix email workers only claim email jobs.
    Empty / unset → single processor claims any job (AI agent + mixed).
    """
    raw = (os.environ.get("JOB_TYPES") or "").strip()
    if not raw:
        return None
    return [p.strip() for p in raw.split(",") if p.strip()]


def run_loop(max_runtime_seconds: int = 5 * 3600 + 45 * 60, idle_sleep: float = 3) -> None:
    wid = worker_id()
    job_types = _job_types_filter()
    is_matrix = bool(os.environ.get("MATRIX_INDEX"))
    # Single / AI-agent processors step aside when 2+ already live (zero-downtime A/B).
    # Matrix email workers are allowed to run in parallel — that is the point.
    if not is_matrix:
        try:
            if queue.live_github_workers() >= 2:
                print(f"[{wid}] two processors already live — this run steps aside so neither is stopped.", flush=True)
                return
        except Exception:
            print(traceback.format_exc(), flush=True)
    claimed = 0
    started = time.time()
    mode = f"types={job_types}" if job_types else "any-job"
    print(f"[{wid}] listening ({mode}). New jobs are claimed; this process is not restarted per job.", flush=True)
    while time.time() - started < max_runtime_seconds:
        try:
            try:
                if not is_matrix:
                    queue.maybe_fire_scheduled()
            except Exception:
                print(traceback.format_exc(), flush=True)
            queue.reclaim_stale()
            job = queue.claim_next(wid, job_types=job_types)
            if not job:
                queue.beat(wid, "idle", claimed)
                time.sleep(idle_sleep)
                continue
            claimed += 1
            queue.beat(wid, "busy", claimed, job.get("id") or "")
            print(f"[{wid}] claimed {job.get('id')} type={job.get('type')}", flush=True)
            try:
                handle(job, wid)
            except Exception as exc:  # noqa: BLE001
                queue.fail(job.get("id") or "", str(exc))
                print(traceback.format_exc(), flush=True)
            queue.beat(wid, "idle", claimed)
        except Exception:
            print(traceback.format_exc(), flush=True)
            time.sleep(5)
    queue.beat(wid, "idle", claimed)
    print(f"[{wid}] runtime budget reached after {claimed} jobs", flush=True)


if __name__ == "__main__":
    hours = float(os.environ.get("MAX_HOURS") or "5.75")
    run_loop(max_runtime_seconds=int(hours * 3600))

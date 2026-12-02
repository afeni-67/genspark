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
        queue.patch(job_id, stage="Shopify store crawl", progress=40)
        raw = job.get("sourceText") or ""
        urls = parse_urls(raw)
        try:
            result = extract_batch(urls)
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
        queue.patch(job_id, stage="Extracting addresses", progress=45)
        try:
            result = extract_source(
                text=job.get("sourceText") or "",
                url=job.get("sourceUrl") or "",
                mode=job.get("extractMode") or "emails-only",
            )
        except Exception as exc:  # noqa: BLE001
            print(traceback.format_exc(), flush=True)
            queue.complete(
                job_id,
                stage=f"Extraction error (soft): {str(exc)[:180]}",
                emails=[],
                pdfs=[],
                resultText=str(exc)[:800],
            )
            return
        hits = result.get("hits") or []
        err = (result.get("error") or "").strip()
        summary = (
            f"Done — {len(hits)} address{'es' if len(hits) != 1 else ''} kept"
            + (f", {len(result.get('pdfs') or [])} PDFs opened." if result.get("pdfs") else ".")
        )
        if err and not hits:
            summary = f"No emails — {err}"
        if result.get("title"):
            summary = f"{result['title']}\n{summary}"
        queue.complete(
            job_id,
            stage=summary.split("\n")[-1][:240],
            emails=hits,
            pdfs=result.get("pdfs") or [],
            resultText=summary,
        )
        try:
            queue.maybe_stop_bulk(job)
        except Exception:
            print(traceback.format_exc(), flush=True)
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

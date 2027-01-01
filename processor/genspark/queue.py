"""Atomic MongoDB claim loop. A running worker is never cancelled to accept work."""
from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Any

from pymongo import MongoClient, ReturnDocument

_client: MongoClient | None = None


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(value: datetime | None = None) -> str:
    return (value or now()).isoformat()


def db():
    global _client
    uri = os.environ.get("MONGODB_URI", "")
    if not uri:
        raise RuntimeError("MONGODB_URI is not set")
    if _client is None:
        _client = MongoClient(uri, serverSelectionTimeoutMS=8000)
    name = os.environ.get("MONGODB_DB") or "genspark"
    database = _client[name]
    database.jobs.create_index([("status", 1), ("createdAt", 1)])
    database.jobs.create_index([("status", 1), ("type", 1), ("createdAt", 1)])
    return database


def beat(worker_id: str, status: str, claimed: int, current_job_id: str = "") -> None:
    db().workers.update_one(
        {"id": worker_id},
        {
            "$set": {
                "id": worker_id,
                "kind": "github",
                "status": status,
                "lastSeen": iso(),
                "claimed": claimed,
                "currentJobId": current_job_id,
            },
            "$setOnInsert": {"startedAt": iso()},
        },
        upsert=True,
    )


def reclaim_stale() -> int:
    """Requeue running jobs whose worker stopped refreshing the lease.

    No attempts cap: an old job that was requeued many times before must not
    stay stuck as "running" forever when its worker dies.
    """
    # Lease is refreshed on every patch (+4 min), so a lease that expired
    # more than 60s ago means the worker is gone. Recover in ~5 minutes.
    cutoff = iso(now() - timedelta(seconds=60))
    result = db().jobs.update_many(
        {
            "status": "running",
            "$or": [
                {"leaseUntil": {"$lt": cutoff}},
                {"leaseUntil": "", "updatedAt": {"$lt": cutoff}},
                {"leaseUntil": {"$exists": False}, "updatedAt": {"$lt": cutoff}},
            ],
        },
        {
            "$set": {
                "status": "queued",
                "stage": "Requeued after a stale claim — continuing",
                "claimedBy": "",
                "finisher": "",
                "finisherAt": "",
                "priority": 100,
                "updatedAt": iso(),
            }
        },
    )
    return result.modified_count


_indexes_ready = False

def _ensure_job_indexes() -> None:
    global _indexes_ready
    if _indexes_ready:
        return
    try:
        db().jobs.create_index([("status", 1), ("priority", -1), ("createdAt", -1)], background=True)
        db().jobs.create_index([("status", 1), ("type", 1), ("createdAt", -1)], background=True)
        _indexes_ready = True
    except Exception:
        pass


def claim_next(worker_id: str, job_types: list[str] | None = None) -> dict[str, Any] | None:
    _ensure_job_indexes()
    """Atomically claim the oldest queued job (one worker only — findOneAndUpdate).

    job_types:
      - None / empty  → any job (default single processor / AI-agent friendly)
      - ["email-extraction"] → only email jobs (matrix workers)
      - ["ai-agent"] → only agent jobs
    """
    lease = iso(now() + timedelta(minutes=4))
    query: dict[str, Any] = {"status": "queued"}
    if job_types:
        if len(job_types) == 1:
            query["type"] = job_types[0]
        else:
            query["type"] = {"$in": job_types}

    # Newest + high-priority first so interactive bulk jobs are not stuck
    # behind a long backlog of old issue jobs.
    doc = db().jobs.find_one_and_update(
        query,
        {
            "$set": {
                "status": "running",
                "claimedBy": worker_id,
                "stage": f"Claimed by {worker_id}",
                "progress": 8,
                "steps": [],
                "updatedAt": iso(),
                "leaseUntil": lease,
            },
            "$inc": {"attempts": 1},
        },
        sort=[("priority", -1), ("createdAt", -1)],
        return_document=ReturnDocument.AFTER,
    )
    return doc


def patch(job_id: str, **fields: Any) -> None:
    fields["updatedAt"] = iso()
    fields["leaseUntil"] = iso(now() + timedelta(minutes=4))
    # Never let a late worker patch overwrite a finished job's status/stage.
    db().jobs.update_one(
        {"id": job_id, "status": {"$nin": ["completed", "failed", "cancelled"]}},
        {"$set": fields},
    )


def step(job_id: str, text: str) -> None:
    """Append one live step (at, text) to the job for the AI Studio feed."""
    cleaned = _clean_text(text, 200)
    if not cleaned:
        return
    last = db().jobs.find_one({"id": job_id}, {"steps": {"$slice": -1}})
    prev = (last or {}).get("steps") or []
    if prev and isinstance(prev[-1], dict) and prev[-1].get("text") == cleaned:
        return
    db().jobs.update_one(
        {"id": job_id, "status": {"$nin": ["completed", "failed", "cancelled"]}},
        {
            "$set": {"updatedAt": iso(), "leaseUntil": iso(now() + timedelta(minutes=4))},
            "$push": {"steps": {"$each": [{"at": iso(), "text": cleaned}], "$slice": -80}},
        },
    )


def _clean_text(s: str, n: int = 240) -> str:
    import re
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = re.sub(r"\s+", " ", s).strip()
    return s[:n]


def complete(job_id: str, **fields: Any) -> None:
    fields.update({"status": "completed", "progress": 100, "updatedAt": iso(), "error": "", "claimedBy": "", "leaseUntil": ""})
    db().jobs.update_one({"id": job_id, "status": {"$in": ["running", "queued"]}}, {"$set": fields})


def fail(job_id: str, message: str) -> None:
    res = db().jobs.update_one(
        {"id": job_id, "status": {"$nin": ["completed", "failed", "cancelled"]}},
        {"$set": {"status": "failed", "stage": "Failed", "progress": 100, "error": message[:500], "updatedAt": iso(), "claimedBy": "", "leaseUntil": ""}},
    )
    if not res.matched_count:
        return
    job = db().jobs.find_one({"id": job_id}, {"creditsUsed": 1})
    cost = int((job or {}).get("creditsUsed") or 0)
    if cost:
        db().meta.update_one({"id": "credits"}, {"$inc": {"value": cost}}, upsert=True)


def live_github_workers(max_age_seconds: int = 40) -> int:
    cutoff = iso(now() - timedelta(seconds=max_age_seconds))
    return db().workers.count_documents({"kind": "github", "lastSeen": {"$gt": cutoff}})


def live_harness_workers(max_age_seconds: int = 40) -> int:
    """Count live single-harness workers (matrix workers have ids ending in -mN)."""
    cutoff = iso(now() - timedelta(seconds=max_age_seconds))
    return db().workers.count_documents(
        {
            "kind": "github",
            "lastSeen": {"$gt": cutoff},
            "id": {"$not": {"$regex": r"-m\d+$"}},
        }
    )


def _parse(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _claim_fire(key: str) -> bool:
    database = db()
    database.relay_fires.create_index("key", unique=True)
    try:
        database.relay_fires.insert_one({"key": key, "at": iso()})
        return True
    except Exception as exc:  # noqa: BLE001
        if getattr(exc, "code", None) == 11000 or "duplicate" in str(exc).lower():
            return False
        raise


def _release_fire(key: str) -> None:
    db().relay_fires.delete_one({"key": key})


def _dispatch(token: str, repo: str, branch: str, slot: str, mode: str = "harness") -> None:
    import json
    import urllib.error
    import urllib.request

    owner, name = repo.split("/", 1)
    body = json.dumps({"ref": branch or "main", "inputs": {"slot": slot, "mode": mode}}).encode()
    request = urllib.request.Request(
        f"https://api.github.com/repos/{owner}/{name}/actions/workflows/genspark-processor.yml/dispatches",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "genspark-relay",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            if response.status not in (204, 201):
                raise RuntimeError(f"GitHub dispatch returned {response.status}")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:180]
        raise RuntimeError(f"GitHub {exc.code}: {detail}") from exc


def maybe_fire_scheduled() -> None:
    """If the website armed a 3-hour overlap, the live runner dispatches the next one."""
    database = db()
    cfg = database.relay.find_one({"id": "config"}) or {}
    if not cfg.get("armed"):
        return
    token = str(cfg.get("token") or "")
    repo = str(cfg.get("repo") or "")
    branch = str(cfg.get("branch") or "main")
    nxt = str(cfg.get("nextLaunchAt") or "")
    key = str(cfg.get("nextKey") or "")
    if not token or "/" not in repo or not nxt or not key:
        return
    try:
        due = _parse(nxt)
    except ValueError:
        return
    if due > now():
        return
    if not _claim_fire(key):
        return
    slot = f"overlap-{key[-6:]}"
    try:
        _dispatch(token, repo, branch, slot, "harness")
    except Exception:
        _release_fire(key)
        raise
    following = due + timedelta(hours=3)
    database.relay.update_one(
        {"id": "config"},
        {
            "$set": {
                "nextLaunchAt": iso(following),
                "nextKey": f"relay-{int(following.timestamp() * 1000)}",
            },
            "$push": {
                "launches": {
                    "$each": [
                        {
                            "at": iso(),
                            "ok": True,
                            "detail": "Overlap processor dispatched by the live runner. The current processor was not stopped.",
                            "slot": slot,
                        }
                    ],
                    "$position": 0,
                    "$slice": 12,
                }
            },
        },
    )
    print(f"dispatched overlap processor {slot}; next window {iso(following)}", flush=True)


def live_workers_on_job(job_id: str, max_age_seconds: int = 40) -> int:
    cutoff = iso(now() - timedelta(seconds=max_age_seconds))
    return db().workers.count_documents(
        {
            "kind": "github",
            "lastSeen": {"$gt": cutoff},
            "currentJobId": job_id,
        }
    )


def find_helpable_bulk(max_age_minutes: int = 720) -> dict[str, Any] | None:
    """Return a running bulk job an idle matrix worker can help or finish.

    Matrix workers call this when they have no queued job to claim, so all 15
    workers drain the same bulk frontier instead of only the worker that
    claimed the job. Also returns orphaned running jobs (no live worker on the
    job) even when every remaining item is leased or the job only needs its
    finisher, so a dead run never leaves a job stuck as "running".
    """
    database = db()
    try:
        candidates = database.jobs.find(
            {
                "type": "email-extraction",
                "status": "running",
                "targetEmails": {"$gt": 0},
            },
            {"emails": 0, "pdfs": 0, "resultText": 0},
        ).sort("updatedAt", -1).limit(4)
        now_s = iso()
        live_cutoff = iso(now() - timedelta(seconds=45))
        for job in candidates:
            jid = job.get("id") or ""
            if not jid:
                continue
            if database.frontier.count_documents(
                {"job": jid, "state": "pending"}, limit=1
            ):
                return job
            if database.frontier.count_documents(
                {"job": jid, "state": "leased", "lease": {"$lt": now_s}},
                limit=1,
            ):
                return job
            live_on_job = database.workers.count_documents(
                {
                    "kind": "github",
                    "lastSeen": {"$gt": live_cutoff},
                    "currentJobId": jid,
                }
            )
            if live_on_job == 0:
                # Orphaned: take it over, release dead leases and finish it.
                return job
    except Exception:
        return None
    return None


def bulk_email_count(bulk_id: str) -> int:
    """Unique emails already collected for a bulk run."""
    if not bulk_id:
        return 0
    seen: set[str] = set()
    for job in db().jobs.find({"bulkId": bulk_id, "status": "completed"}, {"emails": 1}):
        for hit in job.get("emails") or []:
            email = (hit.get("email") if isinstance(hit, dict) else "") or ""
            email = str(email).strip().lower()
            if email:
                seen.add(email)
    return len(seen)


def cancel_bulk_remaining(bulk_id: str, reason: str) -> int:
    """Cancel queued jobs in the same bulk once the target is reached."""
    if not bulk_id:
        return 0
    result = db().jobs.update_many(
        {"bulkId": bulk_id, "status": "queued"},
        {
            "$set": {
                "status": "cancelled",
                "stage": reason[:240],
                "progress": 100,
                "updatedAt": iso(),
            }
        },
    )
    return int(result.modified_count)


def maybe_stop_bulk(job: dict) -> None:
    bulk_id = job.get("bulkId") or ""
    target = int(job.get("targetEmails") or 0)
    if not bulk_id or target <= 0:
        return
    count = bulk_email_count(bulk_id)
    if count >= target:
        n = cancel_bulk_remaining(
            bulk_id,
            f"Bulk target reached ({count} ≥ {target} unique emails). Further issues cancelled.",
        )
        print(f"bulk {bulk_id}: target {target} hit with {count} emails; cancelled {n} queued jobs", flush=True)


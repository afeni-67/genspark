"""Gemini CLI harness with multi-key rotation and token accounting."""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path


def _keys() -> list[str]:
    raw = os.environ.get("GEMINI_API_KEYS") or os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""
    keys = [k.strip() for k in raw.split(",") if k.strip()]
    if keys:
        return keys
    # Fallback: Mongo-registered keys
    try:
        from genspark.queue import db
        rows = list(db().gemini_keys.find({"enabled": {"$ne": False}}, {"key": 1}).limit(30))
        keys = [str(r.get("key") or "").strip() for r in rows if r.get("key")]
        return [k for k in keys if k]
    except Exception:
        return []



def _draft(prompt: str) -> str:
    topic = (prompt or "the request").strip()[:400]
    return (
        "Gemini CLI is not available on this runner (missing binary or GEMINI_API_KEY / GEMINI_API_KEYS). "
        "The job stayed in MongoDB and was claimed normally.\n\n"
        f"Task: {topic}\n\n"
        "Add one or more Gemini API keys (comma-separated GEMINI_API_KEYS) and re-queue."
    )


def run_gemini(prompt: str, workspace: Path, model: str | None = None) -> str:
    keys = _keys()
    binary = shutil.which("gemini")
    if not keys or not binary:
        return _draft(prompt)
    workspace.mkdir(parents=True, exist_ok=True)
    if model is None:
        import re
        m = re.search(r"\[model:([a-z0-9._-]+)\]", prompt or "", re.I)
        model = (m.group(1) if m else None) or os.environ.get("GEMINI_MODEL") or "gemini-2.5-flash"
    last_err = ""
    for idx, key in enumerate(keys):
        env = os.environ.copy()
        env["GEMINI_API_KEY"] = key
        env["GEMINI_CLI_TRUST_WORKSPACE"] = "true"
        prompt_file = workspace / "PROMPT.md"
        wrapped = (
            "Deliver complete project files when asked to build. "
            "Use markers === FILE: path === for each file.\n\n" + prompt[:7500]
        )
        prompt_file.write_text(wrapped, encoding="utf-8")
        try:
            completed = subprocess.run(
                [binary, "-m", model, "-p", wrapped[:8000], "--yolo"],
                cwd=workspace,
                env=env,
                text=True,
                capture_output=True,
                timeout=180,
                check=False,
            )
        except subprocess.TimeoutExpired:
            last_err = f"Key #{idx + 1} timed out after 180s"
            continue
        output = (completed.stdout or "").strip()
        err = (completed.stderr or "").strip()
        if completed.returncode != 0 and not output:
            # rotate on quota / auth errors
            if any(x in err.lower() for x in ("quota", "rate", "429", "resource exhausted", "permission", "api key")):
                last_err = f"Key #{idx + 1}: {err[:200]}"
                continue
            return f"Gemini CLI exited {completed.returncode}.\n{err[:1200]}"
        if output:
            return output[:8000]
        last_err = err[:200] or "empty response"
    return (
        "All Gemini API keys failed or were rate-limited.\n"
        f"Last error: {last_err}\n"
        "Add more keys or wait for daily quota reset."
    )

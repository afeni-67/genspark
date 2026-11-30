"""Gemini CLI harness. The official CLI is the agent; this only feeds it a job."""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path


def _draft(prompt: str) -> str:
    topic = (prompt or "the request").strip()[:400]
    return (
        "Gemini CLI is not available on this runner (missing binary or GEMINI_API_KEY). "
        "The job stayed in MongoDB and was claimed normally.\n\n"
        f"Task: {topic}\n\n"
        "Add the GEMINI_API_KEY secret and re-queue. The processor does not need to be restarted "
        "for a new job — it will claim the next queued document."
    )


def run_gemini(prompt: str, workspace: Path) -> str:
    key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""
    binary = shutil.which("gemini")
    if not key or not binary:
        return _draft(prompt)
    workspace.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["GEMINI_API_KEY"] = key
    env["GEMINI_CLI_TRUST_WORKSPACE"] = "true"
    prompt_file = workspace / "PROMPT.md"
    prompt_file.write_text(prompt[:8000], encoding="utf-8")
    try:
        completed = subprocess.run(
            [binary, "-p", prompt[:8000], "--yolo"],
            cwd=workspace,
            env=env,
            text=True,
            capture_output=True,
            timeout=180,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return "Gemini CLI timed out after 180s. The queue is still open for the next job."
    output = (completed.stdout or "").strip()
    if completed.returncode != 0 and not output:
        err = (completed.stderr or "Gemini CLI failed").strip()
        return f"Gemini CLI exited {completed.returncode}.\n{err[:1200]}"
    return output[:8000] or "Gemini CLI returned an empty answer."

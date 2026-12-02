"""Gemini CLI harness with multi-key rotation — model chosen per job, not CLI default."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path


def _keys() -> list[str]:
    raw = (
        os.environ.get("GEMINI_API_KEYS")
        or os.environ.get("GEMINI_API_KEY")
        or os.environ.get("GOOGLE_API_KEY")
        or ""
    )
    keys = [k.strip() for k in raw.split(",") if k.strip()]
    if keys:
        return keys
    try:
        from genspark.queue import db

        rows = list(db().gemini_keys.find({"enabled": {"$ne": False}}, {"key": 1}).limit(30))
        keys = [str(r.get("key") or "").strip() for r in rows if r.get("key")]
        return [k for k in keys if k]
    except Exception:
        return []


def _parse_model(prompt: str, explicit: str | None = None) -> str:
    if explicit and explicit.strip():
        return explicit.strip().replace("models/", "")
    m = re.search(r"\[model:([a-zA-Z0-9._\-]+)\]", prompt or "")
    if m:
        return m.group(1).replace("models/", "")
    # Prefer env only as last resort — never silent CLI default
    return (os.environ.get("GEMINI_MODEL") or "gemini-2.0-flash").strip().replace("models/", "")


def run_gemini(prompt: str, workspace: Path, model: str | None = None) -> str:
    keys = _keys()
    binary = shutil.which("gemini")
    if not keys:
        return (
            "GEMINI_API_KEY / GEMINI_API_KEYS missing on the processor. "
            "Add keys as GitHub secrets or in Mongo gemini_keys."
        )
    if not binary:
        return (
            "Gemini CLI binary (`gemini`) is not installed on this runner. "
            "Install @google/gemini-cli in the workflow."
        )

    model_id = _parse_model(prompt, model)
    workspace.mkdir(parents=True, exist_ok=True)
    body = (prompt or "")[:12000]
    # Strip the tag from user-visible prompt body for the CLI
    body_clean = re.sub(r"\[model:[a-zA-Z0-9._\-]+\]\s*", "", body).strip()
    wrapped = (
        "You are the Genspark Gemini CLI harness. Follow the user request fully.\n"
        "When building projects, emit files as:\n"
        "=== FILE: path ===\n"
        "content\n\n"
        f"{body_clean}"
    )

    last_err = ""
    for idx, key in enumerate(keys):
        env = os.environ.copy()
        env["GEMINI_API_KEY"] = key
        env["GEMINI_MODEL"] = model_id  # force env away from CLI default
        env["GEMINI_CLI_TRUST_WORKSPACE"] = "true"
        prompt_file = workspace / "PROMPT.md"
        prompt_file.write_text(wrapped, encoding="utf-8")
        try:
            # Explicit -m always — never rely on CLI default model
            completed = subprocess.run(
                [binary, "-m", model_id, "-p", wrapped[:12000], "--yolo"],
                cwd=workspace,
                env=env,
                text=True,
                capture_output=True,
                timeout=300,
                check=False,
            )
        except subprocess.TimeoutExpired:
            last_err = f"Key #{idx + 1} timed out after 300s (model={model_id})"
            continue
        output = (completed.stdout or "").strip()
        err = (completed.stderr or "").strip()
        if completed.returncode != 0 and not output:
            if any(x in err.lower() for x in ("quota", "rate", "429", "resource exhausted", "permission", "api key")):
                last_err = f"Key #{idx + 1} model={model_id}: {err[:240]}"
                continue
            return f"Gemini CLI exited {completed.returncode} (model={model_id}).\n{err[:1500]}"
        if output:
            return f"[model: {model_id}]\n\n{output[:12000]}"
        last_err = err[:240] or "empty response"
    return (
        f"All Gemini API keys failed for model={model_id}.\n"
        f"Last error: {last_err}\n"
        "Add keys or pick another model from the live list."
    )

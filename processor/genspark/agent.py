"""Gemini CLI harness — model from UI selection; zip multi-file outputs."""
from __future__ import annotations

import base64
import io
import os
import re
import shutil
import subprocess
import zipfile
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

        rows = list(db().gemini_keys.find({"enabled": {"$ne": False}}, {"key": 1}).limit(30)
        )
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
    return (os.environ.get("GEMINI_MODEL") or "gemini-2.0-flash").strip().replace("models/", "")


def _files_from_output(text: str) -> list[tuple[str, str]]:
    files: list[tuple[str, str]] = []
    parts = re.split(r"(?====\s*FILE:)", text or "", flags=re.I)
    for part in parts:
        m = re.match(r"===\s*FILE:\s*([^\s=]+)\s*===([\s\S]*)", part, re.I)
        if not m:
            continue
        name = m.group(1).strip().lstrip("./")
        body = m.group(2).strip()
        if name and body:
            files.append((name, body))
    return files


def _zip_files(files: list[tuple[str, str]]) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, body in files:
            # safe path
            safe = re.sub(r"[^a-zA-Z0-9._\-/]", "_", name)[:180]
            zf.writestr(safe or "file.txt", body)
    return base64.b64encode(buf.getvalue()).decode("ascii")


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
    body_clean = re.sub(r"\[model:[a-zA-Z0-9._\-]+\]\s*", "", body).strip()
    wrapped = (
        "You are the Genspark Gemini CLI harness.\n"
        f"Use model {model_id} only.\n"
        "Follow the user request fully.\n"
        "When building projects, emit every file as:\n"
        "=== FILE: relative/path ===\n"
        "file contents\n"
        "Do not refuse builds. Prefer complete multi-file output.\n\n"
        f"{body_clean}"
    )

    try:
        max_keys = max(1, int(os.environ.get("GEMINI_MAX_KEYS") or 3))
    except ValueError:
        max_keys = 3
    try:
        per_key_timeout = max(30, int(os.environ.get("GEMINI_KEY_TIMEOUT") or 140))
    except ValueError:
        per_key_timeout = 140
    keys = keys[:max_keys]

    invalid_model_words = ("not found", "invalid", "unsupported", "not supported", "does not exist", "unknown model")
    retry_words = ("quota", "rate", "429", "resource exhausted", "permission", "api key", "unauthorized", "401", "403")
    last_err = ""
    for idx, key in enumerate(keys):
        env = os.environ.copy()
        env["GEMINI_API_KEY"] = key
        env["GEMINI_MODEL"] = model_id
        env["GOOGLE_API_KEY"] = key
        env["GEMINI_CLI_TRUST_WORKSPACE"] = "true"
        env["NO_COLOR"] = "1"
        (workspace / "PROMPT.md").write_text(wrapped, encoding="utf-8")
        try:
            completed = subprocess.run(
                [
                    binary,
                    "-m",
                    model_id,
                    "-p",
                    wrapped[:12000],
                    "--yolo",
                    "--output-format",
                    "text",
                ],
                cwd=workspace,
                env=env,
                text=True,
                capture_output=True,
                timeout=per_key_timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            last_err = f"Key #{idx + 1} timed out after {per_key_timeout}s (model={model_id})"
            continue
        output = (completed.stdout or "").strip()
        err = (completed.stderr or "").strip()
        problem = f"{output}\n{err}".lower()
        if "model" in problem and any(word in problem for word in invalid_model_words):
            return (
                f"Model `{model_id}` is not available for these Gemini keys. "
                "Open Settings, refresh the live model list, and pick another model."
            )
        if completed.returncode != 0 and not output:
            if any(word in err.lower() for word in retry_words):
                last_err = f"Key #{idx + 1} model={model_id}: {err[:240]}"
                continue
            if not err:
                last_err = f"Key #{idx + 1} model={model_id}: empty response"
                continue
            return f"Gemini CLI exited {completed.returncode} (model={model_id}).\n{err[:1500]}"
        if output:
            files = _files_from_output(output)
            header = f"[model: {model_id}]\n\n"
            if files:
                try:
                    b64 = _zip_files(files)
                    # keep under ~1.5MB text for Mongo
                    if len(b64) < 1_400_000:
                        return header + output[:10000] + "\n\nZIP_BASE64:" + b64
                except Exception as zip_exc:  # noqa: BLE001
                    print(f"zip failed: {zip_exc}", flush=True)
            return header + output[:12000]
        last_err = err[:240] or "empty response"
    return (
        f"All Gemini API keys failed for model={model_id}.\n"
        f"Last error: {last_err}\n"
        "Add keys or pick another model from the live list."
    )

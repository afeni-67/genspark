"""Gemini CLI harness — model from UI selection; stream live steps; zip multi-file outputs."""
from __future__ import annotations

import base64
import io
import json
import os
import re
import shutil
import subprocess
import threading
import zipfile
from pathlib import Path


def _keys() -> list[str]:
    env_raw = (
        os.environ.get("GEMINI_API_KEYS")
        or os.environ.get("GEMINI_API_KEY")
        or os.environ.get("GOOGLE_API_KEY")
        or ""
    )
    keys: list[str] = []
    seen: set[str] = set()
    for k in env_raw.split(","):
        k = k.strip()
        if k and k not in seen:
            seen.add(k)
            keys.append(k)
    # Also use keys saved in Settings (Mongo) — never ignore them when env is set.
    try:
        from genspark.queue import db

        rows = list(db().gemini_keys.find({"enabled": {"$ne": False}}, {"key": 1}).limit(30))
        for r in rows:
            k = str(r.get("key") or "").strip()
            if k and k not in seen:
                seen.add(k)
                keys.append(k)
    except Exception:
        pass
    return keys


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


_NOISE_WORDS = (
    "256-color",
    "yolo mode is enabled",
    "both google_api_key and gemini_api_key",
    "terminal with at least",
    "ripgrep",
    "update available",
)


def _meaningful_lines(text: str) -> list[str]:
    out: list[str] = []
    for line in (text or "").splitlines():
        low = line.strip().lower()
        if not low:
            continue
        if any(w in low for w in _NOISE_WORDS):
            continue
        out.append(line.strip())
    return out


def _short(text: str, n: int = 120) -> str:
    s = re.sub(r"\s+", " ", text or "").strip()
    return s[: n - 1] + "…" if len(s) > n else s


def _tool_step(name: str, params: dict) -> str:
    low = (name or "").lower()
    args = params if isinstance(params, dict) else {}
    path = ""
    for key in ("file_path", "absolute_path", "path", "filePath"):
        if isinstance(args.get(key), str):
            path = args[key]
            break
    fname = Path(path).name if path else ""
    if any(w in low for w in ("write", "edit", "replace", "create")):
        return f"Writing {fname}" if fname else f"Using {name}"
    if "read" in low:
        return f"Reading {fname}" if fname else f"Using {name}"
    if low in ("run_shell_command", "shell", "bash") or "shell" in low:
        cmd = str(args.get("command") or args.get("cmd") or "")
        return f"Running: {_short(cmd, 90)}" if cmd else "Running a command"
    if "search" in low:
        q = str(args.get("query") or "")
        return f"Searching the web: {_short(q, 80)}" if q else "Searching the web"
    if "list" in low:
        return f"Listing {fname or 'files'}"
    return f"Tool: {name}"


def _run_stream(cmd: list[str], env: dict, cwd: Path, timeout: int, emit) -> dict:
    """Run one CLI attempt and stream its JSON events into live steps."""
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1,
        )
    except Exception as exc:  # noqa: BLE001
        return {"rc": -1, "stdout": "", "stderr": str(exc), "timed_out": False, "events": 0}

    timed_out = threading.Event()
    stderr_lines: list[str] = []

    def _kill() -> None:
        timed_out.set()
        try:
            proc.kill()
        except Exception:
            pass

    timer = threading.Timer(timeout, _kill)
    timer.daemon = True
    timer.start()

    def _read_err() -> None:
        try:
            assert proc.stderr is not None
            for line in proc.stderr:
                stderr_lines.append(line.rstrip("\n"))
        except Exception:
            pass

    err_thread = threading.Thread(target=_read_err, daemon=True)
    err_thread.start()

    text_parts: list[str] = []
    plain_lines: list[str] = []
    events = 0
    announced_files: set[str] = set()
    result_error = ""
    last_emit = {"t": 0.0, "s": ""}

    def _step(msg: str, force: bool = False) -> None:
        import time as _time

        now = _time.time()
        if msg == last_emit["s"] and now - last_emit["t"] < 4 and not force:
            return
        last_emit["t"] = now
        last_emit["s"] = msg
        emit(msg)

    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            if not line.startswith("{"):
                plain_lines.append(line)
                continue
            try:
                ev = json.loads(line)
            except Exception:
                plain_lines.append(line)
                continue
            if not isinstance(ev, dict):
                continue
            events += 1
            etype = str(ev.get("type") or "")
            role = str(ev.get("role") or "")

            if etype == "init":
                model_shown = str(ev.get("model") or "")
                _step(f"Gemini CLI started{(' · ' + _short(model_shown, 40)) if model_shown else ''}")
            elif etype in ("thought", "thinking"):
                content = ev.get("content") or ev.get("text") or ""
                if isinstance(content, list):
                    content = " ".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
                if content:
                    _step(f"Thinking: {_short(str(content), 110)}")
            elif etype == "message" and role == "assistant":
                content = ev.get("content")
                if isinstance(content, list):
                    content = " ".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
                content = str(content or "")
                if ev.get("thought"):
                    if content:
                        _step(f"Thinking: {_short(content, 110)}")
                elif content:
                    if ev.get("delta"):
                        text_parts.append(content)
                    elif len(content) >= len("".join(text_parts)):
                        text_parts[:] = [content]
                    joined = "".join(text_parts)
                    # Announce each project file as soon as its marker appears.
                    for m in re.finditer(r"===\s*FILE:\s*([^\s=]+)\s*===", joined, re.I):
                        name = m.group(1).strip()
                        if name and name not in announced_files:
                            announced_files.add(name)
                            _step(f"Writing {name}", force=True)
                    if not announced_files and len(joined) > 0:
                        _step(f"Writing reply… {len(joined)} chars")
            elif etype == "tool_use":
                name = str(ev.get("tool_name") or ev.get("name") or "tool")
                params = ev.get("parameters") or ev.get("args") or {}
                _step(_tool_step(name, params if isinstance(params, dict) else {}), force=True)
            elif etype == "tool_result":
                status = str(ev.get("status") or "")
                out = _short(str(ev.get("output") or ev.get("error") or ""), 70)
                _step(f"Step done{(' · ' + status) if status else ''}{(' · ' + out) if out else ''}")
            elif etype == "error":
                msg = ev.get("message") or ev.get("error") or ""
                if isinstance(msg, dict):
                    msg = msg.get("message") or json.dumps(msg)
                if msg:
                    result_error = str(msg)
                    _step(f"Error: {_short(result_error, 110)}", force=True)
            elif etype == "result":
                status = str(ev.get("status") or "")
                err = ev.get("error")
                if isinstance(err, dict):
                    err = err.get("message") or json.dumps(err)
                if err and not result_error:
                    result_error = str(err)
                if ev.get("result") and isinstance(ev.get("result"), str):
                    text_parts[:] = [ev["result"]]
                _step(f"CLI finished{(' · ' + status) if status else ''}", force=True)
    except Exception as exc:  # noqa: BLE001
        plain_lines.append(f"stream read error: {exc}")

    try:
        rc = proc.wait(timeout=10)
    except Exception:
        _kill()
        rc = proc.poll() if proc.poll() is not None else -1
    timer.cancel()
    err_thread.join(timeout=2)

    return {
        "rc": rc,
        "stdout": "\n".join(plain_lines).strip(),
        "stderr": "\n".join(stderr_lines).strip(),
        "timed_out": timed_out.is_set(),
        "events": events,
        "text": "".join(text_parts).strip(),
        "error": result_error,
    }


def run_gemini(prompt: str, workspace: Path, model: str | None = None, on_step=None) -> str:
    def emit(msg: str) -> None:
        if on_step:
            try:
                on_step(msg)
            except Exception:
                pass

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
        max_keys = max(1, int(os.environ.get("GEMINI_MAX_KEYS") or 30))
    except ValueError:
        max_keys = 30
    try:
        per_key_timeout = max(30, int(os.environ.get("GEMINI_KEY_TIMEOUT") or 140))
    except ValueError:
        per_key_timeout = 140
    keys = keys[:max_keys]

    invalid_model_words = ("not found", "invalid", "unsupported", "not supported", "does not exist", "unknown model")
    retry_words = ("quota", "rate", "429", "resource exhausted", "permission", "unauthorized", "401", "403")
    last_err = ""
    for idx, key in enumerate(keys):
        env = os.environ.copy()
        env["GEMINI_API_KEY"] = key
        env["GEMINI_MODEL"] = model_id
        env["GOOGLE_API_KEY"] = key
        env["GEMINI_CLI_TRUST_WORKSPACE"] = "true"
        env["NO_COLOR"] = "1"
        (workspace / "PROMPT.md").write_text(wrapped, encoding="utf-8")
        emit(f"Trying key #{idx + 1} · model {model_id}")

        res = _run_stream(
            [
                binary,
                "-m",
                model_id,
                "-p",
                wrapped[:12000],
                "--yolo",
                "--output-format",
                "stream-json",
            ],
            env,
            workspace,
            per_key_timeout,
            emit,
        )

        # Older CLI without stream-json: retry this key once in text mode.
        if (
            res["rc"] != 0
            and not res["text"]
            and res["events"] == 0
            and ("unknown option" in res["stderr"].lower() or "unknown argument" in res["stderr"].lower())
        ):
            emit("Stream mode not supported — using text mode")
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
                res.update(
                    {
                        "rc": completed.returncode,
                        "stdout": (completed.stdout or "").strip(),
                        "stderr": (completed.stderr or "").strip(),
                        "timed_out": False,
                        "text": "",
                        "error": "",
                    }
                )
            except subprocess.TimeoutExpired:
                res["timed_out"] = True

        output = res["text"] or res["stdout"]
        err_lines = _meaningful_lines(res["stderr"])
        err_clean = " | ".join(err_lines[-3:]) if err_lines else res["stderr"]
        problem = f"{output}\n{res['error']}\n{res['stderr']}".lower()

        if res["timed_out"]:
            last_err = f"Key #{idx + 1} timed out after {per_key_timeout}s (model={model_id})"
            emit(f"Key #{idx + 1} timed out — trying next key")
            continue

        if "model" in problem and any(word in problem for word in invalid_model_words):
            emit(f"Model {model_id} is not available for these keys")
            return (
                f"Model `{model_id}` is not available for these Gemini keys. "
                "Open Settings, refresh the live model list, and pick another model."
            )

        if not output:
            reason = str(res["error"] or err_clean or "").strip()
            if res["rc"] != 0 and (any(word in reason.lower() for word in retry_words) or res["rc"] >= 1):
                last_err = f"Key #{idx + 1} model={model_id}: {_short(reason, 280) or 'empty response'}"
                emit(f"Key #{idx + 1} failed — trying next key")
                continue
            last_err = f"Key #{idx + 1} model={model_id}: empty response"
            continue
        files = _files_from_output(output)
        # Collect files the CLI wrote straight into the workspace (tool calls).
        known = {n for n, _ in files}
        extras: list[tuple[str, str]] = []
        try:
            for base, dirs, names in os.walk(workspace):
                dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "__pycache__")]
                for name in names:
                    p = Path(base) / name
                    rel = p.relative_to(workspace).as_posix()
                    if rel == "PROMPT.md" or rel.startswith(".") or rel in known:
                        continue
                    try:
                        body = p.read_text(encoding="utf-8", errors="ignore").strip()
                    except Exception:
                        continue
                    if not body or len(body) > 300_000:
                        continue
                    extras.append((rel, body))
        except Exception:
            extras = []
        if extras:
            emit(f"Collected {len(extras)} file{'' if len(extras) == 1 else 's'} written by the CLI")
            blocks = [output.rstrip(), ""]
            for name, body in extras:
                blocks.append(f"=== FILE: {name} ===")
                blocks.append(body)
                blocks.append("")
            output = "\n".join(blocks)
            files = files + extras
        emit(f"Finishing · {len(files)} file{'' if len(files) == 1 else 's'} written" if files else "Finishing reply")
        header = f"[model: {model_id}]\n\n"
        if files:
            try:
                b64 = _zip_files(files)
                # keep under ~1.5MB text for Mongo
                if len(b64) < 1_400_000:
                    return header + output[:60_000] + "\n\nZIP_BASE64:" + b64
            except Exception as zip_exc:  # noqa: BLE001
                print(f"zip failed: {zip_exc}", flush=True)
        return header + output[:60_000]

    return (
        f"All Gemini API keys failed for model={model_id}.\n"
        f"Last error: {last_err}\n"
        "Add keys or pick another model from the live list."
    )

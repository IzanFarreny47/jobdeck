#!/usr/bin/env python3
"""Optional local web UI for the AI Job Search workspace.

Serves the data produced by the slash commands (jobs, tracker, documents) and can
launch those commands through the `claude` CLI. Standard library only; binds to
127.0.0.1 only.

    python3 ui/server.py [--port 8765] [--no-browser]
"""
import argparse
import csv
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("AJS_ROOT") or HERE.parent).resolve()
HOST = "127.0.0.1"
DEFAULT_PORT = 8765

# report_data always comes from the real repo, never from the (possibly temporary) data root
sys.path.insert(0, str(HERE.parent / "tools"))
import report_data  # noqa: E402

COMMANDS = {"scrape", "rank", "apply", "interview", "outcome", "upskill", "html-report", "evaluate", "custom",
            "reply", "setup"}

# --------------------------------------------------------------------------- permissions
# WHAT CAN CLAUDE DO FROM THIS UI?
#
# The UI runs `claude -p` (non-interactive print mode). That mode cannot stop and ask
# you to approve a tool call, so anything not already allowed would simply be denied.
# These are therefore PER-RUN allowances, passed with --allowedTools, on top of whatever
# .claude/settings.json already grants. Nothing here edits your settings files.
#
#   * --permission-mode acceptEdits auto-approves file edits inside the repo.
#   * The tools listed below are approved for the run: reading, searching, web access,
#     sub-agents, skills, `python tools/*` helpers, and the LaTeX compilers.
#   * Everything else is denied. Denied tools are listed in the UI when the run ends,
#     so you can run that step yourself from a terminal with `claude`.
#
# The same list is shown in the UI (Claude tab) and in ui/README.md; keep them in sync.
ALLOWED_TOOLS = [
    "Read", "Glob", "Grep", "WebSearch", "WebFetch", "Agent", "Task", "Skill",
    "Bash(python tools/*)", "Bash(python3 tools/*)", "Bash(lualatex:*)", "Bash(xelatex:*)",
    "Bash(cd cv && lualatex:*)", "Bash(cd cover_letters && xelatex:*)",
]
PERMISSION_MODE = "acceptEdits"

SESSION_RE = re.compile(r"^[0-9a-fA-F-]{36}$")
FILE_SUFFIXES = {".pdf", ".html", ".tex", ".md", ".txt"}
STATIC_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".css": "text/css; charset=utf-8"}
MAX_PROFILE_BYTES = 2 * 1024 * 1024
MAX_BODY_BYTES = 2_500_000
URL_RE = re.compile(r"^https?://\S+$", re.I)
RANK_OPT = r"(?:--all|--limit \d{1,3}|--top \d{1,2})"
RANK_ARGS_RE = re.compile(rf"^{RANK_OPT}(?: {RANK_OPT})*$")
SCRAPE_FOCUS_RE = re.compile(r"^(?:[^\W_]|[ +#\-]){1,80}$")
SETUP_ARGS_RE = re.compile(r"^--section [a-z-]{1,30}$")
COMPILE_RE = re.compile(r"^(cv|cover_letters)/[A-Za-z0-9][A-Za-z0-9_.\-]*\.tex$")
PAGES_RE = re.compile(r"Output written on .*?\((\d+) pages?")
TRACKER_STATUSES = ("drafted", "applied", "interview", "offer", "hired", "rejected", "no_response",
                    "offer_declined", "withdrawn")
MAX_RUNS_KEPT = 20
PLACEHOLDER = "[YOUR_NAME]"
EVALUATE_PROMPT = (
    "Evaluate my fit for the job posting at this URL following "
    ".claude/skills/job-application-assistant/04-job-evaluation.md (run its eligibility and language gates "
    "first). Do not create or modify any file; reply only with the evaluation table and a recommendation. "
    "Posting: ")


class ApiError(Exception):
    """An error reported to the client as {"detail": ..., "code": ...}."""

    def __init__(self, status, code, detail):
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail


# --------------------------------------------------------------------------- data helpers

def bucket_of(status):
    s = (status or "").strip().lower()
    return report_data.BUCKET.get(s, "Rejected/Closed")


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def load_jobs(root):
    data = read_json(root / "job_scraper" / "seen_jobs.json")
    seen = data.get("seen") if isinstance(data, dict) else None
    out = []
    for key, entry in (seen or {}).items():
        if isinstance(entry, dict):
            out.append({**entry, "key": key})

    def score(e):
        try:
            return float(e.get("rank_score"))
        except (TypeError, ValueError):
            return None

    out.sort(key=lambda e: str(e.get("first_seen") or ""), reverse=True)
    out.sort(key=lambda e: (score(e) is None, -(score(e) or 0)))
    return out


def load_tracker(root):
    path = root / "job_search_tracker.csv"
    if not path.is_file():
        return []
    try:
        with open(path, newline="", encoding="utf-8-sig") as fh:
            reader = csv.DictReader(fh)
            reader.fieldnames = [h.strip().lower() for h in (reader.fieldnames or [])]
            rows = list(reader)
    except (OSError, UnicodeDecodeError):
        return []
    out = []
    for r in rows:
        row = {f: (r.get(f) or "") for f in report_data.FIELDS}
        if any(v.strip() for v in row.values()):
            out.append(row)
    return out


def rel(root, p):
    return p.resolve().relative_to(root.resolve()).as_posix()


def safe_rel(root, p):
    """Like rel() but returns None instead of raising when p cannot be resolved inside root."""
    try:
        return rel(root, p)
    except (OSError, ValueError):
        return None


def has_control(text):
    return any(ord(c) < 0x20 or ord(c) == 0x7F for c in text)


def strip_control(text):
    return "".join(c for c in text if ord(c) >= 0x20 and ord(c) != 0x7F)


def find_pdf(root, value):
    """Relative path of the PDF a cv_file/cover_letter_file value points to, or None."""
    value = (value or "").strip()
    if not value:
        return None
    if value.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", value):
        return None
    p = Path(value.replace("\\", "/"))
    if p.suffix.lower() == ".tex":
        p = p.with_suffix(".pdf")
    if p.drive or p.anchor or p.is_absolute() or ".." in p.parts:
        return None
    for base in (root, root / "cv", root / "cover_letters"):
        for cand in (base / p, base / p.name):
            try:
                if cand.is_file() and cand.suffix.lower() == ".pdf":
                    return rel(root, cand)
            except (OSError, ValueError):
                pass
    return None


def iso_mtime(*paths):
    times = [p.stat().st_mtime for p in paths if p is not None and p.exists()]
    ts = max(times) if times else 0
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def list_documents(root):
    docs = []
    for kind, folder in (("cv", "cv"), ("cover_letter", "cover_letters")):
        d = root / folder
        stems = {}
        if d.is_dir():
            for f in d.iterdir():
                if f.is_file() and f.suffix.lower() in (".tex", ".pdf"):
                    stems.setdefault(f.stem, {})[f.suffix.lower()] = f
        for stem, pair in stems.items():
            tex, pdf = pair.get(".tex"), pair.get(".pdf")
            docs.append({
                "kind": kind, "name": stem,
                "tex": safe_rel(root, tex) if tex else None,
                "pdf": safe_rel(root, pdf) if pdf else None,
                "modified": iso_mtime(tex, pdf),
            })
    rd = root / "reports"
    if rd.is_dir():
        for f in rd.glob("*.html"):
            if f.is_file():
                html = safe_rel(root, f)
                if html:
                    docs.append({"kind": "report", "name": f.stem, "tex": None, "pdf": None,
                                 "html": html, "modified": iso_mtime(f)})
    docs.sort(key=lambda d: d["modified"], reverse=True)
    return docs


def profile_files(root):
    files = []
    if (root / "CLAUDE.md").is_file():
        files.append(root / "CLAUDE.md")
    files += sorted((root / ".claude" / "skills" / "job-application-assistant").glob("0*.md"))
    sq = root / ".claude" / "skills" / "job-scraper" / "search-queries.md"
    if sq.is_file():
        files.append(sq)
    return [{"id": safe_rel(root, f), "label": f.name if f.name != "CLAUDE.md" else "CLAUDE.md (main profile)"}
            for f in files if f.is_file() and safe_rel(root, f)]


def read_claude_md(root):
    try:
        return (root / "CLAUDE.md").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def profile_configured(root):
    txt = read_claude_md(root)
    return txt is not None and PLACEHOLDER not in txt


def profile_name(root):
    txt = read_claude_md(root)
    if txt is None:
        return ""
    m = re.search(r"\*\*Name:\*\*[ \t]*(.+)", txt)
    name = m.group(1).strip() if m else ""
    return "" if name.startswith("[") else name


# --------------------------------------------------------------------------- claude runner

def resolve_claude_bin():
    env = os.environ.get("CLAUDE_BIN")
    if env:
        return env
    found = shutil.which("claude")
    if not found:
        return None
    fp = Path(found)
    # On Windows an npm install leaves a .cmd/.ps1 shim; run the real binary it wraps instead,
    # so the prompt travels through stdin without passing through cmd.exe.
    if os.name == "nt" and fp.suffix.lower() in (".cmd", ".ps1"):
        exe = fp.parent / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        if exe.is_file():
            return str(exe)
    return found


def build_command(claude_bin, session_id=None):
    """argv for the claude process. The prompt is NEVER part of argv: it goes through stdin."""
    cmd = [claude_bin, "-p", "--output-format", "stream-json", "--verbose",
           "--permission-mode", PERMISSION_MODE, "--allowedTools", *ALLOWED_TOOLS]
    if session_id:
        cmd += ["--resume", session_id]
    return cmd


def build_prompt(command, args):
    args = (args or "").strip()
    if command in ("custom", "reply"):
        return args
    if command == "evaluate":
        return EVALUATE_PROMPT + args
    return "/" + command + (" " + args if args else "")


def _summary(inp):
    if isinstance(inp, dict):
        for k in ("command", "file_path", "url", "query", "pattern", "description", "path", "prompt"):
            if inp.get(k):
                return str(inp[k])[:200]
        return json.dumps(inp, ensure_ascii=False, separators=(",", ":"))[:200]
    return str(inp)[:200]


def _block_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(b.get("text", "") for b in content if isinstance(b, dict))
    return ""


def parse_line(obj):
    """Normalize one stream-json object into a list of UI events."""
    if not isinstance(obj, dict):
        return []
    t = obj.get("type")
    if t == "system" and obj.get("subtype") == "init":
        return [{"kind": "session", "session_id": obj.get("session_id")}]
    msg = obj.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None
    if t == "assistant" and isinstance(content, list):
        events = []
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and b.get("text"):
                events.append({"kind": "text", "text": b["text"]})
            elif b.get("type") == "tool_use":
                events.append({"kind": "tool", "name": b.get("name", ""), "summary": _summary(b.get("input"))})
        return events
    if t == "user" and isinstance(content, list):
        return [{"kind": "tool_error", "text": _block_text(b.get("content"))[:300]}
                for b in content
                if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("is_error")]
    if t == "result":
        return [{
            "kind": "done", "session_id": obj.get("session_id"), "is_error": bool(obj.get("is_error")),
            "cost_usd": obj.get("total_cost_usd"), "duration_ms": obj.get("duration_ms"),
            "denials": [d.get("tool_name") for d in (obj.get("permission_denials") or []) if isinstance(d, dict)],
            "result": obj.get("result") or "",
        }]
    return []


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Run:
    def __init__(self, run_id, label="", command="", on_done=None):
        self.id = run_id
        self.events = []
        self.cond = threading.Condition()
        self.proc = None
        self.active = True  # True until the process has exited
        self.finished = False  # a done event has been recorded
        self.label = label
        self.command = command
        self.started = utc_now()
        self.session_id = None
        self.on_done = on_done

    def add(self, event):
        is_done = False
        with self.cond:
            if self.finished:
                return
            if event.get("session_id"):
                self.session_id = event["session_id"]
            if event["kind"] == "done":
                self.finished = True
                is_done = True
            self.events.append(event)
            self.cond.notify_all()
        if is_done and self.on_done is not None:
            try:
                self.on_done(self, event)
            except Exception:  # history is best effort
                pass

    def wait(self, since, timeout):
        with self.cond:
            if len(self.events) <= since and not self.finished:
                self.cond.wait(timeout)
            return list(self.events[since:]), self.finished


class RunManager:
    def __init__(self, root):
        self.root = root
        self.runs = {}
        self.current = None
        self.lock = threading.Lock()
        self.history_lock = threading.Lock()

    def is_active(self):
        cur = self.current
        if cur is None:
            return False
        if cur.active:
            return True
        return cur.proc is not None and cur.proc.poll() is None

    def record_run(self, run, done_event):
        """Append one JSON line with the outcome of a finished run to <root>/ui_data/runs.jsonl."""
        rec = {
            "run_id": run.id, "started": run.started, "finished": utc_now(), "label": run.label,
            "command": run.command, "is_error": bool(done_event.get("is_error")),
            "cost_usd": done_event.get("cost_usd"), "duration_ms": done_event.get("duration_ms"),
            "session_id": done_event.get("session_id") or run.session_id,
        }
        folder = Path(self.root) / "ui_data"  # git-ignored by the repo's root .gitignore
        try:
            with self.history_lock:
                folder.mkdir(parents=True, exist_ok=True)
                with open(folder / "runs.jsonl", "a", encoding="utf-8") as fh:
                    fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError:
            pass

    def _trim(self):
        while len(self.runs) > MAX_RUNS_KEPT:
            for rid, r in self.runs.items():
                if r is not self.current and r.finished:
                    del self.runs[rid]
                    break
            else:
                return

    def start(self, claude_bin, prompt, session_id, label=None, command=""):
        with self.lock:
            if self.is_active():
                raise ApiError(409, "busy", "A Claude task is already running")
            run = Run(uuid.uuid4().hex, label=(label if label is not None else prompt)[:500],
                      command=command, on_done=self.record_run)
            kwargs = {}
            if os.name == "nt":
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            else:
                kwargs["start_new_session"] = True  # own process group, so stop() can kill the whole tree
            try:
                proc = subprocess.Popen(
                    build_command(claude_bin, session_id), cwd=str(self.root),
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    text=True, encoding="utf-8", errors="replace", **kwargs)
            except OSError as e:
                raise ApiError(500, "start_failed", f"Could not start claude: {e}")
            run.proc = proc
            run.add({"kind": "user", "text": run.label})
            self.runs[run.id] = run
            self.current = run
            self._trim()
        try:
            proc.stdin.write(prompt)
            proc.stdin.close()
        except OSError:
            pass
        run.err_thread = threading.Thread(target=self._read_stderr, args=(run,), daemon=True)
        run.err_thread.start()
        threading.Thread(target=self._read_stdout, args=(run,), daemon=True).start()
        return run

    @staticmethod
    def _read_stdout(run):
        proc = run.proc
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            for ev in parse_line(obj):
                run.add(ev)
        code = proc.wait()
        run.err_thread.join(timeout=2)
        run.add({"kind": "done", "is_error": True, "code": "process_exited", "exit_code": code,
                 "result": f"Process exited (code {code})"})
        run.active = False

    @staticmethod
    def _read_stderr(run):
        for line in run.proc.stderr:
            line = line.rstrip()
            if line:
                run.add({"kind": "stderr", "text": line})

    @staticmethod
    def _terminate(proc):
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
            return
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            proc.terminate()

    def stop(self, run):
        stopped = {"kind": "done", "is_error": True, "code": "stopped", "result": "Stopped by the user"}
        proc = run.proc
        if proc is not None and proc.poll() is None:
            self._terminate(proc)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                run.add(stopped)
                return
        run.add(stopped)
        run.active = False


def validate_run_args(command, args):
    """Reject arguments that could smuggle extra instructions into the prompt. Raises ApiError(400)."""
    bad = ApiError(400, "bad_args", "Invalid arguments")
    if command in ("custom", "reply"):
        return
    if has_control(args):
        raise bad
    stripped = args.strip()
    if command in ("apply", "evaluate"):
        if len(stripped) > 2000 or not URL_RE.match(stripped):
            raise bad
    elif command == "rank":
        if stripped and not RANK_ARGS_RE.match(stripped):
            raise bad
    elif command == "scrape":
        if stripped and stripped != "health" and not SCRAPE_FOCUS_RE.match(stripped):
            raise bad
    elif command == "setup":
        if stripped and not SETUP_ARGS_RE.match(stripped):
            raise bad


def run_label(command, args):
    args = (args or "").strip()
    if command in ("custom", "reply"):
        return args[:500]
    if command == "evaluate":
        return ("Evaluate fit: " + args)[:500]
    return ("/" + command + (" " + args if args else ""))[:500]


def read_tracker_raw(path):
    """(rows, bom, crlf) of the tracker CSV exactly as csv.reader sees it (all rows, header first)."""
    raw = path.read_bytes()
    crlf = b"\r\n" in raw
    bom = raw.startswith(b"\xef\xbb\xbf")
    text = raw.decode("utf-8-sig")
    return list(csv.reader(io.StringIO(text, newline=""))), bom, crlf


# --------------------------------------------------------------------------- body validation

_MISSING = object()


def _bad(msg):
    return ApiError(422, "bad_request", msg)


def get_str(body, key, default=_MISSING, max_len=None, nullable=False):
    v = body.get(key, _MISSING)
    if v is _MISSING:
        if default is _MISSING:
            raise _bad(f"Field '{key}' is required")
        return default
    if v is None and nullable:
        return None
    if not isinstance(v, str):
        raise _bad(f"Field '{key}' must be a string")
    if max_len is not None and len(v) > max_len:
        raise _bad(f"Field '{key}' is too long")
    return v


def get_int(body, key):
    v = body.get(key)
    if isinstance(v, bool) or not isinstance(v, int):
        raise _bad(f"Field '{key}' must be an integer")
    return v


# --------------------------------------------------------------------------- server

class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows SO_REUSEADDR lets a second process bind a busy port; keep "port taken" detectable.
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, root):
        self.root = Path(root).resolve()
        self.manager = RunManager(self.root)
        self.file_lock = threading.Lock()  # tracker / seen_jobs rewrites
        self.compile_lock = threading.Lock()
        super().__init__(address, Handler)
        port = self.server_address[1]
        self.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        self.allowed_origins = {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}


def make_server(root, port=DEFAULT_PORT, host=HOST):
    return AppServer((host, port), root)


CSP_INDEX = "default-src 'self'; frame-src 'self'; img-src 'self' data:"


class Handler(BaseHTTPRequestHandler):
    server_version = "AJSUI"
    sys_version = ""

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    # ---- plumbing
    @property
    def root(self):
        return self.server.root

    def _send(self, status, body, ctype, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if self.path.startswith("/api"):
            self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status, payload):
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _error(self, e):
        self._json(e.status, {"detail": e.detail, "code": e.code})

    def _guard(self, method):
        if self.headers.get("Host", "").lower() not in self.server.allowed_hosts:
            raise ApiError(403, "forbidden_host", "Host not allowed")
        if method != "GET":
            if self.headers.get("X-AJS") != "1":
                raise ApiError(403, "missing_header", "Missing X-AJS header")
            origin = self.headers.get("Origin")
            if origin is not None and origin not in self.server.allowed_origins:
                raise ApiError(403, "forbidden_origin", "Origin not allowed")

    def _body(self):
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise ApiError(400, "bad_request", "Content-Type must be application/json")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise ApiError(400, "bad_request", "Content-Length is required")
        if length < 0:
            raise ApiError(400, "bad_request", "Invalid Content-Length")
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "too_large", "Request body is too large")
        raw = self.rfile.read(length) if length else b""
        self._consumed = True
        try:
            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "bad_request", "Body is not valid JSON")
        if not isinstance(body, dict):
            raise _bad("Body must be a JSON object")
        return body

    def _drain(self):
        """Discard an unread request body so closing the socket does not reset the client's connection."""
        if self._consumed:
            return
        self._consumed = True
        try:
            left = min(int(self.headers.get("Content-Length") or 0), 16 * 1024 * 1024)
            while left > 0:
                chunk = self.rfile.read(min(left, 65536))
                if not chunk:
                    break
                left -= len(chunk)
        except (ValueError, OSError):
            pass

    def _dispatch(self, method):
        self._consumed = method == "GET"
        try:
            self._guard(method)
            split = urlsplit(self.path)
            path = unquote(split.path)
            query = parse_qs(split.query, keep_blank_values=True)
            if method == "GET":
                self._get(path, query)
            elif method == "POST":
                self._post(path)
            else:
                self._put(path)
        except ApiError as e:
            self._drain()
            self._error(e)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
        except Exception as e:  # never leak a traceback to the client
            try:
                self._error(ApiError(500, "internal", f"Internal error: {type(e).__name__}"))
            except OSError:
                pass

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def _q(self, query, name, required=True, max_len=None):
        vals = query.get(name)
        if not vals:
            if required:
                raise _bad(f"Query parameter '{name}' is required")
            return None
        v = vals[0]
        if max_len is not None and len(v) > max_len:
            raise _bad(f"Query parameter '{name}' is too long")
        return v

    def _refuse_if_running(self):
        if self.server.manager.is_active():
            raise ApiError(409, "busy", "A Claude task is running; wait for it to finish")

    def _allowed_dirs(self):
        return [(self.root / d).resolve() for d in ("cv", "cover_letters", "reports", "documents/applications")]

    # ---- GET
    def _get(self, path, query):
        root = self.root
        mgr = self.server.manager
        if path == "/":
            return self._static("index.html", {"Content-Security-Policy": CSP_INDEX})
        if path.startswith("/static/"):
            return self._static(path[len("/static/"):])
        if path.startswith("/files/"):
            return self._file(path[len("/files/"):])
        if path == "/api/health":
            claude = resolve_claude_bin()
            return self._json(200, {
                "claude": bool(claude), "claude_path": claude or None,
                "lualatex": shutil.which("lualatex") is not None, "xelatex": shutil.which("xelatex") is not None,
                "profile_configured": profile_configured(root),
                "python": "{}.{}.{}".format(*sys.version_info[:3]),
                # shown in the Claude tab ("What can Claude do from here?")
                "permission_mode": PERMISSION_MODE, "allowed_tools": ALLOWED_TOOLS,
            })
        if path == "/api/overview":
            return self._json(200, self._overview())
        if path == "/api/jobs":
            return self._json(200, load_jobs(root))
        if path == "/api/applications":
            return self._json(200, self._applications())
        if path == "/api/application-folder":
            return self._json(200, self._application_folder(self._q(query, "path", max_len=300)))
        if path == "/api/runs":
            return self._json(200, self._runs_history())
        if path == "/api/documents":
            return self._json(200, list_documents(root))
        if path == "/api/profile-files":
            return self._json(200, profile_files(root))
        if path == "/api/profile-file":
            p = self._whitelisted(self._q(query, "id"))
            text = p.read_bytes().decode("utf-8", errors="replace").replace("\r\n", "\n")
            return self._json(200, {"id": self._q(query, "id"), "content": text, "mtime": str(p.stat().st_mtime_ns)})
        if path == "/api/run/current":
            run = mgr.current
            if run is None:
                return self._json(200, {"run_id": None})
            return self._json(200, {"run_id": run.id, "active": run.active, "finished": run.finished})
        m = re.match(r"^/api/run/([^/]+)/events$", path)
        if m:
            run = mgr.runs.get(m.group(1))
            if run is None:
                raise ApiError(404, "not_found", "Task not found")
            try:
                since = int(self._q(query, "since", required=False) or 0)
            except ValueError:
                raise _bad("Query parameter 'since' must be an integer")
            return self._events(run, since)
        raise ApiError(404, "not_found", "Not found")

    def _static(self, name, extra=None):
        base = (HERE / "static").resolve()
        try:
            target = (base / name).resolve()
        except (OSError, ValueError):
            raise ApiError(404, "not_found", "Not found")
        ctype = STATIC_TYPES.get(target.suffix.lower())
        if ctype is None or target.parent != base or not target.is_file():
            raise ApiError(404, "not_found", "Not found")
        self._send(200, target.read_bytes(), ctype, extra)

    def _file(self, path):
        norm = path.replace("\\", "/")
        if (".." in norm.split("/") or norm.startswith("/") or re.match(r"^[A-Za-z]:", norm)
                or "\x00" in norm or Path(path).is_absolute()):
            raise ApiError(404, "not_found", "Not found")
        try:
            target = (self.root / norm).resolve()
        except (OSError, ValueError):
            raise ApiError(404, "not_found", "Not found")
        suffix = target.suffix.lower()
        if suffix not in FILE_SUFFIXES or not target.is_file():
            raise ApiError(404, "not_found", "Not found")
        if not any(target.is_relative_to(d) for d in self._allowed_dirs()):
            raise ApiError(404, "not_found", "Not found")
        if suffix in (".tex", ".md", ".txt"):
            media = "text/plain; charset=utf-8"
        elif suffix == ".pdf":
            media = "application/pdf"
        else:
            media = "text/html; charset=utf-8"
        headers = {"Content-Disposition": "inline"}
        if suffix == ".html":
            headers["Content-Security-Policy"] = "sandbox allow-scripts"
        self._send(200, target.read_bytes(), media, headers)

    def _overview(self):
        root = self.root
        jobs = load_jobs(root)
        by_status, by_verdict = {}, {}
        for j in jobs:
            s = j.get("status") or "new"
            by_status[s] = by_status.get(s, 0) + 1
            if j.get("rank_verdict"):
                by_verdict[j["rank_verdict"]] = by_verdict.get(j["rank_verdict"], 0) + 1
        by_bucket = {}
        rows = load_tracker(root)
        for r in rows:
            b = bucket_of(r["status"])
            by_bucket[b] = by_bucket.get(b, 0) + 1
        docs = list_documents(root)
        return {
            "jobs": {"total": len(jobs), "by_status": by_status, "by_verdict": by_verdict},
            "applications": {"total": len(rows), "by_bucket": by_bucket},
            "documents": {"cvs": sum(d["kind"] == "cv" for d in docs),
                          "cover_letters": sum(d["kind"] == "cover_letter" for d in docs)},
            "profile_name": profile_name(root),
        }

    def _applications(self):
        root = self.root
        out = []
        for i, r in enumerate(load_tracker(root)):
            folder_rel = None
            try:
                folder = root / "documents" / "applications" / report_data.folder_name(r["company"], r["role"])
                if folder.is_dir():
                    folder_rel = safe_rel(root, folder)
            except (OSError, ValueError):
                pass
            out.append({
                **r,
                "index": i,
                "bucket": bucket_of(r["status"]),
                "folder": folder_rel,
                "cv_pdf": find_pdf(root, r["cv_file"]),
                "cover_pdf": find_pdf(root, r["cover_letter_file"]),
            })
        return out

    def _application_folder(self, path):
        root = self.root
        norm = path.replace("\\", "/").strip("/")
        parts = norm.split("/")
        nf = ApiError(404, "not_found", "Folder not found")
        if (len(parts) != 3 or parts[:2] != ["documents", "applications"] or not parts[2]
                or parts[2] in (".", "..") or ":" in parts[2]):
            raise nf
        base = (root / "documents" / "applications").resolve()
        try:
            folder = (root / norm).resolve()
        except (OSError, ValueError):
            raise nf
        if folder.parent != base or not folder.is_dir():
            raise nf
        out = []
        for f in sorted(folder.iterdir(), key=lambda x: x.name.lower()):
            if f.is_file() and f.suffix.lower() in (".md", ".pdf", ".tex", ".txt"):
                r = safe_rel(root, f)
                if r:
                    out.append({"name": f.name, "path": r})
        return out

    def _runs_history(self):
        recs = []
        try:
            with open(self.root / "ui_data" / "runs.jsonl", encoding="utf-8") as fh:
                for line in fh:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(r, dict):
                        recs.append(r)
        except OSError:
            pass
        total = sum(r["cost_usd"] for r in recs
                    if isinstance(r.get("cost_usd"), (int, float)) and not isinstance(r.get("cost_usd"), bool))
        return {"runs": recs[-50:][::-1], "total_cost_usd": round(total, 6)}

    def _whitelisted(self, file_id):
        for f in profile_files(self.root):
            if f["id"] == file_id:
                return self.root / f["id"]
        raise ApiError(404, "not_found", "File not allowed")

    def _events(self, run, since):
        """Server-sent events, written straight to the socket (one thread per client)."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.close_connection = True
        self.wfile.flush()
        idx = max(0, since)
        try:
            while True:
                events, finished = run.wait(idx, 15)
                if not events:
                    if finished:
                        return
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    continue
                for ev in events:
                    chunk = f"id: {idx}\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
                    self.wfile.write(chunk.encode("utf-8"))
                    self.wfile.flush()
                    idx += 1
                    if ev["kind"] == "done":
                        return
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    # ---- POST
    def _post(self, path):
        mgr = self.server.manager
        if path == "/api/run":
            return self._json(200, self._run_start(self._body()))
        if path == "/api/compile":
            return self._json(200, self._compile(self._body()))
        m = re.match(r"^/api/jobs/(.+)/status$", path)
        if m:
            return self._json(200, self._job_status(m.group(1), self._body()))
        m = re.match(r"^/api/run/([^/]+)/stop$", path)
        if m:
            run = mgr.runs.get(m.group(1))
            if run is None:
                raise ApiError(404, "not_found", "Task not found")
            mgr.stop(run)
            self.send_response(204)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return None
        raise ApiError(404, "not_found", "Not found")

    def _run_start(self, body):
        command = get_str(body, "command")
        args = get_str(body, "args", default="", max_len=4000)
        session_id = get_str(body, "session_id", default=None, nullable=True)
        if command not in COMMANDS:
            raise _bad("Unknown command")
        if session_id is not None and not SESSION_RE.match(session_id):
            raise ApiError(400, "bad_session", "Invalid session_id")
        if command == "reply" and not session_id:
            raise ApiError(400, "missing_session", "A session_id is required to reply")
        validate_run_args(command, args)
        prompt = build_prompt(command, args)
        if command in ("custom", "reply") and not prompt:
            raise ApiError(400, "empty_message", "The message is empty")
        mgr = self.server.manager
        if mgr.is_active():
            raise ApiError(409, "busy", "A Claude task is already running")
        claude_bin = resolve_claude_bin()
        if not claude_bin:
            raise ApiError(500, "claude_missing", "The claude command was not found. Install Claude Code and "
                                                  "make sure it is on your PATH.")
        run = mgr.start(claude_bin, prompt, session_id, label=run_label(command, args), command=command)
        return {"run_id": run.id}

    def _job_status(self, key, body):
        status = get_str(body, "status")
        if status not in ("skipped", "new"):
            raise ApiError(400, "invalid_status", "Invalid status")
        self._refuse_if_running()
        path = self.root / "job_scraper" / "seen_jobs.json"
        nf = ApiError(404, "not_found", "Job not found")
        with self.server.file_lock:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                raise nf
            seen = data.get("seen") if isinstance(data, dict) else None
            if not isinstance(seen, dict) or not isinstance(seen.get(key), dict):
                raise nf
            seen[key]["status"] = status
            tmp = path.with_name("seen_jobs.json.tmp")
            try:
                tmp.write_bytes((json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
                os.replace(tmp, path)
            except OSError as e:
                raise ApiError(500, "save_failed", f"Could not save: {e}")
        return {"ok": True, "status": status}

    def _compile(self, body):
        rel_path = get_str(body, "path", max_len=300)
        bad = ApiError(400, "bad_path", "Invalid path")
        if not COMPILE_RE.match(rel_path):
            raise bad
        folder_name, name = rel_path.split("/")
        try:
            target = (self.root / rel_path).resolve()
            folder = (self.root / folder_name).resolve()
        except (OSError, ValueError):
            raise bad
        if target.parent != folder or not target.is_file():
            raise ApiError(404, "not_found", "File not found")
        self._refuse_if_running()
        lock = self.server.compile_lock
        if not lock.acquire(blocking=False):
            raise ApiError(409, "compile_busy", "A compilation is already running")
        engine = "lualatex" if folder_name == "cv" else "xelatex"
        try:
            kwargs = {}
            if os.name == "nt":
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            try:
                proc = subprocess.run(
                    [engine, "-interaction=nonstopmode", "-halt-on-error", name], cwd=str(folder),
                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
                    stdin=subprocess.DEVNULL, **kwargs)
            except FileNotFoundError:
                raise ApiError(500, "latex_missing", "lualatex/xelatex not found. Install a TeX distribution.")
            except subprocess.TimeoutExpired:
                return {"ok": False, "pages": None, "timeout": True,
                        "log_tail": "The compilation exceeded 120 s and was cancelled."}
        finally:
            lock.release()
        stdout = proc.stdout or ""
        m = PAGES_RE.search(stdout)
        return {"ok": proc.returncode == 0, "pages": int(m.group(1)) if m else None,
                "log_tail": "\n".join(stdout.splitlines()[-40:])}

    # ---- PUT
    def _put(self, path):
        if path == "/api/applications":
            return self._json(200, self._application_update(self._body()))
        if path == "/api/profile-file":
            return self._json(200, self._profile_put(self._body()))
        raise ApiError(404, "not_found", "Not found")

    def _application_update(self, body):
        index = get_int(body, "index")
        date = get_str(body, "date", default="")
        company = get_str(body, "company", default="")
        role = get_str(body, "role", default="")
        status = get_str(body, "status").strip().lower()
        note = get_str(body, "note", default=None, max_len=2000, nullable=True)
        if status not in TRACKER_STATUSES:
            raise ApiError(400, "invalid_status", "Invalid status")
        self._refuse_if_running()
        path = self.root / "job_search_tracker.csv"
        stale = ApiError(409, "stale", "The tracker has changed; reload")
        with self.server.file_lock:
            if not path.is_file():
                raise stale
            try:
                rows, bom, crlf = read_tracker_raw(path)
            except (OSError, UnicodeDecodeError, csv.Error):
                raise ApiError(500, "read_failed", "Could not read the application tracker")
            if not rows:
                raise stale
            header = [h.strip().lower() for h in rows[0]]
            if "status" not in header:
                raise ApiError(500, "read_failed", "The tracker CSV has no status column")
            col = {h: i for i, h in enumerate(header)}
            width = len(rows[0])

            def field(row, name):
                i = col.get(name)
                return row[i].strip() if i is not None and i < len(row) else ""

            data_pos = [pos for pos, row in enumerate(rows[1:], 1)
                        if any(field(row, f).strip() for f in report_data.FIELDS)]
            if not 0 <= index < len(data_pos):
                raise stale
            row = rows[data_pos[index]]
            if (field(row, "date"), field(row, "company"), field(row, "role")) != \
                    (date.strip(), company.strip(), role.strip()):
                raise stale
            row.extend([""] * (width - len(row)))
            row[col["status"]] = status
            clean = strip_control(note or "").strip()[:300]
            if clean and "notes" in col:
                entry = datetime.now().strftime("%Y-%m-%d") + " " + clean
                old = row[col["notes"]].strip()
                row[col["notes"]] = (old + "; " + entry) if old else entry
            for r in rows[1:]:
                r.extend([""] * (width - len(r)))
            tmp = path.with_name(path.name + ".tmp")
            try:
                with open(tmp, "w", newline="", encoding="utf-8-sig" if bom else "utf-8") as fh:
                    csv.writer(fh, lineterminator="\r\n" if crlf else "\n").writerows(rows)
                os.replace(tmp, path)
            except OSError as e:
                raise ApiError(500, "save_failed", f"Could not save: {e}")
        return {"ok": True}

    def _profile_put(self, body):
        file_id = get_str(body, "id")
        content = get_str(body, "content")
        mtime = get_str(body, "mtime", default=None, nullable=True)
        p = self._whitelisted(file_id)
        if len(content.encode("utf-8")) > MAX_PROFILE_BYTES:
            raise ApiError(413, "too_large", "The file is too large (2 MB maximum)")
        if mtime is not None and mtime != str(p.stat().st_mtime_ns):
            raise ApiError(409, "file_changed", "The file changed since you opened it (probably edited by "
                                                "Claude). Reload it before saving.")
        crlf = b"\r\n" in p.read_bytes()
        text = content.replace("\r\n", "\n")
        if crlf:
            text = text.replace("\n", "\r\n")
        p.write_bytes(text.encode("utf-8"))
        return {"ok": True, "mtime": str(p.stat().st_mtime_ns)}


def main(argv=None):
    ap = argparse.ArgumentParser(description="Optional local web UI for AI Job Search (127.0.0.1 only).")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"port to listen on (default {DEFAULT_PORT})")
    ap.add_argument("--no-browser", action="store_true", help="do not open the browser automatically")
    args = ap.parse_args(argv)
    if not 0 <= args.port <= 65535:
        ap.error("--port must be between 0 and 65535")
    try:
        server = make_server(ROOT, args.port)
    except OSError as e:
        reason = str(e).encode("ascii", "replace").decode("ascii")
        print(f"Could not listen on {HOST}:{args.port} ({reason}). "
              f"The port may be in use; try another one with --port, e.g. --port {args.port + 1}.",
              file=sys.stderr)
        return 1
    url = f"http://{HOST}:{server.server_address[1]}"
    print(f"AI Job Search UI running at {url} (Ctrl+C to stop)", flush=True)
    if not args.no_browser:
        try:
            webbrowser.open(url)
        except Exception:  # no browser available: the URL is printed above
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

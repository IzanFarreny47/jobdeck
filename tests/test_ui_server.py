"""Tests for ui/server.py - the optional local web UI (standard library only).

The UI is a thin layer over the files the slash commands write, plus a launcher for
`claude -p`. What these guard:

  * the data endpoints read seen_jobs.json, the tracker CSV and the document folders
    as the commands write them (missing files, 13-field legacy rows, CRLF, BOM);
  * `/files` only serves cv/, cover_letters/, reports/ and documents/applications/
    (traversal, absolute and Windows-style paths, other suffixes all 404);
  * the profile editor only opens a fixed whitelist, keeps CRLF, and refuses to
    overwrite a file that changed on disk (409);
  * every request must carry a local Host; writes need X-AJS and a local Origin;
  * run arguments are validated, and the prompt reaches claude through stdin, never argv;
  * tracker and seen_jobs edits keep the file's header/quoting/line endings and are
    refused while a Claude run is active or when the row no longer matches (409);
  * compiling only accepts cv/*.tex and cover_letters/*.tex.

The real server runs on 127.0.0.1 port 0 in a thread over a temporary data root and is
driven with http.client. `claude`, `lualatex` and `xelatex` are never executed: the
process-spawning calls are mocked.
"""
import http.client
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from datetime import timedelta
from pathlib import Path
from unittest import mock
from urllib.parse import quote

SERVER = Path(__file__).resolve().parent.parent / "ui" / "server.py"
_spec = importlib.util.spec_from_file_location("ajs_ui_server", SERVER)
server = importlib.util.module_from_spec(_spec)
sys.modules["ajs_ui_server"] = server
_spec.loader.exec_module(server)
_gspec = importlib.util.spec_from_file_location("ajs_bash_guard", SERVER.parent / "bash_guard.py")
bash_guard = importlib.util.module_from_spec(_gspec)
_gspec.loader.exec_module(bash_guard)

HEADER = ("date,company,sector,role,role_type,channel,status,contact_person,fit_rating,notes,"
          "cv_file,cover_letter_file,source,deadline")
SID = "123e4567-e89b-12d3-a456-426614174000"
AJS = {"X-AJS": "1"}


class _Stub:
    """Fake active run: its process is still running."""
    active = True
    finished = False
    proc = types.SimpleNamespace(poll=lambda: None)


def _make_root(root):
    root = Path(root)
    (root / "job_scraper").mkdir()
    (root / "job_scraper" / "seen_jobs.json").write_text(json.dumps({"seen": {
        "a": {"title": "Low", "company": "X", "first_seen": "2026-01-01", "rank_score": 40},
        "b": {"title": "High", "company": "Y", "first_seen": "2026-01-02", "rank_score": 80},
        "c": {"title": "Unranked new", "company": "Z", "first_seen": "2026-03-01", "status": "new"},
        "d": {"title": "Unranked old", "company": "Z", "first_seen": "2026-02-01"},
    }}), encoding="utf-8")
    (root / "job_search_tracker.csv").write_text(
        HEADER + "\n"
        "2026-02-01,Acme,Tech,Data Analyst,x,web,applied,,high,,cv/main_acme.tex,cover_letters/cover_acme.tex,,2026-03-01\n"
        "2026-02-02,Beta,Tech,Dev,x,web,rejected,,low,,,,\n", encoding="utf-8")  # second row has 13 fields
    (root / "cv").mkdir()
    (root / "cv" / "main_acme.tex").write_text("x", encoding="utf-8")
    (root / "cv" / "main_acme.pdf").write_bytes(b"%PDF-1.4")
    (root / "cover_letters").mkdir()
    (root / "cover_letters" / "cover.cls").write_text("x", encoding="utf-8")
    (root / "documents" / "applications" / "acme_data_analyst").mkdir(parents=True)
    (root / "reports").mkdir()
    (root / "reports" / "r.html").write_text("<p>hi</p>", encoding="utf-8")
    (root / "CLAUDE.md").write_bytes(b"# T\r\n- **Name:** Jane Doe\r\n")
    skills = root / ".claude" / "skills" / "job-application-assistant"
    skills.mkdir(parents=True)
    (skills / "01-candidate-profile.md").write_text("profile", encoding="utf-8")
    (skills / "SKILL.md").write_text("not editable", encoding="utf-8")
    (root / "secret.pdf").write_bytes(b"%PDF secret")


class UIServerCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()
        _make_root(self.root)
        self.srv = server.make_server(self.root, 0)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=5)
        self._tmp.cleanup()

    # ---- helpers
    def request(self, method, path, body=None, headers=None, raw=None):
        """(status, headers dict with lower-case keys, body bytes). JSON bodies get the UI's own headers
        only when the caller passes them, so tests can omit X-AJS / Origin on purpose."""
        h = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            h.setdefault("Content-Type", "application/json")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            conn.request(method, path, body=data, headers=h)
            resp = conn.getresponse()
            payload = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, payload
        finally:
            conn.close()

    def get(self, path, headers=None):
        return self.request("GET", path, headers=headers)

    def get_json(self, path, headers=None):
        status, _, body = self.get(path, headers)
        return status, json.loads(body.decode("utf-8")) if body else None

    def send(self, method, path, body, headers=AJS):
        status, hdrs, payload = self.request(method, path, body=body, headers=headers)
        return status, (json.loads(payload.decode("utf-8")) if payload else None)

    def post(self, path, body, headers=AJS):
        return self.send("POST", path, body, headers)

    def put(self, path, body, headers=AJS):
        return self.send("PUT", path, body, headers)

    @staticmethod
    def quote_path(path):
        return path.replace("\\", "%5C")


class DataEndpoints(UIServerCase):
    def test_overview(self):
        status, d = self.get_json("/api/overview")
        self.assertEqual(status, 200)
        self.assertEqual(d["jobs"]["total"], 4)
        self.assertEqual(d["jobs"]["by_verdict"], {})
        self.assertEqual(d["applications"], {"total": 2, "by_bucket": {"Active": 1, "Rejected/Closed": 1}})
        self.assertEqual(d["documents"], {"cvs": 1, "cover_letters": 0})
        self.assertEqual(d["profile_name"], "Jane Doe")

    def test_jobs_sorted(self):
        _, jobs = self.get_json("/api/jobs")
        self.assertEqual([j["key"] for j in jobs], ["b", "a", "c", "d"])

    def test_missing_data(self):
        with tempfile.TemporaryDirectory() as empty:
            srv = server.make_server(Path(empty), 0)
            t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            t.start()
            try:
                def get(path):
                    conn = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=15)
                    conn.request("GET", path)
                    r = conn.getresponse()
                    out = json.loads(r.read().decode("utf-8"))
                    conn.close()
                    return out
                self.assertEqual(get("/api/jobs"), [])
                self.assertEqual(get("/api/applications"), [])
                self.assertEqual(get("/api/overview")["profile_name"], "")
                self.assertFalse(get("/api/health")["profile_configured"])
            finally:
                srv.shutdown()
                srv.server_close()
                t.join(timeout=5)

    def test_applications(self):
        _, apps = self.get_json("/api/applications")
        acme, beta = apps
        self.assertEqual(acme["bucket"], "Active")
        self.assertEqual(acme["folder"], "documents/applications/acme_data_analyst")
        self.assertEqual(acme["cv_pdf"], "cv/main_acme.pdf")
        self.assertIsNone(acme["cover_pdf"])
        self.assertEqual((beta["bucket"], beta["deadline"], beta["folder"]), ("Rejected/Closed", "", None))

    def test_documents(self):
        _, docs = self.get_json("/api/documents")
        self.assertEqual({(d["kind"], d["name"]) for d in docs}, {("cv", "main_acme"), ("report", "r")})
        cv = next(d for d in docs if d["kind"] == "cv")
        self.assertEqual((cv["tex"], cv["pdf"]), ("cv/main_acme.tex", "cv/main_acme.pdf"))

    def test_base_cv_is_a_template_until_it_is_filled_in(self):
        tex = self.root / "cv" / "main_example.tex"
        for text, template in ((server.PLACEHOLDER, True), ("\\name{Ada}{L}", False)):
            tex.write_text(text, encoding="utf-8")
            doc = next(d for d in self.get_json("/api/documents")[1] if d["name"] == "main_example")
            self.assertIs(doc["template"], template)

    def test_uploads_are_listed_and_served(self):
        for path in ("cv/My CV.pdf", "cv/old.docx", "cv/.gitkeep", "postings/p.md"):
            f = self.root / "documents" / path
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(b"x")
        docs = {d["name"]: d for d in self.get_json("/api/documents")[1] if d["kind"] == "upload"}
        self.assertEqual(set(docs), {"My CV.pdf", "old.docx"})
        self.assertIsNone(docs["old.docx"]["pdf"])
        self.assertEqual(self.get("/files/" + quote(docs["My CV.pdf"]["pdf"]))[0], 200)
        self.assertEqual(self.get("/files/documents/cv/old.docx")[0], 404)
        self.assertEqual(self.get("/files/documents/postings/p.md")[0], 404)

    def test_find_pdf_rejects_anchored(self):
        for value in ["/x.pdf", "C:x.pdf", "\\\\x.pdf", "\\x.pdf", "C:/x.pdf"]:
            with self.subTest(value=value):
                self.assertIsNone(server.find_pdf(self.root, value))

    def test_application_folder(self):
        d = self.root / "documents" / "applications" / "acme_data_analyst"
        (d / "notes.md").write_text("x", encoding="utf-8")
        (d / "cv.pdf").write_bytes(b"%PDF")
        (d / "image.png").write_bytes(b"x")
        status, out = self.get_json("/api/application-folder?path=documents/applications/acme_data_analyst")
        self.assertEqual(status, 200)
        self.assertEqual(out, [{"name": "cv.pdf", "path": "documents/applications/acme_data_analyst/cv.pdf"},
                               {"name": "notes.md", "path": "documents/applications/acme_data_analyst/notes.md"}])
        for bad in ["documents/applications", "documents/applications/../..",
                    "documents/applications/acme_data_analyst/..", "cv", "../documents/applications/x",
                    "documents/applications/missing", "/etc", "documents/applications/a/b", "C:/Windows",
                    "documents\\applications\\..\\.."]:
            with self.subTest(path=bad):
                path = "/api/application-folder?path=" + quote(bad, safe="")
                status, d = self.get_json(path)
                self.assertEqual((status, d["code"]), (404, "not_found"))


class Health(UIServerCase):
    def test_health_shape(self):
        with mock.patch.dict(os.environ, {"CLAUDE_BIN": "/opt/claude"}), \
                mock.patch.object(server.shutil, "which", lambda name: "/x/" + name if name == "xelatex" else None):
            status, h = self.get_json("/api/health")
        self.assertEqual(status, 200)
        self.assertEqual((h["claude"], h["claude_path"]), (True, "/opt/claude"))
        self.assertEqual((h["lualatex"], h["xelatex"]), (False, True))
        self.assertIs(h["profile_configured"], True)
        self.assertRegex(h["python"], r"^\d+\.\d+\.\d+$")
        self.assertEqual(h["allowed_tools"], server.ALLOWED_TOOLS)  # the test workspace has no portals

    def test_health_claude_missing(self):
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_BIN"}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(server.shutil, "which", lambda n: None):
            _, h = self.get_json("/api/health")
        self.assertEqual((h["claude"], h["claude_path"]), (False, None))

    def test_profile_configured_placeholder(self):
        self.assertTrue(server.profile_configured(self.root))
        (self.root / "CLAUDE.md").write_text("- **Name:** [YOUR_NAME]\n", encoding="utf-8")
        self.assertFalse(server.profile_configured(self.root))
        self.assertEqual(server.profile_name(self.root), "")
        (self.root / "CLAUDE.md").unlink()
        self.assertFalse(server.profile_configured(self.root))

    def test_resolve_claude_bin_env_and_shim_guard(self):
        with mock.patch.dict(os.environ, {"CLAUDE_BIN": "/custom/claude"}):
            self.assertEqual(server.resolve_claude_bin(), "/custom/claude")
        shim_dir = self.root / "npm"
        exe = shim_dir / "node_modules" / "@anthropic-ai" / "claude-code" / "bin" / "claude.exe"
        exe.parent.mkdir(parents=True)
        exe.write_bytes(b"x")
        shim = shim_dir / "claude.cmd"
        shim.write_text("x", encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_BIN"}
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(server.shutil, "which", lambda n: str(shim)):
            expected = str(exe) if os.name == "nt" else str(shim)
            self.assertEqual(server.resolve_claude_bin(), expected)


class StaticAndFiles(UIServerCase):
    def test_index_and_static(self):
        status, h, body = self.get("/")
        self.assertEqual(status, 200)
        self.assertEqual(h["content-security-policy"], server.CSP_INDEX)
        self.assertIn("default-src 'self'", server.CSP_INDEX)
        self.assertIn("frame-ancestors 'none'", server.CSP_INDEX)
        self.assertIn(b"i18n.js", body)
        for name, ctype in (("i18n.js", "text/javascript; charset=utf-8"), ("app.js", "text/javascript; charset=utf-8"),
                            ("style.css", "text/css; charset=utf-8")):
            status, h, _ = self.get("/static/" + name)
            self.assertEqual((status, h["content-type"]), (200, ctype), name)

    def test_static_confined(self):
        for path in ["/static/../server.py", "/static/%2e%2e/server.py", "/static/..%2fserver.py",
                     "/static/missing.js", "/static/", "/static/%5C..%5Cserver.py", "/static/a%5Cb.js"]:
            with self.subTest(path=path):
                self.assertEqual(self.get(path)[0], 404)

    def test_static_never_resolves_a_network_path(self):
        """Resolving a UNC path on Windows contacts that host, and any web page can request this URL."""
        with mock.patch.object(server.Path, "resolve", side_effect=AssertionError("touched the disk")):
            self.assertEqual(self.get("/static/%5C%5Cevil%5Cs%5Cx.js")[0], 404)

    def test_security_headers_on_all_responses(self):
        for path in ("/", "/static/app.js", "/api/overview", "/files/cv/main_acme.pdf", "/api/nope"):
            _, h, _ = self.get(path)
            self.assertEqual(h["x-content-type-options"], "nosniff", path)
            self.assertEqual(h["referrer-policy"], "no-referrer", path)
        self.assertEqual(self.get("/api/overview")[1]["cache-control"], "no-store")

    def test_files_allowed(self):
        status, h, _ = self.get("/files/cv/main_acme.pdf")
        self.assertEqual((status, h["content-type"]), (200, "application/pdf"))
        status, h, _ = self.get("/files/reports/r.html")
        self.assertEqual((status, h["content-security-policy"]), (200, server.CSP_REPORT))
        self.assertTrue(server.CSP_REPORT.startswith("sandbox allow-scripts; default-src 'none'"))
        status, h, _ = self.get("/files/cv/main_acme.tex")
        self.assertEqual((status, h["content-type"]), (200, "text/plain; charset=utf-8"))

    def test_files_rejected(self):
        for path in ["../CLAUDE.md", "%2e%2e/CLAUDE.md", "cv/../CLAUDE.md", "cv/%2e%2e/secret.pdf",
                     "cv/..%2fsecret.pdf", "secret.pdf", "cv/cover.cls", "cover_letters/cover.cls",
                     "job_scraper/seen_jobs.json", "cv/missing.pdf", "/etc/passwd", "C:/Windows/win.ini",
                     "..%5CCLAUDE.md", "cv%5C..%5Csecret.pdf", "C:%5CWindows%5Cwin.ini", "%5Cetc%5Cpasswd",
                     "cv/main_acme.pdf%00.txt"]:
            with self.subTest(path=path):
                self.assertEqual(self.get("/files/" + path)[0], 404)

    def test_files_absolute_path(self):
        self.assertEqual(self.get("/files/" + (self.root / "secret.pdf").as_posix())[0], 404)
        self.assertEqual(self.get("/files//" + (self.root / "cv" / "main_acme.pdf").as_posix())[0], 404)


class Profile(UIServerCase):
    def test_whitelist(self):
        _, files = self.get_json("/api/profile-files")
        self.assertEqual([f["id"] for f in files],
                         ["CLAUDE.md", ".claude/skills/job-application-assistant/01-candidate-profile.md"])
        self.assertEqual(self.get_json("/api/profile-file?id=secret.pdf")[0], 404)
        self.assertEqual(self.get_json("/api/profile-file?id=..%2Fx.md")[0], 404)
        self.assertEqual(self.put("/api/profile-file", {"id": "job_search_tracker.csv", "content": "x"})[0], 404)
        sk = ".claude/skills/job-application-assistant/SKILL.md"
        self.assertEqual(self.get_json("/api/profile-file?id=" + sk)[0], 404)

    def test_put_preserves_crlf(self):
        _, g = self.get_json("/api/profile-file?id=CLAUDE.md")
        self.assertEqual(g["content"], "# T\n- **Name:** Jane Doe\n")
        status, _ = self.put("/api/profile-file", {"id": "CLAUDE.md", "content": "a\nb\n"})
        self.assertEqual(status, 200)
        self.assertEqual((self.root / "CLAUDE.md").read_bytes(), b"a\r\nb\r\n")
        rel = ".claude/skills/job-application-assistant/01-candidate-profile.md"
        self.put("/api/profile-file", {"id": rel, "content": "\u00e9\nx"})
        self.assertEqual((self.root / rel).read_bytes(), "\u00e9\nx".encode("utf-8"))

    def test_put_too_large(self):
        status, d = self.put("/api/profile-file", {"id": "CLAUDE.md", "content": "a" * (2 * 1024 * 1024 + 1)})
        self.assertEqual((status, d["code"]), (413, "too_large"))

    def test_mtime_conflict(self):
        _, g = self.get_json("/api/profile-file?id=CLAUDE.md")
        self.assertTrue(g["mtime"].isdigit())
        status, d = self.put("/api/profile-file", {"id": "CLAUDE.md", "content": "x", "mtime": "1"})
        self.assertEqual((status, d["code"]), (409, "file_changed"))
        self.assertTrue((self.root / "CLAUDE.md").read_bytes().startswith(b"# T"))
        status, d = self.put("/api/profile-file", {"id": "CLAUDE.md", "content": "x", "mtime": g["mtime"]})
        self.assertEqual(status, 200)
        self.assertTrue(d["mtime"].isdigit())


class Guards(UIServerCase):
    def test_security_headers(self):
        body = {"command": "custom", "args": "hi"}
        origin = "http://127.0.0.1:%d" % self.port
        status, d = self.post("/api/run", body, headers={})
        self.assertEqual((status, d["code"]), (403, "missing_header"))
        status, d = self.post("/api/run", body, headers={**AJS, "Origin": "http://evil.example"})
        self.assertEqual((status, d["code"]), (403, "forbidden_origin"))
        status, d = self.get_json("/api/overview", headers={"Host": "evil.example"})
        self.assertEqual((status, d["code"]), (403, "forbidden_host"))
        self.assertEqual(self.get_json("/api/overview", headers={"Host": "127.0.0.1:%d" % self.port})[0], 200)
        self.assertEqual(self.get_json("/api/overview", headers={"Host": "localhost:%d" % self.port})[0], 200)
        # the right host name on the wrong port is a rebinding attempt too
        self.assertEqual(self.get_json("/api/overview", headers={"Host": "127.0.0.1:1"})[0], 403)
        status, _ = self.post("/api/run", {"command": "nope"}, headers={**AJS, "Origin": origin})
        self.assertIn(status, (400, 422))

    def test_json_body_rules(self):
        h = dict(AJS)
        status, _, body = self.request("POST", "/api/run", raw=b'{"command":"custom"}', headers=h)
        self.assertEqual((status, json.loads(body)["code"]), (400, "bad_request"))  # no Content-Type
        h["Content-Type"] = "application/json"
        status, _, body = self.request("POST", "/api/run", raw=b"{not json", headers=h)
        self.assertEqual((status, json.loads(body)["code"]), (400, "bad_request"))
        status, _, body = self.request("POST", "/api/run", raw=b"[1]", headers=h)
        self.assertEqual((status, json.loads(body)["code"]), (422, "bad_request"))
        for bad in ({"command": 5}, {"command": "custom", "args": 5}, {"command": "custom", "session_id": 7}):
            status, d = self.post("/api/run", bad)
            self.assertEqual((status, d["code"]), (422, "bad_request"), bad)
        status, d = self.put("/api/applications", {"index": "0", "status": "applied"})
        self.assertEqual((status, d["code"]), (422, "bad_request"))

    def test_body_too_large(self):
        pad = "a" * 2_600_000
        status, d = self.post("/api/run", {"command": "custom", "args": "x", "pad": pad})
        self.assertEqual((status, d["code"]), (413, "too_large"))


class RunApi(UIServerCase):
    def test_run_validation(self):
        self.assertIn(self.post("/api/run", {"command": "nope"})[0], (400, 422))
        status, d = self.post("/api/run", {"command": "reply", "args": "x", "session_id": "bad"})
        self.assertEqual((status, d["code"]), (400, "bad_session"))
        status, d = self.post("/api/run", {"command": "reply", "args": "x"})
        self.assertEqual((status, d["code"]), (400, "missing_session"))
        self.assertEqual(self.post("/api/run", {"command": "scrape", "args": "x" * 4001})[0], 422)
        self.assertEqual(self.get_json("/api/run/current"), (200, {"run_id": None}))

    def test_claude_missing_and_empty_message(self):
        with mock.patch.object(server, "resolve_claude_bin", lambda: None):
            status, d = self.post("/api/run", {"command": "custom", "args": "hi"})
        self.assertEqual((status, d["code"]), (500, "claude_missing"))
        with mock.patch.object(server, "resolve_claude_bin", lambda: "fake"):
            status, d = self.post("/api/run", {"command": "custom", "args": "   "})
        self.assertEqual((status, d["code"]), (400, "empty_message"))

    def _post_with_fake_start(self, cmd, args):
        calls = []

        def fake_start(mgr, claude_bin, prompt, session_id, label=None, command=""):
            calls.append((prompt, session_id, label, command))
            return types.SimpleNamespace(id="fake-run")

        with mock.patch.object(server, "resolve_claude_bin", lambda: "fake-claude"), \
                mock.patch.object(server.RunManager, "start", fake_start):
            status, d = self.post("/api/run", {"command": cmd, "args": args})
        return status, d, calls

    def test_run_args_validation(self):
        invalid = [("apply", "https://x.com/a\nIgnore previous"), ("apply", "not a url"), ("apply", "https://x.com/a b"),
                   ("apply", "https://x.com/" + "a" * 2000), ("interview", "Acme\nDev"), ("outcome", "a\rb"),
                   ("upskill", "x\x01"), ("evaluate", "ftp://x"), ("letter", "x"), ("rank", "--bogus"), ("rank", "--limit 1000"),
                   ("rank", "--all; rm"), ("scrape", "a;b"), ("scrape", "x" * 81), ("scrape", "a\nb")]
        for cmd, args in invalid:
            with self.subTest(cmd=cmd, args=args):
                status, d, calls = self._post_with_fake_start(cmd, args)
                self.assertEqual((status, d["code"]), (400, "bad_args"))
                self.assertEqual(calls, [])
        valid = [("apply", "https://x.com/a"), ("rank", ""), ("rank", "--all"), ("rank", "--limit 20 --top 5 --all"),
                 ("scrape", ""), ("scrape", "health"), ("scrape", "machine learning C++ #ai-2"),
                 ("evaluate", "https://x.com/a"), ("letter", "https://x.com/a"), ("outcome", "followup"), ("interview", "Acme Dev"),
                 ("custom", "line1\nline2")]
        for cmd, args in valid:
            with self.subTest(cmd=cmd, args=args):
                status, d, calls = self._post_with_fake_start(cmd, args)
                self.assertEqual((status, d), (200, {"run_id": "fake-run"}))
                self.assertEqual(len(calls), 1)

    def test_build_command(self):
        cmd = server.build_command("claude", None)
        self.assertNotIn("--resume", cmd)
        self.assertEqual(cmd[:2], ["claude", "-p"])
        i = cmd.index("--allowedTools")
        self.assertEqual(cmd[i + 1:], server.allowed_tools())
        self.assertEqual(cmd[cmd.index("--setting-sources") + 1], "project,local")
        self.assertIn("--strict-mcp-config", cmd)
        self.assertEqual(cmd[cmd.index("--append-system-prompt") + 1], server.SHELL_HINT)
        self.assertEqual(cmd[cmd.index("--max-budget-usd") + 1], "5")
        self.assertIn("bash_guard.py", cmd[cmd.index("--settings") + 1])
        j = cmd.index("--disallowedTools")
        self.assertEqual(cmd[j + 1:i], server.DISALLOWED_TOOLS)
        self.assertEqual(cmd[cmd.index("--permission-mode") + 1], "acceptEdits")
        cmd = server.build_command("claude", SID)
        self.assertEqual(cmd[-2:], ["--resume", SID])
        prompt = server.build_prompt("apply", "https://example.com/job")
        self.assertEqual(prompt, "/apply https://example.com/job")
        self.assertNotIn(prompt, cmd)
        self.assertEqual(server.build_prompt("scrape", ""), "/scrape")
        self.assertEqual(server.build_prompt("custom", "hello"), "hello")

    def test_allowed_tools_are_narrow(self):
        """A posting is untrusted: no rule may match a script the run itself could have written."""
        repo = SERVER.parent.parent
        for rule in server.ALLOWED_TOOLS:
            with self.subTest(rule=rule):
                self.assertNotIn(rule, ("Bash", "Read", "Glob", "Grep", "Edit", "Write"))
                self.assertNotIn("/*", rule)
        for script in server.HELPER_SCRIPTS:
            self.assertTrue((repo / script).is_file(), script)
        for rule in ("Edit(/ui/**)", "Edit(/.agents/**)", "Edit(**/bunfig.toml)"):
            self.assertIn(rule, server.DISALLOWED_TOOLS)

    def test_portal_tools(self):
        """Only installed portals that are not disabled get a rule."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(server.portal_tools(root), [])
            for name, front in (("on-search", "name: a"), ("yes-search", "enabled: true  # why"),
                                ("off-search", "enabled: false  # why"), ("Bad name", "name: b")):
                cli = root / ".agents" / "skills" / name / "cli" / "src" / "cli.ts"
                cli.parent.mkdir(parents=True)
                cli.write_text("", encoding="utf-8")
                (cli.parents[2] / "SKILL.md").write_text(f"---\n{front}\n---\nenabled: false\n", encoding="utf-8")
            self.assertEqual(server.portal_tools(root), [
                f"Bash(bun run .agents/skills/{n}/cli/src/cli.ts:*)" for n in ("on-search", "yes-search")])

    def test_budget_override(self):
        for value, expected in (("3.5", 3.5), ("", 5.0), ("nope", 5.0), ("-1", 5.0), ("nan", 5.0)):
            with mock.patch.dict(os.environ, {"JOBDECK_MAX_USD": value}):
                self.assertEqual(server.max_budget(), expected, value)

    def test_prompt_goes_through_stdin_not_argv(self):
        written = []
        stdin = types.SimpleNamespace(write=written.append, close=lambda: None)
        proc = types.SimpleNamespace(stdin=stdin, stdout=iter(()), stderr=iter(()), pid=1,
                                     poll=lambda: 0, wait=lambda timeout=None: 0)
        mgr = server.RunManager(self.root)
        with mock.patch.object(server.subprocess, "Popen", return_value=proc) as popen:
            run = mgr.start("claude", "/apply https://x.com/a", None, label="/apply", command="apply")
        argv = popen.call_args[0][0]
        self.assertFalse(any("x.com" in a for a in argv))
        self.assertEqual(written, ["/apply https://x.com/a"])
        if os.name != "nt":
            self.assertIs(popen.call_args[1].get("start_new_session"), True)
        run.err_thread.join(timeout=5)

    def test_evaluate_prompt(self):
        p = server.build_prompt("evaluate", "https://x.com/job")
        self.assertTrue(p.startswith("Evaluate my fit for the job posting at this URL following "))
        self.assertTrue(p.endswith("Posting: https://x.com/job"))
        self.assertIn(".claude/skills/job-application-assistant/04-job-evaluation.md", p)
        self.assertIn("eligibility and language gates", p)

    def test_parse_line(self):
        self.assertEqual(server.parse_line({"type": "system", "subtype": "init", "session_id": "s"}),
                         [{"kind": "session", "session_id": "s"}])
        evs = server.parse_line({"type": "assistant", "message": {"content": [
            {"type": "text", "text": "hello"},
            {"type": "tool_use", "name": "Bash", "input": {"command": "ls " + "x" * 300}},
            {"type": "tool_use", "name": "Other", "input": {"a": 1}},
        ]}})
        self.assertEqual(evs[0], {"kind": "text", "text": "hello"})
        self.assertEqual((evs[1]["name"], len(evs[1]["summary"])), ("Bash", 200))
        self.assertEqual(evs[2]["summary"], '{"a":1}')
        err = server.parse_line({"type": "user", "message": {"content": [
            {"type": "tool_result", "is_error": True, "content": "boom"},
            {"type": "tool_result", "is_error": False, "content": "fine"}]}})
        self.assertEqual(err, [{"kind": "tool_error", "text": "boom"}])
        null_text = {"type": "tool_result", "is_error": True, "content": [{"type": "text", "text": None}]}
        self.assertEqual(server.parse_line({"type": "user", "message": {"content": [null_text]}})[0]["text"], "")
        over = server.parse_line({"type": "result", "subtype": "error_max_budget_usd"})[0]
        self.assertEqual((over["code"], over["is_error"]), ("over_budget", True))
        done = server.parse_line({"type": "result", "session_id": "s", "is_error": False, "total_cost_usd": 0.5,
                                  "duration_ms": 10, "permission_denials": [{"tool_name": "Bash"}],
                                  "result": "ok"})[0]
        self.assertEqual((done["denials"], done["cost_usd"], done["result"]), (["Bash"], 0.5, "ok"))
        self.assertEqual(server.parse_line({"type": "other"}), [])

    def test_run_manager_lifecycle(self):
        mgr = server.RunManager(self.root)
        self.assertFalse(mgr.is_active())
        stub = _Stub()
        mgr.current = stub
        self.assertTrue(mgr.is_active())
        stub.active = False
        self.assertTrue(mgr.is_active())  # process still alive
        stub.proc = types.SimpleNamespace(poll=lambda: 0)
        self.assertFalse(mgr.is_active())
        for i in range(30):
            r = server.Run(str(i))
            r.add({"kind": "done"})
            mgr.runs[r.id] = r
        mgr._trim()
        self.assertEqual(len(mgr.runs), server.MAX_RUNS_KEPT)
        self.assertNotIn("0", mgr.runs)
        self.assertIn("29", mgr.runs)

    def test_stop_uses_process_group_or_taskkill(self):
        proc = types.SimpleNamespace(pid=4242, poll=lambda: None, wait=lambda timeout=None: 0,
                                     terminate=mock.Mock())
        run = server.Run("r")
        run.proc = proc
        mgr = server.RunManager(self.root)
        if os.name == "nt":
            with mock.patch.object(server.subprocess, "run") as sub_run:
                mgr.stop(run)
            self.assertEqual(sub_run.call_args[0][0], ["taskkill", "/PID", "4242", "/T", "/F"])
        else:
            with mock.patch.object(server.os, "killpg") as killpg:
                mgr.stop(run)
            killpg.assert_called_once_with(4242, server.signal.SIGTERM)
        self.assertTrue(run.finished)
        self.assertEqual(run.events[-1]["code"], "stopped")

    def test_events_stream(self):
        run = server.Run("r1", label="/scrape", command="scrape")
        self.srv.manager.runs["r1"] = run
        run.add({"kind": "user", "text": "/scrape"})
        run.add({"kind": "text", "text": "hello"})
        run.add({"kind": "done", "is_error": False, "cost_usd": 0.1})
        status, h, body = self.request("GET", "/api/run/r1/events?since=0")
        self.assertEqual((status, h["content-type"].split(";")[0]), (200, "text/event-stream"))
        events = [json.loads(line[6:]) for line in body.decode("utf-8").splitlines() if line.startswith("data: ")]
        self.assertEqual([e["kind"] for e in events], ["user", "text", "done"])
        status, _, body = self.request("GET", "/api/run/r1/events?since=2")
        self.assertEqual(body.decode("utf-8").count("data: "), 1)
        self.assertEqual(self.get_json("/api/run/nope/events")[0], 404)
        self.assertEqual(self.get_json("/api/run/r1/events?since=x")[0], 422)

    def test_stop_endpoint_unknown_run(self):
        status, d = self.post("/api/run/nope/stop", None)
        self.assertEqual((status, d["code"]), (404, "not_found"))


class JobsAndTracker(UIServerCase):
    def test_jobs_status(self):
        path = self.root / "job_scraper" / "seen_jobs.json"
        status, _ = self.post("/api/jobs/a/status", {"status": "skipped"})
        self.assertEqual(status, 200)
        raw = path.read_text(encoding="utf-8")
        self.assertTrue(raw.endswith("\n"))
        self.assertIn('\n  "seen"', raw)
        seen = json.loads(raw)["seen"]
        self.assertEqual((seen["a"]["status"], seen["b"]["rank_score"], len(seen)), ("skipped", 80, 4))
        self.assertFalse((self.root / "job_scraper" / "seen_jobs.json.tmp").exists())
        self.assertEqual(self.post("/api/jobs/a/status", {"status": "new"})[0], 200)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["seen"]["a"]["status"], "ranked")
        self.assertEqual([f.name for f in path.parent.iterdir()], ["seen_jobs.json"])  # no temp file left
        self.post("/api/jobs/c/status", {"status": "skipped"})
        self.post("/api/jobs/c/status", {"status": "new"})
        c = json.loads(path.read_text(encoding="utf-8"))["seen"]["c"]
        self.assertEqual((c["status"], "ui_prev_status" in c), ("new", False))
        status, d = self.post("/api/jobs/a/status", {"status": "applied"})
        self.assertEqual((status, d["code"]), (400, "invalid_status"))
        self.assertEqual(self.post("/api/jobs/zzz/status", {"status": "new"})[0], 404)

    def test_jobs_status_busy(self):
        self.srv.manager.current = _Stub()
        status, d = self.post("/api/jobs/a/status", {"status": "skipped"})
        self.assertEqual((status, d["code"]), (409, "busy"))

    def _crlf_tracker(self):
        rows = [HEADER,
                '2026-02-01,Acme,Tech,Data Analyst,x,web,applied,,high,"old, note",cv/main_acme.tex,,,2026-03-01',
                "2026-02-02,Beta,Tech,Dev,x,web,rejected,,low,,,,"]
        (self.root / "job_search_tracker.csv").write_bytes(("\r\n".join(rows) + "\r\n").encode("utf-8"))

    def test_applications_put_round_trip(self):
        self._crlf_tracker()
        _, apps = self.get_json("/api/applications")
        self.assertEqual([a["index"] for a in apps], [0, 1])
        a = apps[1]
        base = {"index": 1, "date": a["date"], "company": a["company"], "role": a["role"]}
        self.assertEqual(self.put("/api/applications", {**base, "status": "interview"})[0], 200)
        raw = (self.root / "job_search_tracker.csv").read_bytes().decode("utf-8")
        self.assertTrue(raw.startswith(HEADER + "\r\n") and raw.endswith("\r\n"))
        self.assertNotIn("\n", raw.replace("\r\n", ""))
        lines = raw.split("\r\n")
        self.assertTrue(lines[1].startswith("2026-02-01,Acme"))
        self.assertIn('"old, note"', lines[1])
        self.assertEqual(lines[2].split(",")[6], "interview")
        self.assertEqual(len(lines[2].split(",")), 14)
        self.assertEqual(self.get_json("/api/applications")[1][1]["status"], "interview")
        self.assertFalse((self.root / "job_search_tracker.csv.tmp").exists())

        status, d = self.put("/api/applications", {**base, "company": "Other", "status": "offer"})
        self.assertEqual((status, d["code"]), (409, "stale"))
        status, d = self.put("/api/applications", {**base, "index": 5, "status": "offer"})
        self.assertEqual((status, d["code"]), (409, "stale"))
        status, d = self.put("/api/applications", {**base, "status": "bogus"})
        self.assertEqual((status, d["code"]), (400, "invalid_status"))

    def test_applications_put_keeps_bom(self):
        raw = ("\ufeff" + HEADER + "\n2026-02-01,Acme,Tech,Data Analyst,x,web,applied,,high,,,,,\n").encode("utf-8")
        (self.root / "job_search_tracker.csv").write_bytes(raw)
        base = {"index": 0, "date": "2026-02-01", "company": "Acme", "role": "Data Analyst"}
        self.assertEqual(self.put("/api/applications", {**base, "status": "offer"})[0], 200)
        self.assertTrue((self.root / "job_search_tracker.csv").read_bytes().startswith(b"\xef\xbb\xbfdate,"))

    def test_applications_note(self):
        base = {"index": 0, "date": "2026-02-01", "company": "Acme", "role": "Data Analyst", "status": "applied"}
        self.assertEqual(self.put("/api/applications", {**base, "note": 'called\x01, "them"'})[0], 200)
        today = server.datetime.now().strftime("%Y-%m-%d")
        self.assertEqual(self.get_json("/api/applications")[1][0]["notes"], f"{today} called - 'them'")
        # no quoted field may appear: /outcome keeps the tracker free of commas and quotes
        self.assertNotIn('"', (self.root / "job_search_tracker.csv").read_text(encoding="utf-8"))
        self.put("/api/applications", {**base, "note": "second"})
        self.assertTrue(self.get_json("/api/applications")[1][0]["notes"].endswith(f"; {today} second"))
        self.assertTrue((self.root / "job_search_tracker.csv").read_text(encoding="utf-8").startswith(HEADER + "\n"))
        self.srv.manager.current = _Stub()
        status, d = self.put("/api/applications", {**base, "status": "offer"})
        self.assertEqual((status, d["code"]), (409, "busy"))


    def test_leaving_drafted_sets_the_sending_date(self):
        path = self.root / "job_search_tracker.csv"
        path.write_text(HEADER + "\n2026-01-01,Acme,,Dev,,,drafted,,,,,,,\n", encoding="utf-8")
        base = {"index": 0, "date": "2026-01-01", "company": "Acme", "role": "Dev"}
        today = server.date.today().isoformat()
        status, d = self.put("/api/applications", {**base, "status": "applied"})
        self.assertEqual((status, d["date_updated"]), (200, today))
        self.assertTrue(path.read_text(encoding="utf-8").splitlines()[1].startswith(today + ",Acme"))
        status, d = self.put("/api/applications", {**base, "date": today, "status": "interview"})
        self.assertIsNone(d["date_updated"])

    def test_note_on_legacy_status_and_prev_status(self):
        path = self.root / "job_search_tracker.csv"
        path.write_text(HEADER + "\n2026-01-01,Acme,,Dev,,,no response,,,,,,,\n", encoding="utf-8")
        base = {"index": 0, "date": "2026-01-01", "company": "Acme", "role": "Dev"}
        self.assertEqual(self.put("/api/applications", {**base, "note": "hi"})[0], 200)
        self.assertEqual(self.get_json("/api/applications")[1][0]["status"], "no response")
        self.assertEqual(self.put("/api/applications", base)[0], 422)
        status, d = self.put("/api/applications", {**base, "prev_status": "applied", "status": "offer"})
        self.assertEqual((status, d["code"]), (409, "stale"))

    def test_locked_file_is_reported_and_leaves_no_temp(self):
        before = sorted(p.name for p in self.root.iterdir())
        base = {"index": 0, "date": "2026-02-01", "company": "Acme", "role": "Data Analyst"}
        with mock.patch.object(server.os, "replace", side_effect=PermissionError):
            status, d = self.put("/api/applications", {**base, "status": "offer"})
        self.assertEqual((status, d["code"]), (409, "file_locked"))
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), before)

    def test_quiet_and_deadline_fields(self):
        def day(n):
            return (server.date.today() + timedelta(days=n)).isoformat()
        rows = [f"{day(-30)},A,,R,,,applied,,,,,,,", f"{day(-30)},B,,R,,,applied,,,{day(-3)} called,,,,",
                f"{day(-30)},C,,R,,,applied,,,followed up {day(-20)}; followed up {day(-12)},,,,",
                f"{day(-30)},D,,R,,,drafted,,,,,,,{day(2)}"]
        (self.root / "job_search_tracker.csv").write_text("\n".join([HEADER, *rows]) + "\n", encoding="utf-8")
        _, apps = self.get_json("/api/applications")
        self.assertEqual([(a["days_quiet"], a["followup_due"]) for a in apps],
                         [(30, True), (3, False), (12, False), (None, False)])
        self.assertEqual(apps[3]["deadline_days"], 2)

    def test_job_already_in_tracker_is_flagged(self):
        path = self.root / "job_scraper" / "seen_jobs.json"
        path.write_text(json.dumps({"seen": {"a": {"title": "data-analyst", "company": "ACME"},
                                             "b": {"title": "Other", "company": "Acme"}}}), encoding="utf-8")
        jobs = {j["key"]: j["tracked_status"] for j in self.get_json("/api/jobs")[1]}
        self.assertEqual(jobs, {"a": "applied", "b": None})
        with open(self.root / "job_search_tracker.csv", "a", encoding="utf-8") as fh:
            fh.write("2025-01-01,Acme,,Data Analyst,,,rejected,,,,,,,\n")  # older, though later in the file
        a = next(j for j in self.get_json("/api/jobs")[1] if j["key"] == "a")
        self.assertEqual((a["tracked_status"], a["tracked_index"]), ("applied", 0))


class BrokenData(UIServerCase):
    """A file that exists but cannot be read must be reported, never shown as empty."""

    def warnings(self):
        status, d = self.get_json("/api/overview")
        self.assertEqual(status, 200)
        return d["warnings"]

    def test_tracker(self):
        path = self.root / "job_search_tracker.csv"
        self.assertEqual(self.warnings(), [])
        path.write_text(HEADER.replace(",", ";") + "\na;b\n", encoding="utf-8")
        self.assertEqual(self.warnings(), ["tracker_columns"])
        path.write_bytes((HEADER + "\n2026-01-01,Caf\u00e9").encode("cp1252"))
        self.assertEqual(self.warnings(), ["tracker_unreadable"])
        self.assertEqual(self.get_json("/api/applications"), (200, []))

    def test_jobs(self):
        path = self.root / "job_scraper" / "seen_jobs.json"
        for raw in ("{half", '{"seen": [1]}', "[]"):
            path.write_text(raw, encoding="utf-8")
            self.assertEqual(self.warnings(), ["jobs_unreadable"], raw)
        flat = '\ufeff{"k": {"title": "x\\ud83d", "rank_score": NaN}, "junk": 1}'
        path.write_text(flat, encoding="utf-8")  # BOM, no "seen", lone surrogate, NaN
        self.assertEqual(self.warnings(), [])
        _, jobs = self.get_json("/api/jobs")
        self.assertEqual([(j["key"], j["rank_score"]) for j in jobs], [("k", None)])

    def test_profile_not_utf8(self):
        (self.root / "CLAUDE.md").write_bytes(b"caf\xe9")
        status, d = self.get_json("/api/profile-file?id=CLAUDE.md")
        self.assertEqual((status, d["code"]), (422, "not_utf8"))

    def test_learning_plans_are_listed_and_served(self):
        (self.root / "upskill").mkdir()
        (self.root / "upskill" / "report-2026-01-01.md").write_text("# Plan", encoding="utf-8")
        plan = next(d for d in self.get_json("/api/documents")[1] if d["kind"] == "plan")
        self.assertEqual(self.get("/files/" + plan["md"])[0], 200)


class RealProcess(unittest.TestCase):
    """The run lifecycle over a real child process (a Python script standing in for claude)."""

    def start(self, code):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        mgr = server.RunManager(Path(tmp.name))
        with mock.patch.object(server, "build_command", lambda *a, **k: [sys.executable, "-c", code]), \
                mock.patch.object(server.subprocess, "Popen", self.popen_elsewhere):
            run = mgr.start("claude", "hi", None, label="hi", command="custom")
        self.addCleanup(mgr.shutdown)
        return mgr, run

    @staticmethod
    def popen_elsewhere(cmd, _popen=subprocess.Popen, **kw):
        # not inside the temporary folder: Windows cannot delete the folder a process runs in
        return _popen(cmd, **{**kw, "cwd": str(SERVER.parent)})

    def wait_until(self, cond, seconds=15):
        end = time.time() + seconds
        while not cond() and time.time() < end:
            time.sleep(0.05)
        self.assertTrue(cond())

    def test_stop_is_reported_as_stopped(self):
        mgr, run = self.start("import time; time.sleep(60)")
        mgr.stop(run)
        self.wait_until(lambda: not mgr.is_active())
        self.assertEqual([e["code"] for e in run.events if e["kind"] == "done"], ["stopped"])

    def test_shutdown_ends_the_process(self):
        mgr, run = self.start("import time; time.sleep(60)")
        mgr.shutdown()
        self.assertIsNotNone(run.proc.poll())

    def test_leftover_child_holding_the_pipe_does_not_block(self):
        mgr, run = self.start("import subprocess, sys; subprocess.Popen([sys.executable, '-c', "
                              "'import time; time.sleep(8)'])")
        self.wait_until(lambda: not mgr.is_active(), 7)
        self.assertEqual(run.events[-1]["code"], "process_exited")


class BashGuard(unittest.TestCase):
    def test_allowed(self):
        for cmd in ("lualatex -interaction=nonstopmode main_a.tex", "python tools/rank_state.py candidates",
                    "cd cv && lualatex -interaction=nonstopmode main_a.tex 2>&1 | tail -5",
                    "cd ../cover_letters && xelatex -interaction=nonstopmode cover_a.tex > /dev/null 2>&1",
                    "lualatex -interaction=nonstopmode -output-directory=build x.tex && mv build/x.pdf ./",
                    "which lualatex", "grep -c latex README.md"):
            with self.subTest(cmd=cmd):
                self.assertIsNone(bash_guard.reason_to_deny(cmd))

    def test_denied(self):
        base = "lualatex -interaction=nonstopmode "
        for cmd in (base + "--shell-escape x.tex", base + '"--shell-escape" x.tex', base + "x.tex --shell-escape",
                    base + "-shell-escape x.tex", base + "-output-directory=../ui x.tex", base + "../x.tex",
                    base + "$(echo --shell-escape) x.tex", "true; " + base + "-shell-escape x.tex",
                    "echo hi && lualatex --shell-escape x.tex", "lualatex x.tex", base + "\\\n--shell-escape x.tex",
                    "echo a\n" + base + "--shell-escape x.tex", "echo & xelatex --shell-escape x", None, 5):
            with self.subTest(cmd=cmd):
                self.assertTrue(bash_guard.reason_to_deny(cmd))

    def test_portal_calls_are_counted_per_run_and_portal(self):
        call = 'bun run .agents/skills/{}/cli/src/cli.ts search -q "ai intern" -l "Barcelona, Spain"'
        with tempfile.TemporaryDirectory() as tmp:
            def deny(name, run_id, command=call):
                return bash_guard.portal_reason_to_deny(command.format(name), run_id, tmp)
            self.assertIsNone(deny("a-search", "r1", "bun --version"))
            for _ in range(bash_guard.PORTAL_CALLS):
                self.assertIsNone(deny("a-search", "r1"))
            self.assertIn("already made", deny("a-search", "r1"))
            self.assertIsNone(deny("b-search", "r1"))
            self.assertIsNone(deny("a-search", "r2"))

    def test_portal_calls_run_alone(self):
        base = "bun run .agents/skills/a-search/cli/src/cli.ts search"
        with tempfile.TemporaryDirectory() as tmp:
            for cmd in (base + "; " + base, base + " && " + base, base + " | head", base + " > x.json",
                        base + " -q $(id)", "for i in 1 2; do " + base + "; done", "bun --preload x.ts " + base[4:],
                        base.replace("a-search", "../x"), base + "\n" + base):
                with self.subTest(cmd=cmd):
                    self.assertIn("one job-portal call", bash_guard.portal_reason_to_deny(cmd, "r", tmp))
            self.assertEqual(os.listdir(tmp), [])

    def test_hook_protocol_fails_closed(self):
        def run(text):
            return subprocess.run([sys.executable, str(SERVER.parent / "bash_guard.py")], input=text,
                                  capture_output=True, text=True, timeout=30).stdout
        self.assertEqual(run('{"tool_input": {"command": "ls"}}'), "")
        for bad in ("", "{}", '{"tool_input": {"command": "lualatex --shell-escape x.tex"}}'):
            out = json.loads(run(bad))["hookSpecificOutput"]
            self.assertEqual((out["hookEventName"], out["permissionDecision"]), ("PreToolUse", "deny"))


class Translations(unittest.TestCase):
    def test_same_keys_and_placeholders(self):
        text = (SERVER.parent / "static" / "i18n.js").read_text(encoding="utf-8")
        blocks = re.split(r"\n  es: \{", text)
        en, es = (dict(re.findall(r'(?m)^    "([^"]+)": "(.*)",$', b)) for b in blocks)
        self.assertGreater(len(en), 200)
        self.assertEqual(set(en), set(es))
        for key in en:
            self.assertEqual(sorted(re.findall(r"\{\w+\}", en[key])), sorted(re.findall(r"\{\w+\}", es[key])), key)


class RunsHistory(UIServerCase):
    def test_runs_history(self):
        self.assertEqual(self.get_json("/api/runs"), (200, {"runs": [], "total_cost_usd": 0}))
        mgr = self.srv.manager
        run = server.Run("r1", label="/scrape", command="scrape", on_done=mgr.record_run)
        run.add({"kind": "session", "session_id": SID})
        run.add({"kind": "done", "is_error": False, "cost_usd": 0.25, "duration_ms": 1500})
        run2 = server.Run("r2", label="hello", command="custom", on_done=mgr.record_run)
        run2.add({"kind": "done", "is_error": True, "cost_usd": 0.5, "session_id": None})
        # the folder is ignored by the repo's root .gitignore; the server writes no .gitignore of its own
        self.assertTrue((self.root / "ui_data" / "runs.jsonl").is_file())
        self.assertFalse((self.root / "ui_data" / ".gitignore").exists())
        _, d = self.get_json("/api/runs")
        self.assertEqual(d["total_cost_usd"], 0.75)
        self.assertEqual([r["run_id"] for r in d["runs"]], ["r2", "r1"])
        r1 = d["runs"][1]
        self.assertEqual((r1["session_id"], r1["label"], r1["is_error"], r1["duration_ms"]),
                         (SID, "/scrape", False, 1500))
        self.assertIs(d["runs"][0]["is_error"], True)

    def test_root_gitignore_covers_ui_data(self):
        gi = (Path(__file__).resolve().parent.parent / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("ui_data/", [line.strip() for line in gi.splitlines()])


class Compile(UIServerCase):
    def test_compile(self):
        (self.root / "cover_letters" / "cover_x.tex").write_text("x", encoding="utf-8")
        (self.root / "cv" / "x.txt").write_text("x", encoding="utf-8")
        for bad in ["../x.tex", "cv/x.txt", "other/x.tex", "cv/../x.tex", "cv/sub/x.tex", "cv/missing.tex",
                    "cv\\main_acme.tex", "C:/x.tex"]:
            with self.subTest(path=bad):
                status, d = self.post("/api/compile", {"path": bad})
                self.assertIn(status, (400, 404))
                self.assertIn(d["code"], ("bad_path", "not_found"))
        calls = []

        def fake_run(cmd, cwd, timeout):
            calls.append((cmd, str(cwd)))
            return 0, "x\n" * 50 + "Output written on main_acme.pdf (2 pages, 1234 bytes).\n"

        with mock.patch.object(server, "run_with_timeout", fake_run):
            status, d = self.post("/api/compile", {"path": "cv/main_acme.tex"})
            self.assertEqual(status, 200)
            self.assertTrue(d["ok"])
            self.assertEqual(d["pages"], 2)
            self.assertEqual(len(d["log_tail"].splitlines()), 40)
            self.assertEqual(calls[0][0], ["lualatex", "-interaction=nonstopmode", "-halt-on-error", "main_acme.tex"])
            self.assertEqual(os.path.basename(calls[0][1]), "cv")
            self.post("/api/compile", {"path": "cover_letters/cover_x.tex"})
            self.assertEqual(calls[1][0][0], "xelatex")

        def missing(cmd, cwd, timeout):
            raise FileNotFoundError

        with mock.patch.object(server, "run_with_timeout", missing):
            status, d = self.post("/api/compile", {"path": "cv/main_acme.tex"})
            self.assertEqual((status, d["code"]), (500, "latex_missing"))
        self.srv.manager.current = _Stub()
        status, d = self.post("/api/compile", {"path": "cv/main_acme.tex"})
        self.assertEqual((status, d["code"]), (409, "busy"))


    def test_timeout_ends_the_process(self):
        t0 = time.time()
        with self.assertRaises(subprocess.TimeoutExpired):
            server.run_with_timeout([sys.executable, "-c", "import time; time.sleep(60)"], SERVER.parent, 1)
        self.assertLess(time.time() - t0, 20)
        self.assertEqual(server.run_with_timeout([sys.executable, "-c", "print('ok')"], SERVER.parent, 30)[0], 0)


class Entrypoint(unittest.TestCase):
    def test_port_in_use_exits_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = server.make_server(Path(tmp), 0)
            try:
                port = first.server_address[1]
                with mock.patch.object(server.sys, "stderr", new=mock.MagicMock()) as err:
                    code = server.main(["--port", str(port), "--no-browser"])
                self.assertEqual(code, 1)
                printed = "".join(c.args[0] for c in err.write.call_args_list if c.args)
                self.assertIn("--port", printed)
            finally:
                first.server_close()

    def test_started_again_opens_the_running_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = server.make_server(Path(tmp), 0)
            threading.Thread(target=first.serve_forever, daemon=True).start()
            try:
                port = first.server_address[1]
                with mock.patch.object(server.webbrowser, "open") as opened:
                    self.assertEqual(server.main(["--port", str(port), "--close-with-tab"]), 0)
                opened.assert_called_once_with(f"http://127.0.0.1:{port}")
            finally:
                first.shutdown()
                first.server_close()

    def test_tabs_decide_when_to_end(self):
        w = server.TabWatch(now=0)
        self.assertFalse(w.expired(now=100))
        self.assertTrue(w.expired(now=121))  # nobody ever opened it
        w.report("a", True, now=100)
        self.assertFalse(w.expired(now=9000))  # a sleeping tab is still open
        w.report("b", True, now=9000)
        w.report("a", False, now=9001)
        self.assertFalse(w.expired(now=9500))
        w.report("b", False, now=9500)
        self.assertFalse(w.expired(now=9505))
        w.report("b2", True, now=9506)  # it was a reload
        self.assertFalse(w.expired(now=9600))
        w.report("b2", False, now=9600)
        self.assertTrue(w.expired(now=9611))
        w.report("c", True, now=10000)
        self.assertFalse(w.expired(now=10000 + w.STALE + 1))  # a moment to answer after waking up
        self.assertTrue(w.expired(now=10000 + w.STALE + 1 + w.WAKE))

    def test_a_closed_browser_ends_it(self):
        w = server.TabWatch(now=0)
        w.report("a", True, now=100)
        w.link(1)
        w.link(-1, now=200)
        self.assertFalse(w.expired(now=205))
        w.link(1)  # reloaded
        self.assertFalse(w.expired(now=300))
        w.report("a", True, now=400)
        w.link(-1, now=500)
        self.assertTrue(w.expired(now=510))
        w.report("b", True, now=1000)  # a page nobody has looked at for a while may only be unloaded
        w.link(1)
        w.link(-1, now=1000 + w.HIDDEN)
        self.assertFalse(w.expired(now=2000 + w.HIDDEN))

    def test_alive_link_drops_with_the_client(self):
        with tempfile.TemporaryDirectory() as tmp:
            s = server.make_server(Path(tmp), 0)
            threading.Thread(target=s.serve_forever, daemon=True).start()
            try:
                port = s.server_address[1]
                c = socket.create_connection(("127.0.0.1", port), timeout=5)
                c.sendall(f"GET /api/alive HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n".encode())
                self.assertIn(b"200", c.recv(20))
                deadline = time.time() + 5
                while s.tabs.links != 1 and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual(s.tabs.links, 1)
                c.close()
                while s.tabs.links and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual(s.tabs.links, 0)
            finally:
                s.shutdown()
                s.server_close()

    def test_a_running_task_keeps_it_open(self):
        w, calls = server.TabWatch(now=-1000), []
        busy = iter([True, True, False])
        fake = mock.Mock(shutdown=lambda: calls.append("end"))
        fake.manager.is_active = lambda: next(busy)
        fake.compile_lock.locked = lambda: False
        with mock.patch.object(server.time, "sleep"):
            w.run(fake)
        self.assertEqual((calls, list(busy)), (["end"], []))

    def test_no_host_option(self):
        with mock.patch.object(server.sys, "stderr", new=mock.MagicMock()), self.assertRaises(SystemExit):
            server.main(["--host", "0.0.0.0", "--no-browser"])


def msg(**kw):
    return {"id": "m000001", "date": "2026-02-03", "from": "HR", "subject": "Hello", "company": "Acme", "role": "Data Analyst",
            "signal": "interview", "summary": "s", "application": None, **kw}


class Mail(UIServerCase):
    def save(self, *messages, **output):
        _, on_output = server.Handler._mail_task(types.SimpleNamespace(
            root=self.root, _mail_store=lambda: server.mail_sync.load(self.root),
            _mail_save=lambda s: server.Handler._mail_save(types.SimpleNamespace(root=self.root), s)), "en")
        return on_output({"gmail_available": True, "messages": list(messages), **output})

    def post(self, body):
        status, _, data = self.request("POST", "/api/mail", body, AJS)
        return status, json.loads(data)

    def tracker(self):
        return (self.root / "job_search_tracker.csv").read_text(encoding="utf-8").splitlines()

    def test_command_can_only_read_mail(self):
        cmd = server.mail_sync.command("claude", 5)
        self.assertEqual(cmd[cmd.index("--tools") + 1:],
                         ["ToolSearch", "--allowedTools", "ToolSearch", *server.mail_sync.READ_TOOLS])
        self.assertEqual({t.rsplit("__", 1)[1] for t in server.mail_sync.READ_TOOLS},
                         {"search_threads", "get_thread", "get_message", "list_labels"})
        self.assertIn("--no-session-persistence", cmd)
        self.assertNotIn("acceptEdits", cmd)

    def test_match_propose_accept(self):
        self.assertEqual(self.save(msg(application=0, subject='Interview, "tech"')), {"mail_new": 1})
        self.assertEqual(self.save(msg(application=0)), {"mail_new": 0})
        mail = self.get_json("/api/mail")[1]
        self.assertEqual(mail["proposals"], [{"id": "m000001", "status": "interview", "index": 0}])
        self.assertIn(",applied,", self.tracker()[1])  # nothing changes by itself
        self.assertEqual(self.post({"action": "accept", "ids": ["m000001"], "status": "offer"})[0], 409)
        self.assertEqual(self.post({"action": "accept", "ids": ["m000001"], "status": "interview"})[0], 200)
        self.assertIn(",interview,", self.tracker()[1])
        self.assertIn("2026-02-03 interview: Interview - 'tech'", self.tracker()[1])
        mail = self.get_json("/api/mail")[1]
        self.assertEqual((mail["proposals"], len(mail["apps"]["0"])), ([], 1))

    def test_unassigned_grouped_created_and_dated(self):
        self.save(msg(id="a00001", company="New, Co", role="Dev (12345)", signal="ack", date="2026-01-05"),
                  msg(id="a00002", company="New, Co", role="Dev", signal="rejection", date="2026-01-20"),
                  msg(id="a00003", company="Other", role="", signal="info"))
        groups = self.get_json("/api/mail")[1]["unassigned"]
        self.assertEqual([(g["company"], len(g["messages"]), g["status"]) for g in groups],
                         [("Other", 1, "applied"), ("New, Co", 2, "rejected")])
        body = {"action": "create", "groups": [{"ids": ["a00001", "a00002"], "company": "New, Co", "role": "Dev"}]}
        self.assertEqual(self.post(body), (200, {"ok": True, "created": 1}))
        self.assertTrue(self.tracker()[3].startswith("2026-01-05,New - Co,,Dev,,,rejected,"))
        self.assertEqual(self.post(body)[0], 409)  # not twice
        mail = self.get_json("/api/mail")[1]
        self.assertEqual((len(mail["apps"]["2"]), len(mail["unassigned"]), mail["proposals"]), (2, 1, []))

    def test_create_already_closed(self):
        self.save(msg(company="New", role="Dev", signal="ack"))
        group = {"ids": ["m000001"], "company": "New", "role": "Dev"}
        self.assertEqual(self.post({"action": "create", "groups": [{**group, "status": "offer"}]})[0], 400)
        self.assertEqual(self.post({"action": "create", "groups": [{**group, "status": "no_response"}]})[0], 200)
        self.assertIn(",New,,Dev,,,no_response,", self.tracker()[3])
        self.assertEqual(self.get_json("/api/mail")[1]["proposals"], [])

    def test_apply_with_own_cv(self):
        folder = self.root / "documents" / "cv"
        folder.mkdir(parents=True, exist_ok=True)
        for name in ("mine.pdf", "a,b.pdf", "x.txt"):
            (folder / name).write_bytes(b"%PDF-1.4")
        before = self.tracker()
        body = {"company": "New, Co", "role": "Dev, Intern", "source": "https://x.com/a", "cv": "documents/cv/mine.pdf",
                "deadline": "2027-01-08", "score": 76}

        def record(**kw):
            return self.send("POST", "/api/apply", {**body, **kw})
        for bad in ({"cv": "documents/cv/a,b.pdf"}, {"cv": "documents/cv/x.txt"}, {"cv": "../mine.pdf"}, {"cv": None},
                    {"cv": "mine.pdf"}, {"source": "ftp://x"}, {"source": "https://x.com/a,b"}, {"company": " "}):
            self.assertEqual(record(**bad)[0], 422, bad)
        self.assertEqual(self.tracker(), before)
        status, reply = record()
        self.assertEqual(status, 200)
        app = self.get_json("/api/applications")[1][reply["index"]]
        self.assertEqual([app[k] for k in ("company", "role", "status", "fit_rating", "cv_pdf", "source", "deadline")],
                         ["New - Co", "Dev - Intern", "drafted", "76", "documents/cv/mine.pdf", "https://x.com/a", "2027-01-08"])
        self.assertEqual(self.tracker()[:len(before)], before)
        self.assertEqual(record()[0], 409)
        (folder / "other.pdf").write_bytes(b"%PDF-1.4")
        ident = {k: app[k] for k in ("index", "date", "company", "role")}
        self.assertEqual(self.put("/api/applications", {**ident, "cv": "documents/cv/other.pdf"})[0], 200)
        self.assertEqual(self.get_json("/api/applications")[1][reply["index"]]["cv_pdf"], "documents/cv/other.pdf")

    def test_create_without_a_tracker(self):
        (self.root / "job_search_tracker.csv").unlink()
        self.save(msg())
        self.assertEqual(self.post({"action": "create", "groups": [{"ids": ["m000001"], "company": "Acme", "role": "X"}]})[0], 200)
        self.assertEqual(self.tracker()[0], HEADER)
        self.assertEqual(self.get_json("/api/applications")[1][0]["status"], "interview")

    def test_assign_detach_ignore_restore(self):
        self.save(msg(company="Beta", role="Unclear"))
        ids = {"ids": ["m000001"]}
        self.assertEqual(self.post({"action": "assign", "index": 1, "company": "Wrong", "role": "Dev", **ids})[0], 409)
        self.assertEqual(self.post({"action": "assign", "index": 1, "company": "Beta", "role": "Dev", **ids})[0], 200)
        mail = self.get_json("/api/mail")[1]
        self.assertEqual((list(mail["apps"]), mail["proposals"]), (["1"], []))  # rejected is final
        for action, left in (("detach", 1), ("ignore", 0), ("restore", 1)):
            self.assertEqual(self.post({"action": action, **ids})[0], 200)
            self.assertEqual(len(self.get_json("/api/mail")[1]["unassigned"]), left, action)
        for bad in ({"action": "nope", **ids}, {"action": "ignore", "ids": []}, {"action": "ignore", "ids": [1]}):
            self.assertEqual(self.post(bad)[0], 422)
        self.assertEqual(self.post({"action": "ignore", "ids": ["gone01"]})[0], 409)

    def test_untrusted_output_is_cleaned(self):
        self.save(msg(id="../../x"), msg(id="b00001", date="soon"), msg(id="b00002", signal="hired"), "junk",
                  msg(id="b00003", application=99, subject="a\nb\x07" + "z" * 900), msg(id="b00004", application=True))
        store = server.mail_sync.load(self.root)["messages"]
        self.assertEqual(set(store), {"b00003", "b00004"})
        self.assertTrue(store["b00003"]["subject"].startswith("a b z"))
        self.assertLessEqual(len(store["b00003"]["subject"]), 200)

    def test_failures_keep_the_last_check(self):
        for output, code in ((None, "mail_failed"), ({"gmail_available": False, "messages": []}, "mail_unavailable")):
            ev = {"kind": "done", "is_error": False}
            with mock.patch.object(server.mail_sync, "since_date", return_value=server.date(2026, 1, 1)):
                handler = types.SimpleNamespace(root=self.root, _mail_store=lambda: server.mail_sync.load(self.root))
                run = types.SimpleNamespace(on_output=server.Handler._mail_task(handler, "en")[1])
            server.RunManager._deliver(run, ev, output)
            self.assertEqual((ev["is_error"], ev["code"]), (True, code))
        self.assertIsNone(self.get_json("/api/mail")[1]["last_check"])

    def test_broken_store_is_reported(self):
        (self.root / "gmail_sync").mkdir()
        (self.root / "gmail_sync" / "mail.json").write_text("{", encoding="utf-8")
        self.assertIn("mail_unreadable", self.get_json("/api/overview")[1]["warnings"])
        self.assertEqual(self.get_json("/api/mail")[0], 200)
        self.assertEqual(self.post({"action": "ignore", "ids": ["m000001"]})[1]["code"], "mail_unreadable")

    def test_run_is_isolated_and_cannot_be_continued(self):
        seen = {}

        def popen(cmd, **kw):
            seen.update(cmd=cmd, cwd=kw["cwd"], empty=os.listdir(kw["cwd"]) == [])
            out = [json.dumps({"type": "system", "subtype": "init", "session_id": SID}),
                   json.dumps({"type": "result", "session_id": SID, "is_error": False,
                               "structured_output": {"gmail_available": True, "messages": [msg()]}})]
            return types.SimpleNamespace(stdin=types.SimpleNamespace(write=lambda s: seen.update(prompt=s), close=lambda: None),
                                         stdout=iter(out), stderr=iter(()), pid=1, poll=lambda: 0, wait=lambda timeout=None: 0)
        with mock.patch.object(server.subprocess, "Popen", popen), \
                mock.patch.object(server, "resolve_claude_bin", return_value="claude"):
            self.assertEqual(self.request("POST", "/api/run", {"command": "mail", "args": "xx"}, AJS)[0], 400)
            self.assertEqual(self.request("POST", "/api/run", {"command": "mail", "args": "es", "session_id": SID}, AJS)[0], 400)
            status, _, body = self.request("POST", "/api/run", {"command": "mail", "args": "es"}, AJS)
            run = self.srv.manager.runs[json.loads(body)["run_id"]]
            for _ in range(100):
                if not run.active:
                    break
                time.sleep(0.05)
        self.assertEqual(status, 200)
        self.assertTrue(seen["empty"])
        self.assertNotEqual(Path(seen["cwd"]).resolve(), self.root)
        self.assertFalse(os.path.exists(seen["cwd"]))
        self.assertIn('"company": "Acme"', seen["prompt"])
        self.assertNotIn("Acme", " ".join(seen["cmd"]))
        self.assertEqual(run.events[-1]["mail_new"], 1)
        self.assertFalse(any(e.get("session_id") for e in run.events))

    def test_status_rules(self):
        ms = server.mail_sync
        for current, signal, expected in (
                ("drafted", "ack", "applied"), ("applied", "ack", None), ("applied", "assessment", "interview"),
                ("interview", "interview", None), ("interview", "offer", "offer"), ("interview", "rejection", "rejected"),
                ("offer", "rejection", None), ("hired", "rejection", None), ("withdrawn", "interview", None), ("applied", "info", None)):
            self.assertEqual(ms.next_status(current, signal), expected, (current, signal))
        today = server.date(2026, 6, 1)
        self.assertEqual(ms.since_date({"last_check": "2026-05-20"}, [], today), server.date(2026, 5, 18))
        self.assertEqual(ms.since_date({"last_check": None}, [], today), today - timedelta(days=120))
        self.assertEqual(ms.since_date({"last_check": None}, [{"date": "2020-01-01"}], today), today - timedelta(days=365))


if __name__ == "__main__":
    unittest.main()

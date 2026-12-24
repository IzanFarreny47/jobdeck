"""Tests for tools/private_data_guard.py, in a throwaway repository with an invented person."""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("private_data_guard", REPO / "tools" / "private_data_guard.py")
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)
TEMPLATE = "# For [YOUR_NAME]\n- **Contact:** [YOUR_EMAIL] [YOUR_PHONE]\n"
FILLED = "# For Ada Test\n- **Contact:** (+34) 600 111 222 · ada@mail.test · linkedin.com/in/ada-test-1\n"


@unittest.skipUnless(shutil.which("git"), "git is not installed")
class GuardCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name).resolve()
        self.root = base / "work"
        (self.root / "tools").mkdir(parents=True)
        shutil.copy(REPO / "tools" / "private_data_guard.py", self.root / "tools")
        shutil.copytree(REPO / ".githooks", self.root / ".githooks")
        for hook in (self.root / ".githooks").iterdir():
            hook.chmod(0o755)
        (self.root / "CLAUDE.md").write_text(TEMPLATE, encoding="utf-8")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Ada")
        self.git("config", "user.email", "1+ada@users.noreply.github.com")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "start")
        subprocess.run(["git", "init", "-q", "--bare", str(base / "remote.git")], check=True, env=self.env)
        self.git("remote", "add", "origin", str(base / "remote.git"))
        self.git("push", "-q", "origin", "main")
        subprocess.run([sys.executable, "tools/private_data_guard.py", "--install"], cwd=self.root, check=True,
                       capture_output=True, env=self.env)
        (self.root / "CLAUDE.md").write_text(FILLED, encoding="utf-8")

    def git(self, *args, ok=True):
        r = subprocess.run(["git", *args], cwd=self.root, capture_output=True, text=True, env=self.env)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def commit(self, name, text, *extra):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        self.git("add", "-f", name)
        return self.git("commit", "-q", "-m", "change", *extra, ok=False)

    def test_filled_profile_is_invisible_to_git(self):
        self.assertEqual(self.git("status", "--short").stdout, "")
        self.git("add", "-A")
        self.assertEqual(self.git("diff", "--cached", "--name-only").stdout, "")

    def test_ordinary_change_passes_commit_and_push(self):
        self.assertEqual(self.commit("a.txt", "hello\n").returncode, 0)
        self.git("push", "-q", "origin", "main")

    def test_commit_is_refused_without_showing_the_value(self):
        for name, text in (("a.txt", "mail ADA@mail.test"), ("a.txt", "call 600-111-222"),
                           ("a.txt", "linkedin.com/in/ada-test-1"), ("a.txt", "sk-ant-" + "a1" * 20),
                           ("a.txt", "ghp_" + "a1" * 18), ("a.txt", 'password = "' + "hunter2" * 2 + '"'),
                           ("job_search_tracker.csv", "x"), ("gmail_sync/mail.json", "{}"), (".env", "x"),
                           ("documents/cv/x.md", "x"), ("cv/main_acme.tex", "x")):
            with self.subTest(name=name, text=text[:8]):
                r = self.commit(name, text)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn("Refused", r.stderr)
                if name == "a.txt":
                    self.assertNotIn(text, r.stderr)
                self.git("reset", "-q")
                (self.root / name).unlink()

    def test_filled_template_is_refused_even_when_unprotected(self):
        self.git("update-index", "--no-skip-worktree", "CLAUDE.md")
        self.git("add", "CLAUDE.md")
        self.assertIn("filled in", self.git("commit", "-q", "-m", "x", ok=False).stderr)

    def test_push_catches_what_skipped_the_commit_check(self):
        self.assertEqual(self.commit("a.txt", "ada@mail.test", "--no-verify").returncode, 0)
        self.assertEqual(self.commit("a.txt", "clean now").returncode, 0)  # still in the history
        self.assertNotEqual(self.git("push", "-q", "origin", "main", ok=False).returncode, 0)

    def test_private_author_email_and_message_are_refused(self):
        self.git("commit", "-q", "--allow-empty", "--no-verify", "-m", "from ada@mail.test")
        self.assertNotEqual(self.git("push", "-q", "origin", "main", ok=False).returncode, 0)
        self.git("config", "user.email", "ada@mail.test")
        self.assertIn("commit author", self.commit("b.txt", "hello").stderr)

    def test_private_terms_file(self):
        (self.root / ".private-terms").write_text("# mine\nSecret Street 5\n", encoding="utf-8")
        self.assertNotEqual(self.commit("a.txt", "I live at secret street 5").returncode, 0)


class GuardRules(unittest.TestCase):
    def test_template_repository_has_no_private_terms(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "CLAUDE.md").write_text(TEMPLATE, encoding="utf-8")
            self.assertEqual(guard.private_terms(Path(tmp)), (set(), set()))

    def test_every_tracked_file_is_allowed(self):
        if not (REPO / ".git").exists():
            self.skipTest("not a git checkout")
        r = subprocess.run(["git", "ls-files"], cwd=REPO, capture_output=True, text=True)
        self.assertEqual([f for f in r.stdout.splitlines() if guard.is_private_path(f)], [])

    def test_cannot_check_means_refused(self):
        with mock.patch.object(guard.subprocess, "run", return_value=mock.Mock(returncode=1, stdout=b"", stderr=b"x")):
            with self.assertRaises(RuntimeError):
                guard.check_staged((set(), set()))


if __name__ == "__main__":
    unittest.main()

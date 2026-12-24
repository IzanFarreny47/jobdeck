#!/usr/bin/env python3
"""Stop personal data and credentials from being committed or pushed.

    python tools/private_data_guard.py --install   once per clone: enable the git hooks and keep
                                                   your filled-in profile files out of git
    python tools/private_data_guard.py --status    show whether the protection is on
    python tools/private_data_guard.py --staged    check what is about to be committed (pre-commit)
    python tools/private_data_guard.py --push      check what is about to be pushed (pre-push, stdin)

What is refused:
  * files that hold personal data (tracker, documents, tailored CVs, mail, .env, key files...);
  * a profile template whose [PLACEHOLDERS] have been filled in;
  * lines, commit messages or author fields with a credential, or with the email addresses, phone
    numbers and LinkedIn address found in your local profile, or any line of `.private-terms`
    (git-ignored, one text per line).

It never prints the private value itself. Standard library only. Exit code 1 means refused.
"""
import argparse
import fnmatch
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Tracked as templates, filled in locally by /setup.
PROFILE_FILES = ["CLAUDE.md", "cv/main_example.tex", ".claude/skills/job-scraper/search-queries.md"] + [
    f".claude/skills/job-application-assistant/{name}.md" for name in (
        "01-candidate-profile", "02-behavioral-profile", "04-job-evaluation", "05-cv-templates",
        "06-cover-letter-templates", "07-interview-prep")]
PRIVATE_PATHS = [
    ".env", ".env.*", "*/.env", "*/.env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*id_rsa*", "*id_ed25519*",
    "*credentials*.json", "*client_secret*.json", "*token.json", ".private-terms", ".claude/settings.local.json",
    "job_search_tracker.csv", "salary_data.json", "*job_scraper/*.json*", "gmail_sync/*", "ui_data/*", "reports/*",
    "upskill/*", "company_research/*.json", "documents/*", "cv/main_*", "cover_letters/cover_*",
    "cover_letters/Cover_*", "*.pdf"]
PUBLIC_PATHS = ["documents/README.md", "*/.gitkeep", "cv/main_example.tex", "cover_letters/cover_example.tex"]
SECRETS = [
    ("private key", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("Anthropic key", r"sk-ant-[A-Za-z0-9_\-]{20,}"),
    ("API key", r"\bsk-(?:proj-)?[A-Za-z0-9_\-]{32,}"),
    ("GitHub token", r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})"),
    ("Google key", r"\bAIza[A-Za-z0-9_\-]{35}|\bGOCSPX-[A-Za-z0-9_\-]{20,}|\bya29\.[A-Za-z0-9_\-]{20,}"),
    ("AWS key", r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"),
    ("Slack token", r"\bxox[abprs]-[A-Za-z0-9\-]{10,}"),
    ("Telegram bot token", r"\b\d{8,10}:AA[A-Za-z0-9_\-]{33}\b"),
    ("password or secret", r"""(?i)\b(?:password|passwd|api_?key|secret|access_token)["']?\s*[:=]\s*["'][^"'\s\[<{$]{12,}["']"""),
]
PLACEHOLDER_RE = re.compile(r"\[[A-Z][A-Z0-9_]{2,}\]")
EMAIL_RE = re.compile(r"[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+")
PHONE_RE = re.compile(r"\+?\(?\+?\d[\d ()\-]{7,}\d")
LINKEDIN_RE = re.compile(r"linkedin\.com/in/[\w\-%]+", re.I)
PUBLIC_EMAIL_RE = re.compile(r"@(?:example\.(?:com|org|net)|users\.noreply\.github\.com)$", re.I)


def git(*args, check=True):
    r = subprocess.run(["git", *args], cwd=ROOT, capture_output=True)
    if check and r.returncode:
        raise RuntimeError(f"git {args[0]} failed: {r.stderr.decode('utf-8', 'replace').strip()}")
    return r.stdout.decode("utf-8", "replace")


def is_private_path(path):
    if any(fnmatch.fnmatchcase(path, p) for p in PUBLIC_PATHS):
        return False
    return any(fnmatch.fnmatchcase(path, p) for p in PRIVATE_PATHS)


def digits(text):
    return re.sub(r"\D", "", text)


def private_terms(root=ROOT):
    """(texts in lower case, phone numbers as digits) taken from the local profile and .private-terms."""
    texts, phones = set(), set()
    for name in ("CLAUDE.md", PROFILE_FILES[3], "cv/main_example.tex"):
        try:
            content = (root / name).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if name == "CLAUDE.md" and "[YOUR_NAME]" in content:
            return texts, phones  # still the template
        texts |= {m.lower() for m in EMAIL_RE.findall(content) if not PUBLIC_EMAIL_RE.search(m)}
        texts |= {m.lower() for m in LINKEDIN_RE.findall(content)}
        for line in content.splitlines():
            if re.search(r"phone|contact|mobile|tel[eé]f", line, re.I):
                phones |= {digits(m)[-9:] for m in PHONE_RE.findall(line) if len(digits(m)) >= 9}
    try:
        extra = (root / ".private-terms").read_text(encoding="utf-8-sig").splitlines()
    except OSError:
        extra = []
    texts |= {line.strip().lower() for line in extra if len(line.strip()) >= 4 and not line.startswith("#")}
    return texts, phones


def problems_in(text, terms):
    texts, phones = terms
    found = [name for name, pattern in SECRETS if re.search(pattern, text)]
    low = text.lower()
    if any(term in low for term in texts):
        found.append("personal data from your profile or .private-terms")
    if phones and any(p in digits(m) for m in PHONE_RE.findall(text) for p in phones):
        found.append("your phone number")
    return found


def added_lines(diff):
    """[(path, line)] for every line a unified diff adds."""
    out, path = [], None
    in_header = False
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            in_header, path = True, None
        elif in_header and line.startswith("+++ "):
            path = line[4:].strip().strip('"')
            path = path[2:] if path.startswith("b/") else path
        elif line.startswith("@@"):
            in_header = False
        elif not in_header and line.startswith("+"):
            out.append((path, line[1:]))
    return out


def check_change(names, diff, blob, parent_blob, terms):
    """Problems of one change. blob/parent_blob: path -> text of the new and the old version."""
    bad = []
    for name in names:
        if is_private_path(name):
            bad.append(f"{name}: this file holds personal data or credentials")
        elif name in PROFILE_FILES:
            old = len(PLACEHOLDER_RE.findall(parent_blob(name)))
            if old and len(PLACEHOLDER_RE.findall(blob(name))) < old / 2:
                bad.append(f"{name}: the template has been filled in with your profile")
    for path, line in added_lines(diff):
        bad += [f"{path}: {problem}" for problem in problems_in(line, terms)]
    return list(dict.fromkeys(bad))


DIFF = ("-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--no-renames")


def check_staged(terms):
    names = git("diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=AMT").split("\0")
    bad = check_change([n for n in names if n], git("diff", "--cached", *DIFF),
                       lambda p: git("show", f":{p}"), lambda p: git("show", f"HEAD:{p}", check=False), terms)
    ident = git("var", "GIT_AUTHOR_IDENT", check=False) + git("var", "GIT_COMMITTER_IDENT", check=False)
    if problems_in(ident, terms):
        bad.append("commit author: your private email; use your GitHub noreply address (git config user.email)")
    return bad


def check_commit(sha, terms):
    names = git("diff-tree", "--root", "-r", "-m", "--first-parent", "--no-commit-id", "--name-only", "-z",
                "--no-renames", "--diff-filter=AMT", sha).split("\0")
    bad = check_change([n for n in names if n], git("show", "--format=", "-m", "--first-parent", *DIFF, sha),
                       lambda p: git("show", f"{sha}:{p}"), lambda p: git("show", f"{sha}^:{p}", check=False), terms)
    for problem in problems_in(git("show", "-s", "--format=%an %ae %cn %ce%n%B", sha), terms):
        bad.append(f"commit message or author: {problem}")
    return [f"{sha[:8]} {b}" for b in bad]


def check_push(lines, terms):
    bad = []
    for line in lines:
        parts = line.split()
        if len(parts) != 4 or not parts[1].strip("0"):  # a deleted branch publishes nothing
            continue
        for sha in git("rev-list", parts[1], "--not", "--remotes").split():
            bad += check_commit(sha, terms)
    return bad


def tracked_profile_files():
    return [f for f in git("ls-files", "--", *PROFILE_FILES).splitlines() if f]


def protected():
    return {line[2:] for line in git("ls-files", "-v", "--", *PROFILE_FILES).splitlines() if line.startswith("S ")}


def install():
    git("config", "core.hooksPath", ".githooks")
    git("update-index", "--skip-worktree", "--", *tracked_profile_files())
    print("Protection on: git ignores your edits to the profile files, and commits and pushes are checked.")
    return 0


def status():
    hooks = git("config", "--get", "core.hooksPath", check=False).strip() == ".githooks"
    missing = [f for f in tracked_profile_files() if f not in protected()]
    print("git hooks:", "on" if hooks else "OFF")
    print("profile files kept out of git:", "all" if not missing else "NOT " + ", ".join(missing))
    if not hooks or missing:
        print("Run: python tools/private_data_guard.py --install")
        return 1
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="Stop personal data and credentials from reaching git.")
    group = ap.add_mutually_exclusive_group(required=True)
    for name in ("install", "status", "staged", "push"):
        group.add_argument("--" + name, action="store_true")
    args = ap.parse_args(argv)
    if args.install:
        return install()
    if args.status:
        return status()
    terms = private_terms()
    bad = check_staged(terms) if args.staged else check_push(sys.stdin.read().splitlines(), terms)
    if not bad:
        return 0
    print("Refused: this would publish personal data or credentials.", file=sys.stderr)
    for b in bad[:30]:
        print("  - " + b, file=sys.stderr)
    print("Take it out of the commit. Do not skip this check with --no-verify.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RuntimeError as e:  # cannot check: refuse
        print(f"private_data_guard: {e}", file=sys.stderr)
        sys.exit(1)

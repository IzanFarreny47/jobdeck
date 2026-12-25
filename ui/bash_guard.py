#!/usr/bin/env python3
"""PreToolUse hook for the runs the web UI starts: plain LaTeX compiles and a few job-portal calls.

An allow rule such as `Bash(lualatex -interaction=nonstopmode:*)` matches any arguments, and
`--shell-escape` turns a .tex file into a program. A job posting is untrusted text that Claude
reads, so the flags are checked here. Job-portal CLIs are limited to PORTAL_CALLS per portal and run,
so a search never floods a job board. Reads the hook JSON on stdin; prints a deny decision, or
nothing to let the normal permission rules decide. Anything unexpected is denied.
"""
import json
import os
import re
import sys
import tempfile
from pathlib import Path

COMPILE = re.compile(
    r"(?:lualatex|xelatex) -interaction=nonstopmode(?: -halt-on-error)?(?: -output-directory=build)?"
    r" [A-Za-z0-9][A-Za-z0-9_.\-]*\.tex")
HARMLESS = {"grep", "rg", "which", "where", "type", "echo"}
PORTAL = re.compile(r"bun run \.agents/skills/([a-z0-9][a-z0-9-]*)/cli/src/cli\.ts(?: [^;&|`$<>()\n\r]*)?")
PORTAL_CALLS = 8  # per portal and run, search and detail together
REDIRECT = re.compile(r"\s*(?:2>&1|[12]?>\s*/dev/null)")


def reason_to_deny(command):
    """Why this shell command must not run, or None."""
    if not isinstance(command, str):
        return "Unreadable command"
    for part in re.split(r"[;&|()`\n\r]+", REDIRECT.sub("", command)):
        part = part.strip()
        if not re.search(r"latex\b", part, re.I) or part.split()[0] in HARMLESS:
            continue
        if not COMPILE.fullmatch(part):
            return ("The web UI only allows `lualatex|xelatex -interaction=nonstopmode <file>.tex`, "
                    "run from cv/ or cover_letters/ with no other flags")
    return None


def portal_reason_to_deny(command, run_id, base=None):
    """Why this job-portal call must not run, or None. An allowed call uses up one of the run's slots."""
    if not (re.search(r"\bbun\b", command) and "cli.ts" in command):
        return None
    match = PORTAL.fullmatch(REDIRECT.sub("", command).strip())
    if not match:
        return ("Run one job-portal call per command, exactly as `bun run .agents/skills/<name>/cli/src/cli.ts "
                "<args>`, with no pipes, loops, variables or redirects")
    folder = Path(base or tempfile.gettempdir()) / "jobdeck-portal-calls" / re.sub(r"[^A-Za-z0-9-]", "", str(run_id))
    folder.mkdir(parents=True, exist_ok=True)
    for slot in range(PORTAL_CALLS):
        try:  # creating the file is atomic, so parallel calls never share a slot
            (folder / f"{match[1]}.{slot}").touch(exist_ok=False)
            return None
        except FileExistsError:
            continue
    return (f"This run already made its {PORTAL_CALLS} calls to {match[1]}. Do not retry: continue with the "
            "results you have")


def main():
    try:
        data = json.load(sys.stdin)
        command = data["tool_input"]["command"]
        reason = reason_to_deny(command) or portal_reason_to_deny(
            command, os.environ.get("JOBDECK_RUN_ID") or data.get("session_id") or "unknown")
    except Exception:  # fail closed
        reason = "The web UI could not check this command"
    if reason:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))


if __name__ == "__main__":
    main()

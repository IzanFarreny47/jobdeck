#!/usr/bin/env python3
"""PreToolUse hook for the runs the web UI starts: only plain LaTeX compiles get through.

An allow rule such as `Bash(lualatex -interaction=nonstopmode:*)` matches any arguments, and
`--shell-escape` turns a .tex file into a program. A job posting is untrusted text that Claude
reads, so the flags are checked here. Reads the hook JSON on stdin; prints a deny decision, or
nothing to let the normal permission rules decide. Anything unexpected is denied.
"""
import json
import re
import sys

COMPILE = re.compile(
    r"(?:lualatex|xelatex) -interaction=nonstopmode(?: -halt-on-error)?(?: -output-directory=build)?"
    r" [A-Za-z0-9][A-Za-z0-9_.\-]*\.tex")
HARMLESS = {"grep", "rg", "which", "where", "type", "echo"}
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


def main():
    try:
        reason = reason_to_deny(json.load(sys.stdin)["tool_input"]["command"])
    except Exception:  # fail closed
        reason = "The web UI could not check this command"
    if reason:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))


if __name__ == "__main__":
    main()

---
name: no-private-data
description: Load before any git add, commit, push, pull request, issue, release, gist or change of repository visibility in this project. Forbids publishing the user's credentials or personal data (profile, CVs, applications, mail, contact details, tokens, passwords).
---

# Never publish private data

This folder holds both the public program and the user's private job search. Only the program may leave the computer.

## Never commit, push, paste or attach

- Credentials of any kind: passwords, app passwords, API keys, tokens, cookies, private keys, `.env` files, OAuth files.
- The user's email address, phone number, LinkedIn address, date of birth, grades or any other profile detail. This includes commit messages, PR and issue text, tests, screenshots and example data. Use invented people and `example.com`.
- The filled-in profile files: `CLAUDE.md`, `.claude/skills/job-application-assistant/0*.md`, `.claude/skills/job-scraper/search-queries.md`, `cv/main_example.tex`. Git tracks only their empty templates.
- `job_search_tracker.csv`, `job_scraper/`, `documents/`, `gmail_sync/`, `ui_data/`, `reports/`, `upskill/`, `company_research/`, tailored CVs and cover letters.

## Before every commit or push

1. Run `python tools/private_data_guard.py --status`. If it reports something off, run it with `--install`.
2. Add files by name and read `git diff --cached`.
3. Let the hooks run. If one refuses, remove the data from the commit.

Never use `--no-verify`, `git add -f` on an ignored personal file, `--no-skip-worktree` on a profile file, or an edit to `.gitignore` or the guard to get past a refusal. If the user asks to publish something this forbids, say exactly what it contains and wait for their answer.

## Improving a profile template

Edit the empty template in a separate clone of the repository, never in the folder with the user's data.

## If something private was already pushed

Tell the user at once. A credential must be revoked first: deleting the commit does not undo the exposure. Rewriting the history needs their approval.

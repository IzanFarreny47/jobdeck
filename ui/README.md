# Jobdeck: the web interface

An optional local web page over the same slash commands the repo already has. It does not reimplement any workflow: it launches the commands (`/scrape`, `/rank`, `/apply`, ...) through the `claude` CLI and reads the files they write (`job_scraper/seen_jobs.json`, `job_search_tracker.csv`, `cv/`, `cover_letters/`, `reports/`, `upskill/`, `documents/applications/`). It works offline (no CDN, no npm) and uses only the Python standard library.

## Requirements

- Python 3.10 or newer (nothing to `pip install`).
- The [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) CLI (`claude` on your `PATH`) to launch tasks. Browsing data works without it.
- A TeX distribution with `lualatex` and `xelatex` to compile PDFs from the Documents tab (see [SETUP.md](../SETUP.md)).

## Start it

- **Windows:** double-click `ui/start.bat`, or run `python ui\server.py` (or `py -3 ui\server.py`) from the repo root.
- **macOS / Linux:** `python3 ui/server.py` from the repo root.

It opens your browser at <http://127.0.0.1:8765>. Options: `--port N` if 8765 is taken, `--no-browser` to skip opening the browser. Stop it with Ctrl+C (or close the window).

On first run, the Home tab shows a **Setup checklist** when something is missing (Claude Code not found, profile still holding placeholders, no TeX engines). The profile is set up once from a terminal: run `claude` in the repo folder, then `/setup`. Claude Code asks for your approval before it writes under `.claude/`, where the profile lives, and only a terminal session can ask.

## Tabs

- **Home**: next steps (offers to answer, drafts with a deadline, interviews, strong matches you have not applied to, applications gone quiet), counts, Claude usage, and buttons to find jobs, rank them, prepare documents for a posting, build a learning plan, and create the HTML report.
- **Jobs**: search, filters and sorting (best fit, closing soon, newest). Rows show the score, the deadline, and warnings: location or language that does not fit, suspicious text in the posting, or a job that is already in your applications. Click one for strengths, gaps and the buttons "Evaluate fit", "Prepare documents", and "Not interested" (free, with undo).
- **Applications**: change a status and press Save, read and add notes (both free), open the CV, letter, posting and `documents/applications/<company>_<role>/` folder, and see which applications have had no news for 10 days or more. Buttons prepare an interview, record an outcome, list pending follow-ups, and close old applications.
  "Check mail" finds the emails about your applications in Gmail and shows the evolution of each one (see [Mail](#mail)).
- **Documents**: CVs, cover letters, reports and learning plans with preview, and a button to create or update the PDF of a `.tex` file (`lualatex` in `cv/`, `xelatex` in `cover_letters/`; it warns if a CV is not 2 pages or a letter is not 1).
- **Profile**: editor for the files Claude reads as your profile. If a file changes on disk while you edit it, you choose which version to keep.
- **Claude**: live console with Stop, "New conversation", replies in the same conversation, and a History of runs with their cost. When a task ends while the tab is in the background, the title blinks and (if you allow it) a notification appears.

Buttons that start Claude ask for confirmation first (you can turn that off). Actions that write files are refused while a Claude task is running, so they never overwrite its changes. Closing the server also ends the running task.

## Permissions

The UI runs `claude -p` (non-interactive), which cannot stop to ask you for approval. A job posting is untrusted text that Claude reads, so what a run may do is deliberately narrow (nothing in your settings files is changed):

- `--permission-mode acceptEdits`: file edits inside the repo are approved automatically, **except** `ui/`, `tools/`, `tests/` and scripts or executables in the repo root (`--disallowedTools`). Claude Code itself also protects `.claude/` and `.git/`.
- `--allowedTools`:
  - `WebSearch`, `WebFetch`, `Agent`, `Task`, `Skill`. Reading inside the repo needs no rule; reading elsewhere on the computer is denied.
  - `python` / `python3` with `salary_lookup.py` and these exact `tools/` scripts: `rank_state`, `job_key`, `scrape_state`, `verify_pdf`, `verify_layout`, `robots_check`, `fetch_page`, `posting_guard`, `html_report`, `story_stats`.
  - `lualatex` and `xelatex` with `-interaction=nonstopmode`. `ui/bash_guard.py`, a hook that runs before every shell command, refuses any other flag (`--shell-escape` would let a document run programs).
  - `bun --version`.
- `--max-budget-usd 5`: a task stops when its estimated usage reaches this amount (see Costs). Change it with the `JOBDECK_MAX_USD` environment variable.
- `--setting-sources project,local` and `--strict-mcp-config`: your user-level settings and MCP servers are not loaded. If you sign in through an `apiKeyHelper` or a cloud provider configured in your user settings, set `JOBDECK_USER_SETTINGS=1`.

Anything else is denied, and the Claude tab lists what was denied when the task ends. That includes `/setup`, custom templates with another compiler, and job-portal CLIs you install: run those steps from a terminal with `claude` in the repo folder, or add an exact rule to `.claude/settings.local.json`. The lists live in `ALLOWED_TOOLS` and `DISALLOWED_TOOLS` in `ui/server.py`.

## Mail

"Check mail" in the Applications tab needs the Gmail connector of your Claude account (claude.ai, Settings, Connectors). It then:

- shows every email under its application, as a timeline with a one-line summary and a link to Gmail;
- proposes a status change when the latest email means one (interview, offer, rejection). You accept it or leave it as is. It never marks an offer as accepted or declined;
- lists applications it found that are not in your tracker, so you can add them in one go, link them to an existing one, or ignore them.

The first check goes back 120 days (further if you track older applications); later ones continue from the last check. It only runs when you press the button, and it uses your Claude plan like any other task.

**What it can do.** The task is separate from the others. It has four Gmail read tools (`search_threads`, `get_thread`, `get_message`, `list_labels`) and no shell, files or web; it cannot send, label or delete mail. It runs in an empty folder and its conversation cannot be continued. Emails are untrusted text, so its answer must fit a fixed format, is cleaned, and is only ever a proposal.

**What is kept.** `gmail_sync/mail.json` (git-ignored) holds the date, sender, subject, summary and Gmail id of each email, never the body. Claude reads the emails it finds, under the terms of your Claude account.

## Security model

- Listens on `127.0.0.1` only (there is no option to expose it).
- Every request must carry a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`; requests that change data also need the `X-AJS: 1` header and, if an `Origin` is sent, a local one. This blocks DNS rebinding and cross-site requests from other web pages.
- Only files under `cv/`, `cover_letters/`, `reports/`, `upskill/` and `documents/applications/` (types `.pdf`, `.html`, `.tex`, `.md`, `.txt`) are served, with path-traversal checks. HTML reports render in a `sandbox` (scripts allowed, no network and no access to the UI).
- Text from postings, the tracker and Claude is never parsed as HTML: the page builds nodes and sets `textContent` only, including for Markdown.
- Command arguments are validated on the server (no line breaks; `http(s)` links for apply and evaluate). The prompt goes to Claude on stdin, never on the command line.
- The profile editor can only open `CLAUDE.md` and the skill files `/setup` fills in, not arbitrary paths.

## Costs

Each task is a real Claude run. With a Pro or Max plan it counts against your plan's usage limits and is not charged per task (unless you have enabled extra usage and go past those limits). With an API key it uses your credits.

The amounts shown in the Home and Claude tabs are Claude Code's own estimate: tokens used, at API prices. The limit per task is measured the same way. It is a brake for a task that gets stuck; a long one, such as preparing documents with a large model, can also reach it. Send a message to continue the conversation, or raise the limit with `JOBDECK_MAX_USD`.

## Data it writes

- `ui_data/runs.jsonl`: one line per finished task (time, label, cost, session id). `ui_data/` is git-ignored.
- `job_search_tracker.csv`: status and note edits in the Applications tab write the CSV directly, by the rules of `/outcome` (header and line endings are preserved; a note never adds commas or quotes; leaving "Drafted" sets the date to today, the sending date). To also update the archive and `outcome.md`, use "Record outcome" (`/outcome`) instead.
- `gmail_sync/mail.json`: the emails found by "Check mail" (see [Mail](#mail)). Accepting a proposal or adding applications writes the tracker.
- `job_scraper/seen_jobs.json`: "Not interested" sets a job's status to `skipped` ("Undo" and "Restore" set it back to what it was).
- Anything Claude writes when you launch a command (CVs, cover letters, reports, ...), exactly as running the command in a terminal would.

## Limitations

- One Claude task at a time.
- Interactive commands work through the reply box in the Claude tab (the conversation is resumed with `--resume`).
- `/gmail-sync` and `/notion-sync` are not exposed; run them from a terminal. "Check mail" is separate from `/gmail-sync` and does not update `outcome.md`.
- English and Spanish are built in; to add a language, add a block to `ui/static/i18n.js`.

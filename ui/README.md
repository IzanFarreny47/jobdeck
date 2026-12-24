# Local web UI for AI Job Search

An optional local web page over the same slash commands the repo already has. It does not reimplement any workflow: it launches the commands (`/scrape`, `/rank`, `/apply`, ...) through the `claude` CLI and reads the files they write (`job_scraper/seen_jobs.json`, `job_search_tracker.csv`, `cv/`, `cover_letters/`, `reports/`, `documents/applications/`). It works offline (no CDN, no npm) and uses only the Python standard library.

## Requirements

- Python 3.10 or newer (nothing to `pip install`).
- The [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) CLI (`claude` on your `PATH`) to launch tasks. Browsing data works without it.
- A TeX distribution with `lualatex` and `xelatex` to compile PDFs from the Documents tab (see [SETUP.md](../SETUP.md)).

## Start it

- **Windows:** double-click `ui/start.bat`, or run `python ui\server.py` (or `py -3 ui\server.py`) from the repo root.
- **macOS / Linux:** `python3 ui/server.py` from the repo root.

It opens your browser at <http://127.0.0.1:8765>. Options: `--port N` if 8765 is taken, `--no-browser` to skip opening the browser. Stop it with Ctrl+C (or close the window).

On first run, the Home tab shows a **Setup checklist** when something is missing (Claude Code not found, profile still holding placeholders, no TeX engines). "Start setup" runs `/setup`; answer Claude's questions in the Claude tab.

## Tabs

- **Home**: counts, total Claude spend, a "How to start" guide, and buttons to find jobs (optional focus, "Check portals"), rank them (`--all`, `--limit`, `--top`), apply to a posting, build a learning plan, and generate the HTML report.
- **Jobs**: filterable table (skipped and expired are hidden by default). Click a row for strengths, gaps and the buttons "Evaluate fit", "Apply", and "Not interested" / "Restore" (these last two do not use Claude).
- **Applications**: change each application's status from the dropdown and add notes (no Claude involved). Links to the CV and cover letter, "Folder" to browse `documents/applications/<company>_<role>/`, and buttons to prepare an interview, record an outcome, list pending follow-ups, and close old applications.
- **Documents**: CVs, cover letters and reports with preview, and a "Compile" button for `.tex` files (`lualatex` in `cv/`, `xelatex` in `cover_letters/`; it warns if a CV is not 2 pages or a letter is not 1).
- **Profile**: editor for the files Claude reads as your profile. If a file changes on disk while you edit it (for example, Claude edited it), saving is refused and you are offered a reload.
- **Claude**: live console of what Claude is doing, with Stop, "New conversation", replies in the same conversation, and a History of runs with their cost. When a task ends while the tab is in the background, the title blinks and (if you allow it) a notification appears.

Actions that write files (skipping jobs, editing applications, compiling) are refused while a Claude task is running, so they never overwrite its changes.

## Permissions

The UI runs `claude -p` (non-interactive), which cannot stop to ask you for approval. So each run adds these allowances on top of whatever `.claude/settings.json` grants (nothing in your settings files is changed):

- `--permission-mode acceptEdits`: file edits inside the repo are approved automatically.
- `--allowedTools`:
  - `Read`, `Glob`, `Grep`
  - `WebSearch`, `WebFetch`
  - `Agent`, `Task`, `Skill`
  - `Bash(python tools/*)`, `Bash(python3 tools/*)`
  - `Bash(lualatex:*)`, `Bash(xelatex:*)`
  - `Bash(cd cv && lualatex:*)`, `Bash(cd cover_letters && xelatex:*)`

Anything else is denied, and the Claude tab lists what was denied when the task ends. Run that step yourself from a terminal with `claude` in the repo folder, or add the permission to `.claude/settings.local.json`. The same list is shown in the Claude tab under "What can Claude do from here?". It lives in `ALLOWED_TOOLS` in `ui/server.py`.

## Security model

- Listens on `127.0.0.1` only (there is no option to expose it).
- Every request must carry a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`; requests that change data also need the `X-AJS: 1` header and, if an `Origin` is sent, a local one. This blocks DNS rebinding and cross-site requests from other web pages.
- Only files under `cv/`, `cover_letters/`, `reports/` and `documents/applications/` (types `.pdf`, `.html`, `.tex`, `.md`, `.txt`) are served, with path-traversal checks. HTML reports render in a `sandbox` (scripts allowed, no access to the UI).
- Text from postings, the tracker and Claude is never rendered as HTML: the page uses `textContent` only.
- Command arguments are validated on the server (no line breaks; `http(s)` links for apply and evaluate). The prompt goes to Claude on stdin, never on the command line.
- The profile editor can only open `CLAUDE.md` and the skill files `/setup` fills in, not arbitrary paths.

## Costs

Each task is a real Claude run and uses your Claude plan or API credits. The History in the Claude tab (and the Home tab) shows the cost of each finished run and the total.

## Data it writes

- `ui_data/runs.jsonl`: one line per finished task (time, label, cost, session id). `ui_data/` is git-ignored.
- `job_search_tracker.csv`: status and note edits in the Applications tab write the CSV directly (header, quoting and line endings are preserved). To also update the archive and `outcome.md`, use "Record outcome" (`/outcome`) instead.
- `job_scraper/seen_jobs.json`: "Not interested" sets a job's status to `skipped` ("Restore" sets it back to `new`).
- Anything Claude writes when you launch a command (CVs, cover letters, reports, ...), exactly as running the command in a terminal would.

## Limitations

- One Claude task at a time.
- Interactive commands work through the reply box in the Claude tab (the conversation is resumed with `--resume`).
- `/gmail-sync` and `/notion-sync` are not exposed; run them from a terminal.
- English and Spanish are built in; to add a language, add a block to `ui/static/i18n.js`.

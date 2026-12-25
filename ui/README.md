# Jobdeck: the web interface

An optional local web page over the same slash commands the repo already has. It does not reimplement any workflow: it launches the commands (`/scrape`, `/rank`, `/apply`, ...) through the `claude` CLI and reads the files they write (`job_scraper/seen_jobs.json`, `job_search_tracker.csv`, `cv/`, `cover_letters/`, `reports/`, `upskill/`, `documents/applications/`). It works offline (no CDN, no npm) and uses only the Python standard library.

## Requirements

- Python 3.10 or newer (nothing to `pip install`).
- The [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) CLI (`claude` on your `PATH`) to launch tasks. Browsing data works without it.
- A TeX distribution with `lualatex` and `xelatex` to compile PDFs from the Documents tab (see [SETUP.md](../SETUP.md)).

## Start it

- **Windows:** double-click `ui/start.bat` (no console window; Jobdeck ends about 10 seconds after you close its last tab, or when the Claude task in progress finishes), or run `python ui\server.py` (or `py -3 ui\server.py`) from the repo root.
- **macOS / Linux:** `python3 ui/server.py` from the repo root.

It opens your browser at <http://127.0.0.1:8765>. Options: `--port N` if 8765 is taken, `--no-browser` to skip opening the browser. From a terminal, stop it with Ctrl+C (or close the window); add `--close-with-tab` to make it end with the last tab. If Jobdeck is already running, starting it again opens another tab.

On first run, the Home tab shows a **Setup checklist** when something is missing (Claude Code not found, profile still holding placeholders, no TeX engines). The profile is set up once from a terminal: run `claude` in the repo folder, then `/setup`. Claude Code asks for your approval before it writes under `.claude/`, where the profile lives, and only a terminal session can ask.

## Tabs

- **Home**: the best job you have not decided on yet, what to do next (mail to review, offers to answer, drafts with a deadline, interviews, strong matches, applications gone quiet), how many jobs and applications are at each step, and the tasks Claude can do. Less frequent ones (learning plan, report, portal check) are under "More tools".
- **Jobs**: views "To decide", "All" and "Dismissed", with search, sorting and filters. Each job shows its score and a word for the fit; a dashed box means it is not scored yet and only has a quick guess. Chips warn about a location or language that does not fit, suspicious text in the posting, or a job already in your applications. Click one for strengths, gaps and the buttons "Apply", "Open posting" and "Not interested" (free, with undo; the next job opens in its place). Keyboard: arrows move, X dismisses, O opens the posting, Esc closes. No key starts Claude.
  "Apply" lets you pick one of your own PDFs from `documents/cv/` and, if you want, ask Claude for a letter. It saves the application as a draft, copies the path of the CV and opens the posting: Jobdeck never sends anything to a company, you fill in the form. Without a letter it does not use Claude. "More" has the full workflow (tailored CV and letter).
- **Applications**: one column per stage. Change a status and press Save, add notes, or press "Close application" and say how it ended (all free); the rest (files, posting, interview, outcome) is under "More" in each card. Applications with no news for 10 days or more are marked. "More" at the bottom drafts follow-ups and reviews old applications.
- **Mail**: "Check mail" finds the emails about your applications in Gmail (see [Mail](#mail)). Add the applications it found, close or ignore them, and accept the status changes it proposes. The menu shows how many are waiting.
- **Documents**: CVs (including your base CV, once `/setup` has filled it in), cover letters, reports, learning plans and the originals you put in `documents/`. Click one to preview it. "Create PDF" compiles a `.tex` file (`lualatex` in `cv/`, `xelatex` in `cover_letters/`; it warns if a CV is not 2 pages or a letter is not 1).
- **Profile**: editor for the files Claude reads as your profile. If a file changes on disk while you edit it, you choose which version to keep.
- **Claude**: live console with Stop, "New conversation", replies in the same conversation, and a History of runs with their cost. A job search clears the previous conversation from the screen; you can still continue it from History.

Finding jobs, scoring, checking mail and the report leave you on the tab you are in; the other tasks open the Claude tab, because Claude may ask you something. While a task runs, the sidebar shows it on every tab, with Stop. When it ends you get a message with a link to the result, and a notification if you allow it.

The sidebar also switches the language and the theme (system, light or dark).

Buttons that start Claude ask for confirmation first (you can turn that off, and on again in the Claude tab); they all carry a small star. Actions that write files are refused while a Claude task is running, so they never overwrite its changes. Closing the server also ends the running task.

## Permissions

The UI runs `claude -p` (non-interactive), which cannot stop to ask you for approval. A job posting is untrusted text that Claude reads, so what a run may do is deliberately narrow (nothing in your settings files is changed):

- `--permission-mode acceptEdits`: file edits inside the repo are approved automatically, **except** `ui/`, `tools/`, `tests/`, `.agents/`, any `bunfig.toml` and scripts or executables in the repo root (`--disallowedTools`). Claude Code itself also protects `.claude/` and `.git/`.
- `--allowedTools`:
  - `WebSearch`, `WebFetch`, `Agent`, `Task`, `Skill`. Reading inside the repo needs no rule; reading elsewhere on the computer is denied.
  - `python` / `python3` with `salary_lookup.py` and these exact `tools/` scripts: `rank_state`, `job_key`, `scrape_state`, `verify_pdf`, `verify_layout`, `robots_check`, `fetch_page`, `posting_guard`, `html_report`, `story_stats`.
  - `lualatex` and `xelatex` with `-interaction=nonstopmode`. `ui/bash_guard.py`, a hook that runs before every shell command, refuses any other flag (`--shell-escape` would let a document run programs).
  - `bun --version`, and the CLI of each job portal you installed in `.agents/skills/` whose `SKILL.md` does not say `enabled: false`. `ui/bash_guard.py` allows at most 8 calls per portal in each task, searches and details together.
- `--max-budget-usd 5`: a task stops when its estimated usage reaches this amount (see Costs). Change it with the `JOBDECK_MAX_USD` environment variable.
- `--setting-sources project,local` and `--strict-mcp-config`: your user-level settings and MCP servers are not loaded. If you sign in through an `apiKeyHelper` or a cloud provider configured in your user settings, set `JOBDECK_USER_SETTINGS=1`.

Anything else is denied, and the Claude tab lists what was denied when the task ends (folded, because Claude is told how to write the allowed commands and normally retries). That includes `/setup`, and custom templates with another compiler: run those steps from a terminal with `claude` in the repo folder, or add an exact rule to `.claude/settings.local.json`. The lists live in `ALLOWED_TOOLS` and `DISALLOWED_TOOLS` in `ui/server.py`.

## Mail

"Check mail" in the Mail tab needs the Gmail connector of your Claude account (claude.ai, Settings, Connectors). It then:

- shows every email under its application, as a timeline with a one-line summary and a link to Gmail;
- proposes a status change when the latest email means one (interview, offer, rejection). You accept it or leave it as is. It never marks an offer as accepted or declined;
- lists applications it found that are not in your tracker, so you can add them in one go, link them to an existing one, or ignore them.

The first check goes back 120 days (further if you track older applications); later ones continue from the last check. It only runs when you press the button, and it uses your Claude plan like any other task.

**What it can do.** The task is separate from the others. It has four Gmail read tools (`search_threads`, `get_thread`, `get_message`, `list_labels`) and no shell, files or web; it cannot send, label or delete mail. It runs in an empty folder and its conversation cannot be continued. Emails are untrusted text, so its answer must fit a fixed format, is cleaned, and is only ever a proposal.

**What is kept.** `gmail_sync/mail.json` (git-ignored) holds the date, sender, subject, summary and Gmail id of each email, never the body. Claude reads the emails it finds, under the terms of your Claude account.

## Security model

- Listens on `127.0.0.1` only (there is no option to expose it).
- Every request must carry a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`; requests that change data also need the `X-AJS: 1` header and, if an `Origin` is sent, a local one. This blocks DNS rebinding and cross-site requests from other web pages.
- Only files under `cv/`, `cover_letters/`, `reports/`, `upskill/` and the `applications`, `cv`, `linkedin`, `diplomas`, `references` and `projects` folders of `documents/` (types `.pdf`, `.html`, `.tex`, `.md`, `.txt`) are served, with path-traversal checks. HTML reports render in a `sandbox` (scripts allowed, no network and no access to the UI).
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

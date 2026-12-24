"use strict";
// All untrusted text (postings, tracker notes, Claude output) is rendered with textContent only.
// i18n.js (loaded first) provides t(id, vars), getLang() and setLang().

const TABS = ["home", "jobs", "applications", "documents", "profile", "claude"];
const data = { overview: null, jobs: [], apps: [], docs: [], runs: { runs: [], total_cost_usd: 0 }, health: null };
const BUCKETS = ["Drafted", "Active", "Interview", "Offer", "Hired", "Rejected/Closed"];
const BUCKET_CLASS = { Drafted: "", Active: "b-blue", Interview: "b-teal", Offer: "b-green", Hired: "b-green", "Rejected/Closed": "b-red" };
const STATUSES = ["drafted", "applied", "interview", "offer", "hired", "rejected", "no_response", "offer_declined", "withdrawn"];
const JOB_STATUSES = ["new", "skipped", "ranked", "expired", "unreachable"];
const DOCS_URL = "https://docs.claude.com/en/docs/claude-code/overview";

const bucketLabel = (b) => t("bucket." + b);
const statusLabel = (s) => (STATUSES.includes(s) ? t("status." + s) : s);
const jobStatusLabel = (s) => (JOB_STATUSES.includes(s) ? t("jobstatus." + s) : s);

// ---------------------------------------------------------------- helpers
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  // Element.append does not flatten arrays (it would print "[object HTMLElement]"), so flatten here.
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const $ = (id) => document.getElementById(id);
const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); return n; };
const isHttp = (u) => typeof u === "string" && /^https?:\/\/\S+$/i.test(u);
// Collapse whitespace and drop control characters (tracker text goes into a Claude prompt).
const cleanText = (t0) => String(t0 || "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
const fmtDate = (s) => (s ? String(s).slice(0, 10) : "");
const fileUrl = (path) => "/files/" + path.split("/").map(encodeURIComponent).join("/");

function extLink(url, text, cls) {
  if (!isHttp(url)) return null;
  return el("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: cls || "btn small", text });
}
function fileLink(path, text) {
  return el("a", { href: fileUrl(path), target: "_blank", rel: "noopener noreferrer", class: "btn small", text });
}
// Rows that react to clicks must also work from the keyboard.
function clickableRow(cls, onActivate, cells, title) {
  return el("tr", {
    class: cls, tabindex: "0", title: title || null, onclick: onActivate,
    onkeydown: (e) => { if (e.key === "Enter") onActivate(e); },
  }, cells);
}

let toastTimer = null;
function toast(msg, kind, action) {
  const box = clear($("toast"));
  box.append(document.createTextNode(msg));
  if (action) box.append(" ", el("button", { class: "small", text: action.text, onclick: action.onclick }));
  box.className = "toast" + (kind === true ? " error" : kind === "warn" ? " warn" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add("hidden"), action ? 12000 : 4000);
}

function closeModal() { const m = $("modal"); if (m) m.remove(); }
function openModal(title, body, wide) {
  closeModal();
  const m = el("div", { class: "modal", id: "modal", role: "dialog", "aria-modal": "true", "aria-label": title,
    onclick: (e) => { if (e.target === m) closeModal(); } },
    el("div", { class: "modal-box" + (wide ? " wide" : "") },
      el("div", { class: "modal-head" }, el("h3", { text: title }), el("button", { class: "small", text: t("common.close"), onclick: closeModal })),
      body));
  document.body.append(m);
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (method !== "GET") {
    opts.headers["X-AJS"] = "1";
    opts.headers["Content-Type"] = "application/json";
    if (body !== undefined) opts.body = JSON.stringify(body);
  }
  const r = await fetch(url, opts);
  let payload = null;
  try { payload = await r.json(); } catch (e) { /* no body */ }
  if (!r.ok) {
    const err = new Error((payload && payload.detail) || "HTTP " + r.status);
    err.status = r.status;
    err.code = (payload && payload.code) || null;
    throw err;
  }
  return payload;
}
// Translated message for a server error code, falling back to the server's English detail.
function errMsg(e) {
  if (e && e.code && hasMessage("err." + e.code)) return t("err." + e.code);
  return (e && e.message) || t("err.unknown");
}

function scoreBadge(score) {
  if (score === undefined || score === null || score === "") return el("span", { class: "muted", text: "—" });
  const n = Number(score);
  const cls = n >= 75 ? "b-green" : n >= 60 ? "b-teal" : n >= 45 ? "b-amber" : "";
  return el("span", { class: "badge " + cls, text: String(score) });
}
function bucketBadge(b) {
  return el("span", { class: "badge " + (BUCKET_CLASS[b] || ""), text: BUCKETS.includes(b) ? bucketLabel(b) : b });
}
function table(headers, rows) {
  return el("div", { class: "table-wrap" },
    el("table", {}, el("thead", {}, el("tr", {}, headers.map((h) => el("th", { text: h })))), el("tbody", {}, rows)));
}

// ---------------------------------------------------------------- routing
function currentTab() {
  const h = location.hash.replace("#", "");
  return TABS.includes(h) ? h : "home";
}
function showTab() {
  const tab = currentTab();
  for (const name of TABS) $("tab-" + name).classList.toggle("hidden", name !== tab);
  document.querySelectorAll("#nav a").forEach((a) => {
    const on = a.dataset.tab === tab;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (tab === "claude") scrollLog();
}
window.addEventListener("hashchange", showTab);

// ---------------------------------------------------------------- data
async function refreshData() {
  try {
    const [overview, jobs, apps, docs, runs, health] = await Promise.all([
      api("GET", "/api/overview"), api("GET", "/api/jobs"), api("GET", "/api/applications"), api("GET", "/api/documents"),
      api("GET", "/api/runs").catch(() => ({ runs: [], total_cost_usd: 0 })),
      api("GET", "/api/health").catch(() => null),
    ]);
    Object.assign(data, { overview, jobs, apps, docs, runs, health });
  } catch (e) {
    toast(t("err.load", { msg: errMsg(e) }), true);
    return;
  }
  $("profile-name").textContent = data.overview.profile_name || "";
  renderHome(); renderJobs(); renderApplications(); renderDocuments(); renderHistory(); renderPermissions();
}

// ---------------------------------------------------------------- Home
const homeState = { url: "", focus: "", all: false, limit: "", top: "" };

function rankArgs() {
  const parts = [];
  if (homeState.all) parts.push("--all");
  for (const [key, flag, max] of [["limit", "--limit", 100], ["top", "--top", 50]]) {
    const raw = String(homeState[key]).trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) { toast(t("home.rank_int", { flag, max }), true); return null; }
    parts.push(`${flag} ${n}`);
  }
  return parts.join(" ");
}

async function startSetup() {
  if (await startRun("setup", "")) showHint("console.setup_hint");
}

function setupChecklist() {
  const h = data.health;
  if (!h) return null;
  const items = [];
  if (!h.claude) {
    items.push(el("li", {},
      el("span", { text: t("setup.claude") + " " }),
      el("a", { href: DOCS_URL, target: "_blank", rel: "noopener noreferrer", text: DOCS_URL })));
  }
  if (!h.profile_configured) {
    items.push(el("li", {},
      el("p", { text: t("setup.profile") }),
      el("button", { class: "primary small", text: t("setup.start"), disabled: !h.claude, onclick: startSetup })));
  }
  if (!h.lualatex || !h.xelatex) {
    const missing = [!h.lualatex ? "lualatex" : null, !h.xelatex ? "xelatex" : null].filter(Boolean).join(", ");
    items.push(el("li", { text: t("setup.latex", { missing }) }));
  }
  if (!items.length) return null;
  return el("div", { class: "card setup" }, el("strong", { text: t("setup.title") }), el("ul", {}, items));
}

function renderHome() {
  const root = clear($("tab-home"));
  const o = data.overview;
  const ranked = Object.values(o.jobs.by_verdict).reduce((a, b) => a + b, 0);
  const buckets = o.applications.by_bucket;
  const cards = [
    [t("home.card_jobs"), o.jobs.total],
    [t("home.card_ranked"), ranked],
    [t("home.card_apps"), o.applications.total],
    [t("home.card_docs"), o.documents.cvs + o.documents.cover_letters],
  ];
  const bucketLine = BUCKETS.filter((b) => buckets[b]).map((b) => `${bucketLabel(b)}: ${buckets[b]}`).join(" · ");
  const spent = Number((data.runs && data.runs.total_cost_usd) || 0);
  root.append(el("h2", { text: t("nav.home") }),
    setupChecklist(),
    el("div", { class: "cards" }, cards.map(([label, n]) =>
      el("div", { class: "card" }, el("div", { class: "num", text: String(n) }), el("div", { class: "label", text: label })))),
    el("p", { class: "muted", text: bucketLine ? t("home.by_status", { line: bucketLine }) : t("home.no_apps") }),
    el("p", { class: "muted", text: t("home.spent", { amount: spent.toFixed(2) }) }),
    el("div", { class: "card howto" },
      el("strong", { text: t("home.howto") }),
      el("ol", {},
        el("li", { text: t("home.howto1") }),
        el("li", { text: t("home.howto2") }),
        el("li", { text: t("home.howto3") }))),
    el("h3", { text: t("home.quick") }));

  const urlInput = el("input", { type: "url", "aria-label": t("home.url_ph"), placeholder: t("home.url_ph"), value: homeState.url,
    oninput: (e) => { homeState.url = e.target.value; } });
  const focusInput = el("input", { type: "text", maxlength: "80", value: homeState.focus, "aria-label": t("home.focus_ph"),
    placeholder: t("home.focus_ph"), oninput: (e) => { homeState.focus = e.target.value; } });
  const allCb = el("input", { type: "checkbox", onchange: (e) => { homeState.all = e.target.checked; } });
  allCb.checked = homeState.all;
  const limitInput = el("input", { type: "number", min: "1", max: "100", value: homeState.limit, class: "num-input",
    oninput: (e) => { homeState.limit = e.target.value; } });
  const topInput = el("input", { type: "number", min: "1", max: "50", value: homeState.top, class: "num-input",
    oninput: (e) => { homeState.top = e.target.value; } });
  const action = (title, desc, btn) => el("div", { class: "action" }, el("strong", { text: title }), btn, el("p", { text: desc }));
  const note = " " + t("home.note");
  root.append(el("div", { class: "actions" },
    action(t("home.scrape"), t("home.scrape_d") + note,
      el("div", {}, focusInput,
        el("button", { class: "primary", text: t("home.scrape"), onclick: () => {
          const f = cleanText(homeState.focus);
          if (f && !/^[\p{L}\p{N} +#-]{1,80}$/u.test(f)) { toast(t("home.focus_bad"), true); return; }
          startRun("scrape", f);
        } }), " ",
        el("button", { class: "small", text: t("home.health"), onclick: () => startRun("scrape", "health") }))),
    action(t("home.rank"), t("home.rank_d") + note,
      el("div", {},
        el("label", { class: "opt" }, allCb, " " + t("home.rank_all")),
        el("label", { class: "opt" }, t("home.rank_limit") + " ", limitInput),
        el("label", { class: "opt" }, t("home.rank_top") + " ", topInput),
        el("button", { class: "primary", text: t("home.rank"), onclick: () => {
          const a = rankArgs();
          if (a !== null) startRun("rank", a);
        } }))),
    action(t("home.apply"), t("home.apply_d") + note,
      el("div", {}, urlInput, el("button", {
        class: "primary", text: t("home.apply_btn"),
        onclick: () => {
          const u = urlInput.value.trim();
          if (!u) { toast(t("home.url_empty"), true); return; }
          if (!isHttp(u)) { toast(t("home.url_bad"), true); return; }
          startRun("apply", u);
        },
      }))),
    action(t("home.upskill"), t("home.upskill_d") + note,
      el("div", {}, el("button", { class: "primary", text: t("home.upskill"), onclick: () => startRun("upskill", "") }))),
    action(t("home.report"), t("home.report_d") + note,
      el("div", {}, el("button", { class: "primary", text: t("home.report"), onclick: () => startRun("html-report", "") })))));
}

// ---------------------------------------------------------------- Jobs
const jobFilters = { q: "", status: "", verdict: "", onlyRanked: false, hideDone: true };
let selectedJob = null;

function renderJobs() {
  const root = clear($("tab-jobs"));
  root.append(el("h2", { text: t("nav.jobs") }));
  if (!data.jobs.length) {
    root.append(el("div", { class: "empty", text: t("jobs.empty") }));
    return;
  }
  const statuses = [...new Set(data.jobs.map((j) => j.status).filter(Boolean))];
  const verdicts = [...new Set(data.jobs.map((j) => j.rank_verdict).filter(Boolean))];
  const opt = (v, text) => el("option", { value: v, text });
  const rerender = () => renderJobRows();
  const search = el("input", { type: "search", "aria-label": t("jobs.search"), placeholder: t("jobs.search"), value: jobFilters.q,
    oninput: (e) => { jobFilters.q = e.target.value; rerender(); } });
  const st = el("select", { "aria-label": t("jobs.all_status"), onchange: (e) => { jobFilters.status = e.target.value; rerender(); } },
    opt("", t("jobs.all_status")), statuses.map((s) => opt(s, jobStatusLabel(s))));
  st.value = jobFilters.status;
  const vd = el("select", { "aria-label": t("jobs.all_verdicts"), onchange: (e) => { jobFilters.verdict = e.target.value; rerender(); } },
    opt("", t("jobs.all_verdicts")), verdicts.map((v) => opt(v, v)));
  vd.value = jobFilters.verdict;
  const cb = el("input", { type: "checkbox", onchange: (e) => { jobFilters.onlyRanked = e.target.checked; rerender(); } });
  cb.checked = jobFilters.onlyRanked;
  const hd = el("input", { type: "checkbox", onchange: (e) => { jobFilters.hideDone = e.target.checked; rerender(); } });
  hd.checked = jobFilters.hideDone;
  root.append(el("div", { class: "filters" }, search, st, vd, el("label", {}, cb, " " + t("jobs.only_ranked")),
    el("label", {}, hd, " " + t("jobs.hide_done"))));
  root.append(el("div", { class: "split" }, el("div", { class: "main", id: "jobs-main" }), el("div", { id: "job-detail" })));
  renderJobRows();
  renderJobDetail();
}

function filteredJobs() {
  const q = jobFilters.q.trim().toLowerCase();
  return data.jobs.filter((j) =>
    (!q || ((j.title || "") + " " + (j.company || "")).toLowerCase().includes(q)) &&
    (!jobFilters.status || j.status === jobFilters.status) &&
    (!jobFilters.hideDone || jobFilters.status || (j.status !== "skipped" && j.status !== "expired")) &&
    (!jobFilters.verdict || j.rank_verdict === jobFilters.verdict) &&
    (!jobFilters.onlyRanked || (j.rank_score !== undefined && j.rank_score !== null)));
}

function renderJobRows() {
  const main = $("jobs-main");
  if (!main) return;
  clear(main);
  const jobs = filteredJobs();
  if (!jobs.length) { main.append(el("div", { class: "empty", text: t("jobs.no_match") })); return; }
  const rows = jobs.map((j) => clickableRow("clickable" + (selectedJob === j.key ? " selected" : ""),
    () => { selectedJob = j.key; renderJobRows(); renderJobDetail(); },
    [el("td", { text: j.title || t("jobs.untitled") }), el("td", { text: j.company || "" }), el("td", { text: j.location || "" }),
      el("td", {}, scoreBadge(j.rank_score)), el("td", { text: j.rank_verdict || "" }),
      el("td", { text: jobStatusLabel(j.status) || "" }), el("td", { text: fmtDate(j.first_seen) }),
      el("td", { text: fmtDate(j.deadline) })]));
  main.append(table([t("jobs.h_title"), t("jobs.h_company"), t("jobs.h_location"), t("jobs.h_score"), t("jobs.h_verdict"),
    t("jobs.h_status"), t("jobs.h_seen"), t("jobs.h_deadline")], rows));
}

function renderJobDetail() {
  const box = $("job-detail");
  if (!box) return;
  clear(box);
  const j = data.jobs.find((x) => x.key === selectedJob);
  if (!j) { box.className = ""; return; }
  box.className = "detail";
  const list = (title, items) => (Array.isArray(items) && items.length
    ? [el("h3", { text: title }), el("ul", {}, items.map((i) => el("li", { text: String(i) })))] : null);
  box.append(...[el("h2", { text: j.title || t("jobs.untitled") }),
    el("div", { class: "muted", text: [j.company, j.location].filter(Boolean).join(" · ") }),
    el("p", {}, scoreBadge(j.rank_score), " ", j.rank_verdict || ""),
    list(t("jobs.strengths"), j.strengths), list(t("jobs.gaps"), j.gaps),
    j.language_gate ? [el("h3", { text: t("jobs.languages") }), el("p", { text: j.language_gate + (j.language_note ? " — " + j.language_note : "") })] : null,
    j.location_verdict ? [el("h3", { text: t("jobs.location") }), el("p", { text: String(j.location_verdict) })] : null,
    j.guard ? [el("h3", { text: t("jobs.guard") }), el("p", { text: typeof j.guard === "string" ? j.guard : JSON.stringify(j.guard) })] : null,
    el("div", { class: "row-actions" }, extLink(j.url, t("jobs.open")),
      isHttp(j.url) ? el("button", { class: "small", text: t("jobs.evaluate"), onclick: () => startRun("evaluate", j.url) }) : null,
      isHttp(j.url) ? el("button", { class: "primary small", text: t("jobs.apply"), onclick: () => startRun("apply", j.url) }) : null,
      j.status === "skipped"
        ? el("button", { class: "small", text: t("jobs.restore"), onclick: () => setJobStatus(j.key, "new") })
        : el("button", { class: "small", text: t("jobs.skip"), onclick: () => setJobStatus(j.key, "skipped") }))]
    .flat().filter(Boolean));
}

async function setJobStatus(key, status) {
  try {
    await api("POST", "/api/jobs/" + encodeURIComponent(key) + "/status", { status });
    toast(status === "skipped" ? t("jobs.skipped") : t("jobs.restored"));
    await refreshData();
  } catch (e) { toast(errMsg(e), true); }
}

// ---------------------------------------------------------------- Applications
async function saveApp(a, status, note) {
  try {
    const body = { index: a.index, date: a.date, company: a.company, role: a.role, status };
    if (note) body.note = note;
    await api("PUT", "/api/applications", body);
    toast(note ? t("apps.note_saved") : t("apps.status_updated"));
  } catch (e) { toast(errMsg(e), true); }
  await refreshData();
}

async function openFolder(a) {
  try {
    const files = await api("GET", "/api/application-folder?path=" + encodeURIComponent(a.folder));
    const viewer = el("div", { class: "folder-viewer" }, el("div", { class: "empty", text: t("apps.pick_file") }));
    const list = files.length
      ? el("ul", { class: "doc-list" }, files.map((f) => el("li", {},
        el("span", { class: "name", text: f.name }),
        el("button", { class: "small", text: t("apps.view"), onclick: () => {
          clear(viewer).append(el("iframe", { src: fileUrl(f.path), title: f.name }));
        } }))))
      : el("p", { class: "muted", text: t("apps.folder_empty") });
    openModal(t("apps.folder_title", { company: a.company, role: a.role }),
      el("div", { class: "folder-view" }, el("div", { class: "folder-list" }, list), viewer), true);
  } catch (e) { toast(errMsg(e), true); }
}

function renderApplications() {
  const root = clear($("tab-applications"));
  root.append(el("h2", { text: t("nav.applications") }),
    el("div", { class: "filters" },
      el("button", { class: "small", text: t("apps.followups"), onclick: () => startRun("outcome", "followup") }),
      el("button", { class: "small", text: t("apps.stale"), onclick: () => startRun("outcome", "stale") }),
      el("span", { class: "muted", text: t("apps.hint") })));
  if (!data.apps.length) {
    root.append(el("div", { class: "empty", text: t("apps.empty") }));
    return;
  }
  const rows = data.apps.map((a) => {
    const target = cleanText(`${a.company} ${a.role}`);
    const current = String(a.status || "").trim().toLowerCase();
    const sel = el("select", { class: "status-select", "aria-label": t("apps.h_status"), onchange: (e) => saveApp(a, e.target.value) },
      !STATUSES.includes(current) ? el("option", { value: current, text: a.status || t("apps.no_status") }) : null,
      STATUSES.map((v) => el("option", { value: v, text: statusLabel(v) })));
    sel.value = current;
    return el("tr", {},
      el("td", { text: a.date }), el("td", { text: a.company }), el("td", { text: a.role }),
      el("td", {}, sel, " ", el("button", { class: "small", text: t("apps.note"), title: t("apps.note_title"), onclick: () => {
        const note = window.prompt(t("apps.note_prompt"), "");
        if (note === null) return;
        saveApp(a, current, cleanText(note).slice(0, 300));
      } })),
      el("td", { text: a.fit_rating }), el("td", { text: a.channel }),
      el("td", { text: a.deadline }),
      el("td", {}, el("div", { class: "row-actions inline" },
        a.cv_pdf ? fileLink(a.cv_pdf, t("apps.cv")) : null, a.cover_pdf ? fileLink(a.cover_pdf, t("apps.cover")) : null,
        a.folder ? el("button", { class: "small", text: t("apps.folder"), onclick: () => openFolder(a) }) : null,
        el("button", { class: "small", text: t("apps.interview"), onclick: () => startRun("interview", target) }),
        el("button", { class: "small", text: t("apps.outcome"), onclick: () => startRun("outcome", target) }))));
  });
  root.append(table([t("apps.h_date"), t("apps.h_company"), t("apps.h_role"), t("apps.h_status"), t("apps.h_fit"),
    t("apps.h_channel"), t("apps.h_deadline"), t("apps.h_actions")], rows));
}

// ---------------------------------------------------------------- Documents
let previewPath = null;
let compilingPath = null;

async function compileDoc(d) {
  if (compilingPath) { toast(t("err.compile_busy"), true); return; }
  compilingPath = d.tex;
  renderDocuments();
  try {
    const r = await api("POST", "/api/compile", { path: d.tex });
    const showLog = { text: t("docs.show_log"), onclick: () => openModal(t("docs.log_title", { path: d.tex }), el("pre", { class: "logbox", text: r.log_tail || t("docs.log_empty") }), true) };
    if (r.timeout) {
      toast(t("docs.timeout"), true, showLog);
    } else if (!r.ok) {
      toast(t("docs.failed", { name: d.name }), true, showLog);
    } else {
      const n = r.pages;
      let msg = n === null ? t("docs.compiled") : t(n === 1 ? "docs.compiled_one" : "docs.compiled_n", { n });
      let warn = false;
      if (n !== null && d.kind === "cv" && n !== 2) { msg += " — " + t("docs.cv_pages"); warn = true; }
      if (n !== null && d.kind === "cover_letter" && n !== 1) { msg += " — " + t("docs.cover_pages"); warn = true; }
      toast(msg, warn ? "warn" : false);
    }
  } catch (e) { toast(errMsg(e), true); }
  compilingPath = null;
  await refreshData();
}

function renderDocuments() {
  const root = clear($("tab-documents"));
  root.append(el("h2", { text: t("nav.documents") }));
  const preview = el("div", { id: "preview" });
  const main = el("div", { class: "main" });
  const showPreview = (path) => {
    previewPath = path;
    clear(preview).className = "preview";
    preview.append(el("iframe", { src: fileUrl(path), title: t("docs.preview") }));
  };
  const group = (title, kind) => {
    const items = data.docs.filter((d) => d.kind === kind);
    main.append(el("h3", { text: title }));
    if (!items.length) { main.append(el("p", { class: "muted", text: t("docs.none") })); return; }
    main.append(el("ul", { class: "doc-list" }, items.map((d) => {
      const primary = d.pdf || d.html;
      return el("li", {},
        el("span", { class: "name", text: d.name }), el("span", { class: "muted", text: fmtDate(d.modified) }),
        d.pdf ? el("button", { class: "small", text: t("docs.view_pdf"), onclick: () => showPreview(d.pdf) }) : null,
        kind === "report" ? fileLink(d.html, t("docs.open_tab")) : (primary ? fileLink(primary, t("docs.open_tab")) : null),
        d.tex ? el("button", { class: "small", text: t("docs.view_source"), onclick: () => showPreview(d.tex) }) : null,
        d.tex ? el("button", { class: "small", text: compilingPath === d.tex ? t("docs.compiling") : t("docs.compile"),
          disabled: !!compilingPath, onclick: () => compileDoc(d) }) : null);
    })));
  };
  group(t("docs.cvs"), "cv"); group(t("docs.letters"), "cover_letter"); group(t("docs.reports"), "report");
  root.append(el("div", { class: "split" }, main, preview));
  if (previewPath) showPreview(previewPath);
}

// ---------------------------------------------------------------- Profile
let profileDirty = false;
let profileMtime = null;
let reloadProfile = null;
function buildProfile() {
  const root = $("tab-profile");
  const select = el("select", { id: "profile-select", "aria-label": t("profile.file") });
  const editor = el("textarea", { id: "editor", spellcheck: "false", "aria-label": t("nav.profile") });
  const flag = el("span", { class: "unsaved hidden", text: t("profile.unsaved") });
  const save = el("button", { class: "primary", text: t("profile.save"), disabled: true });
  const setDirty = (d) => { profileDirty = d; flag.classList.toggle("hidden", !d); save.disabled = !d; };

  async function load(id) {
    try {
      const r = await api("GET", "/api/profile-file?id=" + encodeURIComponent(id));
      editor.value = r.content; profileMtime = r.mtime || null; setDirty(false);
    } catch (e) { toast(errMsg(e), true); }
  }
  reloadProfile = () => { if (select.value) return load(select.value); };
  select.addEventListener("change", () => {
    if (profileDirty && !confirm(t("profile.discard"))) { select.value = select.dataset.current; return; }
    select.dataset.current = select.value; load(select.value);
  });
  editor.addEventListener("input", () => setDirty(true));
  save.addEventListener("click", async () => {
    try {
      const r = await api("PUT", "/api/profile-file", { id: select.value, content: editor.value, mtime: profileMtime });
      profileMtime = r.mtime || null; setDirty(false); toast(t("profile.saved"));
    } catch (e) {
      if (e.status === 409) {
        toast(errMsg(e), true);
        if (confirm(t("profile.reload_confirm"))) load(select.value);
      } else {
        toast(t("profile.save_failed", { msg: errMsg(e) }), true);
      }
    }
  });
  window.addEventListener("beforeunload", (e) => { if (profileDirty) { e.preventDefault(); e.returnValue = ""; } });

  root.append(el("h2", { text: t("nav.profile") }),
    el("p", { class: "muted", text: t("profile.intro") }),
    el("div", { class: "editor-bar" }, select, save, flag), editor);

  api("GET", "/api/profile-files").then((files) => {
    for (const f of files) select.append(el("option", { value: f.id, text: f.label + (f.label === f.id ? "" : "  (" + f.id + ")") }));
    if (files.length) { select.dataset.current = select.value; load(select.value); }
  }).catch((e) => toast(errMsg(e), true));
}

// ---------------------------------------------------------------- Claude console
const con = { sessionId: null, running: false, es: null, count: 0, runId: null, transcript: [], finished: false, retries: 0, replay: false };
const MAX_RETRIES = 20;
const BASE_TITLE = document.title;
let notifAsked = false;
let titleTimer = null;
let logEl, statusPill, stopBtn, sendBtn, inputEl, hintEl, permBody;

function saveConsole() {
  try {
    sessionStorage.setItem("ajs-console", JSON.stringify({ sessionId: con.sessionId, transcript: con.transcript.slice(-500) }));
  } catch (e) { /* storage full or disabled */ }
}
function scrollLog() { if (logEl) logEl.scrollTop = logEl.scrollHeight; }
function showHint(id) {
  if (!hintEl) return;
  hintEl.textContent = t(id);
  hintEl.classList.remove("hidden");
}
function hideHint() { if (hintEl) hintEl.classList.add("hidden"); }
function setStatus(kind) {
  const map = { running: ["console.running", "running"], ok: ["console.done", "ok"], err: ["console.error", "err"], idle: ["console.ready", ""] };
  const [key, cls] = map[kind];
  statusPill.textContent = t(key);
  statusPill.className = "pill " + cls;
  con.running = kind === "running";
  stopBtn.classList.toggle("hidden", !con.running);
  $("nav-running").classList.toggle("hidden", !con.running);
  updateSend();
}
function updateSend() { sendBtn.disabled = con.running; }

function renderEvent(ev) {
  switch (ev.kind) {
    case "user": logEl.append(el("div", { class: "bubble user", text: ev.text })); break;
    case "info": logEl.append(el("div", { class: "line", text: ev.key ? t(ev.key, ev.vars) : ev.text })); break;
    case "text": logEl.append(el("div", { class: "bubble", text: ev.text })); break;
    case "tool": logEl.append(el("div", { class: "line", text: `\u{1F527} ${ev.name} — ${ev.summary || ""}` })); break;
    case "tool_error": logEl.append(el("div", { class: "line err", text: ev.text })); break;
    case "stderr": logEl.append(el("div", { class: "line stderr", text: ev.text })); break;
    case "done": {
      const parts = [];
      if (typeof ev.cost_usd === "number") parts.push(t("console.cost", { amount: ev.cost_usd.toFixed(4) }));
      if (typeof ev.duration_ms === "number") parts.push(t("console.duration", { s: (ev.duration_ms / 1000).toFixed(1) }));
      if (ev.is_error) {
        if (ev.code && hasMessage("done." + ev.code)) parts.push(t("done." + ev.code, { n: ev.exit_code }));
        else if (ev.result) parts.push(ev.result);
      }
      logEl.append(el("div", { class: "footer-done", text: parts.join(" · ") || (ev.is_error ? t("console.error") : t("console.done")) }));
      if (ev.denials && ev.denials.length) {
        logEl.append(el("div", { class: "notice", text: t("console.denied", { tools: ev.denials.join(", ") }) }));
      }
      break;
    }
    default: break;
  }
  scrollLog();
}

function pushEvent(ev, persist) {
  if (ev.kind === "session") { if (ev.session_id) con.sessionId = ev.session_id; saveConsole(); return; }
  if (ev.kind === "done" && ev.session_id) con.sessionId = ev.session_id;
  renderEvent(ev);
  con.transcript.push(ev);
  if (persist !== false) saveConsole();
}

function notifyDone(ev) {
  const title = ev.is_error ? t("notify.error") : t("notify.done");
  if (document.hidden) {
    clearInterval(titleTimer);
    let on = true;
    document.title = title;
    titleTimer = setInterval(() => { on = !on; document.title = on ? title : BASE_TITLE; }, 1000);
  }
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification(title); } catch (e) { /* not available */ }
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { clearInterval(titleTimer); titleTimer = null; document.title = BASE_TITLE; }
});

function connectionLost() {
  if (con.es) con.es.close();
  con.es = null; con.finished = true;
  pushEvent({ kind: "tool_error", text: t("console.lost") });
  setStatus("err");
}

function connect(runId, since, opts) {
  if (con.es) con.es.close();
  con.runId = runId; con.count = since; con.finished = false;
  con.replay = !!(opts && opts.replay);
  setStatus("running");
  const es = new EventSource(`/api/run/${encodeURIComponent(runId)}/events?since=${since}`);
  con.es = es;
  es.onmessage = (m) => {
    let ev;
    try { ev = JSON.parse(m.data); } catch (e) { return; }
    con.retries = 0;
    con.count += 1;
    pushEvent(ev);
    if (ev.kind === "done") {
      con.finished = true;
      es.close(); con.es = null;
      try { sessionStorage.setItem("ajs-last-run", runId); } catch (e) { /* storage disabled */ }
      setStatus(ev.is_error ? "err" : "ok");
      if (!con.replay) notifyDone(ev);
      refreshData();
      if (!profileDirty && reloadProfile) reloadProfile();
    }
  };
  es.onerror = () => {
    // Manual reconnect so events are not replayed from 0 by the browser's auto-retry.
    es.close();
    if (con.finished || con.es !== es) return;
    con.retries += 1;
    if (con.retries > MAX_RETRIES) { connectionLost(); return; }
    setTimeout(async () => {
      if (con.finished || con.es !== es) return;
      try {
        const cur = await api("GET", "/api/run/current");
        if (con.finished || con.es !== es) return;
        if (cur.run_id !== runId) { connectionLost(); return; }
      } catch (e) { /* server unreachable: retry until the limit */ }
      if (!con.finished && con.es === es) connect(runId, con.count, { replay: con.replay });
    }, 1500);
  };
}

// Resolves to true when a run was started.
async function startRun(command, args, opts) {
  opts = opts || {};
  try {
    if (!notifAsked && "Notification" in window && Notification.permission === "default") {
      notifAsked = true;
      try { Notification.requestPermission(); } catch (e) { /* ignore */ }
    }
    const body = { command, args };
    if (opts.sessionId) body.session_id = opts.sessionId;
    const r = await api("POST", "/api/run", body);
    location.hash = "#claude";
    con.retries = 0;
    connect(r.run_id, 0);  // the prompt label arrives as the first event of the stream
    return true;
  } catch (e) {
    toast(errMsg(e), true);
    return false;
  }
}

// ---- history
let historyBody = null;
function renderHistory() {
  if (!historyBody) return;
  clear(historyBody);
  const info = data.runs || { runs: [], total_cost_usd: 0 };
  historyBody.append(el("p", { class: "muted", text: t("history.total", { amount: Number(info.total_cost_usd || 0).toFixed(2) }) }));
  if (!info.runs.length) { historyBody.append(el("p", { class: "muted", text: t("history.none") })); return; }
  const rows = info.runs.map((r) => clickableRow(r.session_id ? "clickable" : "",
    () => {
      if (!r.session_id) return;
      if (con.running) { toast(t("console.wait"), true); return; }
      con.sessionId = r.session_id;
      pushEvent({ kind: "info", key: "history.selected", vars: { label: r.label || r.session_id } });
      saveConsole();
      toast(t("history.continue_toast"));
    },
    [el("td", { text: fmtDate(r.started) + " " + String(r.started || "").slice(11, 16) }),
      el("td", { text: r.label || r.command || "" }),
      el("td", { text: r.is_error ? t("console.error") : t("console.done") }),
      el("td", { text: typeof r.cost_usd === "number" ? "$" + r.cost_usd.toFixed(4) : "—" })],
    r.session_id ? t("history.continue") : ""));
  historyBody.append(table([t("history.h_date"), t("history.h_task"), t("history.h_status"), t("history.h_cost")], rows));
}

function renderPermissions() {
  if (!permBody) return;
  clear(permBody);
  const h = data.health;
  if (!h || !Array.isArray(h.allowed_tools)) return;
  permBody.append(el("p", { text: t("perm.intro", { mode: h.permission_mode }) }),
    el("ul", {}, h.allowed_tools.map((x) => el("li", {}, el("code", { text: x })))),
    el("p", { class: "muted", text: t("perm.denied") }));
}

function buildClaude() {
  const root = $("tab-claude");
  statusPill = el("span", { class: "pill", text: t("console.ready") });
  stopBtn = el("button", { class: "danger small hidden", text: t("console.stop"), onclick: async () => {
    if (!con.runId) return;
    try { await api("POST", `/api/run/${encodeURIComponent(con.runId)}/stop`); } catch (e) { toast(errMsg(e), true); }
  } });
  const newBtn = el("button", { class: "small", text: t("console.new"), onclick: () => {
    if (con.running) { toast(t("console.wait"), true); return; }
    con.sessionId = null; con.transcript = []; clear(logEl); hideHint(); saveConsole(); setStatus("idle");
  } });
  logEl = el("div", { id: "log", "aria-live": "polite" });
  historyBody = el("div", {});
  permBody = el("div", {});
  hintEl = el("div", { class: "notice hidden", role: "status" });
  inputEl = el("textarea", { "aria-label": t("console.placeholder"), placeholder: t("console.placeholder") });
  sendBtn = el("button", { class: "primary", text: t("console.send"), onclick: () => {
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    hideHint();
    if (con.sessionId) startRun("reply", text, { sessionId: con.sessionId });
    else startRun("custom", text);
  } });
  inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendBtn.click(); });
  root.append(el("h2", { text: t("nav.claude") }),
    el("div", { class: "console" },
      el("div", { class: "console-head" }, statusPill, stopBtn, newBtn,
        el("span", { class: "muted", text: t("console.hint") })),
      logEl, hintEl, el("div", { class: "composer" }, inputEl, sendBtn)),
    el("details", { class: "history" }, el("summary", { text: t("perm.title") }), permBody),
    el("details", { class: "history" }, el("summary", { text: t("history.title") }), historyBody));
  setStatus("idle");

  renderHistory();

  // Restore the previous transcript; reattach to an active run (its events replay from 0), or replay a
  // finished run that was never rendered in this tab.
  api("GET", "/api/run/current").then((cur) => {
    if (cur.run_id && cur.active && !cur.finished) {
      con.transcript = []; clear(logEl);
      try { const s = JSON.parse(sessionStorage.getItem("ajs-console") || "{}"); con.sessionId = s.sessionId || null; } catch (e) { /* ignore */ }
      connect(cur.run_id, 0);
    } else {
      restoreTranscript();
      let last = null;
      try { last = sessionStorage.getItem("ajs-last-run"); } catch (e) { /* ignore */ }
      if (cur.run_id && cur.run_id !== last) connect(cur.run_id, 0, { replay: true });
    }
  }).catch(restoreTranscript);
}

function restoreTranscript() {
  try {
    const s = JSON.parse(sessionStorage.getItem("ajs-console") || "{}");
    con.sessionId = s.sessionId || null;
    for (const ev of s.transcript || []) pushEvent(ev, false);
  } catch (e) { /* ignore corrupted storage */ }
}

// ---------------------------------------------------------------- init
function initLanguage() {
  applyStaticTranslations();
  const sel = $("lang-select");
  sel.value = getLang();
  sel.addEventListener("change", () => {
    setLang(sel.value);
    location.reload();  // simplest way to re-render every tab; unsaved profile edits trigger the beforeunload prompt
  });
}

initLanguage();
buildProfile();
buildClaude();
showTab();
refreshData();

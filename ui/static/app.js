"use strict";
// All untrusted text (postings, tracker notes, Claude output) is rendered with textContent only.
// i18n.js (loaded first) provides t(id, vars), hasMessage(id), getLang() and setLang().

const TABS = ["home", "jobs", "applications", "documents", "profile", "claude"];
const EMPTY_OVERVIEW = {
  warnings: [], jobs: { total: 0, by_status: {}, by_verdict: {} }, applications: { total: 0, by_bucket: {} },
  documents: { cvs: 0, cover_letters: 0 }, profile_name: "",
};
const data = { overview: EMPTY_OVERVIEW, jobs: [], apps: [], docs: [], runs: { runs: [], total_cost_usd: 0 }, health: null,
  mail: { last_check: null, apps: {}, proposals: [], unassigned: [] } };
const BUCKETS = ["Drafted", "Active", "Interview", "Offer", "Hired", "Rejected/Closed"];
const STATUSES = ["drafted", "applied", "interview", "offer", "hired", "rejected", "no_response", "offer_declined", "withdrawn"];
const JOB_STATUSES = ["new", "skipped", "ranked", "expired", "unreachable"];
const DOCS_URL = "https://docs.claude.com/en/docs/claude-code/overview";
const STRONG_SCORE = 75;  // rank_state.py's "Strong Fit" floor
const SOON_DAYS = 7;      // the deadline threshold /rank and /outcome use
const ROWS_STEP = 200;

const known = (prefix, value) => (hasMessage(prefix + value) ? t(prefix + value) : String(value || ""));
const bucketLabel = (b) => known("bucket.", b);
const statusLabel = (s) => known("status.", s);
const jobStatusLabel = (s) => (JOB_STATUSES.includes(s) ? t("jobstatus." + s) : s || "");
const verdictLabel = (v) => known("verdict.", v);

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
  return add(node, children);
}
// Element.append would print arrays as "[object HTMLElement]" and null as "null": flatten and skip them.
function add(node, ...children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}
const $ = (id) => document.getElementById(id);
const clear = (n) => { n.replaceChildren(); return n; };
const isHttp = (u) => typeof u === "string" && /^https?:\/\/\S+$/i.test(u);
// Collapse whitespace and drop control characters (tracker text goes into a Claude prompt).
const cleanText = (s) => String(s || "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
const fileUrl = (path) => "/files/" + path.split("/").map(encodeURIComponent).join("/");
const narrow = () => window.matchMedia("(max-width: 860px)").matches;

function store(kind, key, value) {
  try {
    if (value === undefined) return kind.getItem(key);
    kind.setItem(key, value);
  } catch (e) { /* storage full or disabled */ }
  return null;
}
const money = (n, digits) => new Intl.NumberFormat(getLang(),
  { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: digits || 2 }).format(Number(n) || 0);

function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
function fmtDay(s) {
  const d = parseDay(s);
  if (!d) return s ? String(s) : "";
  const opts = { day: "numeric", month: "short" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return new Intl.DateTimeFormat(getLang(), opts).format(d);
}
function daysUntil(s) {
  const d = parseDay(s);
  if (!d) return null;
  const now = new Date();
  return Math.round((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}
function deadlineText(n) {
  if (n < 0) return t("deadline.closed");
  if (n === 0) return t("deadline.today");
  return t(n === 1 ? "deadline.day" : "deadline.days", { n });
}
function deadlineCell(value) {
  const n = daysUntil(value);
  if (n === null) return value ? String(value) : "";
  if (n > SOON_DAYS) return fmtDay(value);
  return el("span", { class: "badge " + (n < 0 ? "" : n < 1 ? "b-red" : "b-amber"), title: fmtDay(value), text: deadlineText(n) });
}

function button(text, onclick, cls, extra) { return el("button", { type: "button", class: cls || "small", text, onclick, ...extra }); }
function extLink(url, text, cls) {
  if (!isHttp(url)) return null;
  return el("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: cls || "btn small", text });
}
function fileLink(path, text) {
  return el("a", { href: fileUrl(path), target: "_blank", rel: "noopener noreferrer", class: "btn small", text });
}
const chip = (text, cls, title) => el("span", { class: "chip " + (cls || ""), text, title });

// Re-rendering replaces the nodes: put the focus (and caret) back on the element with the same data-key.
function keepFocus(render) {
  const before = document.activeElement;
  const key = before && before.dataset ? before.dataset.key : null;
  const caret = key && typeof before.selectionStart === "number" ? [before.selectionStart, before.selectionEnd] : null;
  render();
  if (!key || document.contains(before)) return;
  focusKey(key, caret);
}
function focusKey(key, caret) {
  const node = document.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (!node) return false;
  node.focus({ preventScroll: !!caret });
  if (caret) { try { node.setSelectionRange(caret[0], caret[1]); } catch (e) { /* not a text field */ } }
  return true;
}

// ---------------------------------------------------------------- toast and dialogs
let toastTimer = null;
function hideToast() { clearTimeout(toastTimer); const b = clear($("toast")); b.className = "toast empty-toast"; }
// kind: true = error (stays until dismissed), "warn", or nothing
function toast(msg, kind, action) {
  const box = clear($("toast"));
  box.className = "toast" + (kind === true ? " error" : kind === "warn" ? " warn" : "");
  add(box, el("span", { text: msg }),
    action ? button(action.text, () => { hideToast(); action.onclick(); }) : null,
    kind === true || action ? button("×", hideToast, "small", { "aria-label": t("common.close") }) : null);
  clearTimeout(toastTimer);
  if (kind !== true) toastTimer = setTimeout(hideToast, action ? 12000 : 5000);
}

function closeModal() { const m = $("modal"); if (m) m.close(); }
function openModal(title, body, opts) {
  closeModal();
  opts = opts || {};
  const opener = document.activeElement;
  const openerKey = opener && opener.dataset ? opener.dataset.key : null;
  const m = el("dialog", { class: "modal-box" + (opts.wide ? " wide" : ""), id: "modal", "aria-labelledby": "modal-title",
    onclick: (e) => { if (e.target === m) m.close(); },
    onclose: () => {
      m.remove();
      if (opener && document.contains(opener)) opener.focus(); else if (openerKey) focusKey(openerKey);
      if (opts.onclose) opts.onclose();
    } },
    el("div", { class: "modal-inner" },
      el("div", { class: "modal-head" }, el("h3", { id: "modal-title", text: title }), button(t("common.close"), () => m.close())),
      body));
  document.body.append(m);
  m.showModal();
  return m;
}
function askConfirm(title, text, okText, extra) {
  return new Promise((resolve) => {
    let ok = false;
    const m = openModal(title, [el("p", { class: "prewrap", text }), extra,
      el("div", { class: "modal-actions" }, button(t("common.cancel"), () => m.close(), ""),
        button(okText, () => { ok = true; m.close(); }, "primary", { autofocus: true }))],
      { onclose: () => resolve(ok) });
  });
}
window.addEventListener("hashchange", closeModal);

// ---------------------------------------------------------------- server
async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (method !== "GET") {
    opts.headers["X-AJS"] = "1";
    opts.headers["Content-Type"] = "application/json";
    if (body !== undefined) opts.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(url, opts);
  } catch (e) {
    throw Object.assign(new Error("offline"), { code: "offline" });
  }
  let payload = null;
  try { payload = await r.json(); } catch (e) { /* no body */ }
  if (!r.ok) {
    throw Object.assign(new Error((payload && payload.detail) || "HTTP " + r.status),
      { status: r.status, code: (payload && payload.code) || null });
  }
  return payload;
}
// Translated message for a server error code, falling back to the server's English detail.
function errMsg(e) {
  if (e && e.code && hasMessage("err." + e.code)) return t("err." + e.code);
  return (e && e.message) || t("err.unknown");
}

function scoreBadge(score, verdict) {
  if (score === undefined || score === null || score === "") return null;
  const n = Number(score);
  const cls = n >= 75 ? "b-green" : n >= 60 ? "b-teal" : n >= 45 ? "b-amber" : "";
  return el("span", { class: "badge " + cls, text: String(score), title: verdict ? verdictLabel(verdict) : null });
}
// Cells carry their column name: on phones the rows become cards and CSS prints it as a label.
function table(headers, rows, cls) {
  for (const row of rows) [...row.children].forEach((td, i) => { if (headers[i]) td.dataset.label = headers[i]; });
  return el("div", { class: "table-wrap" }, el("table", { class: cls },
    el("thead", {}, el("tr", {}, headers.map((h) => el("th", { scope: "col", text: h })))), el("tbody", {}, rows)));
}

// ---------------------------------------------------------------- Markdown (Claude's answers and .md files)
// A small subset, built from nodes: no HTML is ever parsed.
function mdInline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(el("code", { text: m[1] }));
    else if (m[2] !== undefined) out.push(el("strong", { text: m[2] }));
    else out.push(extLink(m[4], m[3], "link"));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}
function markdown(source) {
  const root = el("div", { class: "md" });
  const lines = String(source || "").replace(/\r/g, "").split("\n");
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const isItem = (l) => /^\s*([-*]|\d+[.)])\s+/.test(l);
  const special = (l) => !l.trim() || /^(#{1,6}\s|```)/.test(l) || isItem(l) || /^\s*\|/.test(l) || /^\s*(-{3,}|\*{3,})\s*$/.test(l);
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    if (line.startsWith("```")) {
      const code = [];
      for (i += 1; i < lines.length && !lines[i].startsWith("```"); i += 1) code.push(lines[i]);
      i += 1;
      root.append(el("pre", { class: "logbox", text: code.join("\n") }));
    } else if (/^#{1,6}\s/.test(line)) {
      root.append(el("p", { class: "md-h" }, mdInline(line.replace(/^#+\s+/, "")))); i += 1;
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      root.append(el("hr")); i += 1;
    } else if (/^\s*\|/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1] || "")) {
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i += 1) rows.push(el("tr", {}, cells(lines[i]).map((c) => el("td", {}, mdInline(c)))));
      root.append(el("div", { class: "table-wrap" }, el("table", {},
        el("thead", {}, el("tr", {}, head.map((c) => el("th", {}, mdInline(c))))), el("tbody", {}, rows))));
    } else if (isItem(line)) {
      const list = el(/^\s*\d/.test(line) ? "ol" : "ul", /^\s*\d/.test(line) ? { start: parseInt(line, 10) } : {});
      for (; i < lines.length && isItem(lines[i]); i += 1) list.append(el("li", {}, mdInline(lines[i].replace(/^\s*([-*]|\d+[.)])\s+/, ""))));
      root.append(list);
    } else {
      const para = [line];
      for (i += 1; i < lines.length && !special(lines[i]); i += 1) para.push(lines[i]);
      root.append(el("p", { class: "prewrap" }, mdInline(para.join("\n"))));
    }
  }
  return root;
}
// A PDF, report or source file goes in a frame; Markdown is rendered.
function fileViewer(path, title) {
  if (!/\.md$/i.test(path)) return el("iframe", { src: fileUrl(path), title });
  const box = el("div", { class: "md-file", tabindex: "0", "aria-label": title });
  fetch(fileUrl(path)).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
    .then((text) => box.append(markdown(text))).catch(() => add(box, t("err.not_found")));
  return box;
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
  if (!titleTimer) document.title = baseTitle();
  if (tab === "claude") scrollLog();
}
const baseTitle = () => t("nav." + currentTab()) + " · Jobdeck";
window.addEventListener("hashchange", showTab);
function goTo(tab, key) {
  location.hash = "#" + tab;
  // hashchange (which shows the tab) is dispatched after this task
  if (key) setTimeout(() => { if (focusKey(key)) document.activeElement.scrollIntoView({ block: "center" }); }, 50);
}

// ---------------------------------------------------------------- data
let refreshSeq = 0;
async function refreshData() {
  const seq = ++refreshSeq;
  const parts = [["overview", "/api/overview"], ["jobs", "/api/jobs"], ["apps", "/api/applications"],
    ["docs", "/api/documents"], ["runs", "/api/runs"], ["health", "/api/health"], ["mail", "/api/mail"]];
  const results = await Promise.allSettled(parts.map(([, url]) => api("GET", url)));
  if (seq !== refreshSeq) return;  // a newer refresh is on its way
  let failed = null;
  results.forEach((r, i) => { if (r.status === "fulfilled") data[parts[i][0]] = r.value; else failed = r.reason; });
  renderBanner(failed);
  $("profile-name").textContent = data.overview.profile_name || "";
  keepFocus(() => {
    renderHome(); renderJobs(); renderApplications(); renderDocuments(); renderHistory(); renderPermissions();
  });
}
function renderBanner(failed) {
  const box = clear($("banner"));
  if (failed) add(box, el("div", { class: "notice bad" }, t("err.load", { msg: errMsg(failed) }) + " ", button(t("common.retry"), refreshData)));
  for (const w of data.overview.warnings || []) add(box, el("div", { class: "notice bad", text: known("warn.", w) }));
}

// ---------------------------------------------------------------- starting Claude tasks
const profileReady = () => !data.health || data.health.profile_configured;
// Buttons that start Claude cost time and money: say so once before starting.
async function paidRun(command, args, title) {
  if (con.running) { toast(t("err.busy"), "warn"); return; }
  if (store(localStorage, "ajs-skip-confirm") !== "1") {
    const cb = el("input", { type: "checkbox" });
    const ok = await askConfirm(title, t("paid.text"), t("paid.start"), el("label", { class: "opt" }, cb, t("paid.dont_ask")));
    if (!ok) return;
    if (cb.checked) store(localStorage, "ajs-skip-confirm", "1");
  }
  await startRun(command, args);
}
const paidButton = (text, command, args, cls, extra) =>
  button(text, () => paidRun(command, typeof args === "function" ? args() : args, text), cls, extra);

// ---------------------------------------------------------------- Home
const homeState = { url: "", focus: "", all: false, limit: "", top: "" };

function rankArgs() {
  const parts = [];
  if (homeState.all) parts.push("--all");
  for (const [key, flag, max] of [["limit", "--limit", 100], ["top", "--top", 50]]) {
    const raw = String(homeState[key]).trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) { toast(t("home.rank_int", { field: t("home.rank_" + key), max }), true); return null; }
    parts.push(`${flag} ${n}`);
  }
  return parts.join(" ");
}

function setupChecklist() {
  const h = data.health;
  if (!h) return null;
  const items = [];
  if (!h.claude) items.push(el("li", {}, t("setup.claude") + " ", extLink(DOCS_URL, DOCS_URL, "link")));
  if (!h.profile_configured) {
    items.push(el("li", {}, el("p", { text: t("setup.profile") }), el("pre", { class: "logbox", text: "claude\n/setup" }),
      el("p", {}, t("setup.by_hand") + " ", el("a", { href: "#profile", text: t("nav.profile") })),
      button(t("setup.check"), refreshData)));
  }
  if (!h.lualatex || !h.xelatex) {
    const missing = [!h.lualatex ? "lualatex" : null, !h.xelatex ? "xelatex" : null].filter(Boolean).join(", ");
    items.push(el("li", { text: t("setup.latex", { missing }) }));
  }
  return items.length ? el("div", { class: "card setup" }, el("h3", { text: t("setup.title") }), el("ul", {}, items)) : null;
}

const openForApplying = (j) => !j.tracked_status && !["skipped", "expired"].includes(j.status)
  && j.location_verdict !== "FAIL" && j.language_gate !== "FAIL" && !(daysUntil(j.deadline) < 0);

function nextSteps() {
  const items = [];
  const mail = data.mail.proposals.length + data.mail.unassigned.length;
  if (mail) items.push({ text: t(mail === 1 ? "next.mail_one" : "next.mail", { n: mail }), urgent: true, go: () => goTo("applications", "mail-box") });
  const app = (a, text, urgent) => items.push({ text, urgent, go: () => goTo("applications", "app-" + a.index) });
  const by = (bucket) => data.apps.filter((a) => a.bucket === bucket);
  for (const a of by("Offer")) app(a, t("next.offer", { company: a.company }), true);
  for (const a of by("Drafted").filter((x) => x.deadline_days !== null && x.deadline_days >= 0).sort((x, y) => x.deadline_days - y.deadline_days)) {
    app(a, t("next.draft_due", { company: a.company, when: deadlineText(a.deadline_days).toLowerCase() }), a.deadline_days <= SOON_DAYS);
  }
  for (const a of by("Interview")) app(a, t("next.interview", { company: a.company }));
  for (const a of by("Drafted").filter((x) => x.deadline_days === null)) app(a, t("next.draft", { company: a.company }));
  const strong = data.jobs.filter((j) => Number(j.rank_score) >= STRONG_SCORE && openForApplying(j));
  if (strong.length) {
    items.push({ text: t(strong.length === 1 ? "next.strong_one" : "next.strong", { n: strong.length }), go: () => {
      Object.assign(jobFilters, { q: "", status: "", verdict: "", onlyRanked: true, hideDone: true, sort: "score" });
      renderJobs(); goTo("jobs", "job-" + strong[0].key);
    } });
  }
  const quiet = data.apps.filter((a) => a.followup_due);
  if (quiet.length) items.push({ text: t(quiet.length === 1 ? "next.quiet_one" : "next.quiet", { n: quiet.length }), go: () => goTo("applications", "app-" + quiet[0].index) });
  const fresh = data.jobs.filter((j) => (j.status || "new") === "new").length;
  if (fresh) items.push({ text: t(fresh === 1 ? "next.new_one" : "next.new", { n: fresh }), go: () => goTo("home", "home-rank") });
  return items.slice(0, 6);
}

function renderHome() {
  const root = clear($("tab-home"));
  const o = data.overview;
  const started = o.jobs.total || o.applications.total;
  const ready = profileReady();
  const steps = nextSteps();
  const ranked = Object.values(o.jobs.by_verdict).reduce((a, b) => a + b, 0);
  const cards = [["jobs", t("home.card_jobs"), o.jobs.total], ["jobs", t("home.card_ranked"), ranked],
    ["applications", t("home.card_apps"), o.applications.total],
    ["documents", t("home.card_docs"), data.docs.filter((d) => !isExample(d)).length]];
  const buckets = o.applications.by_bucket;
  const bucketLine = BUCKETS.filter((b) => buckets[b]).map((b) => `${bucketLabel(b)}: ${buckets[b]}`).join(" · ");
  add(root, el("h2", { text: t("nav.home") }), setupChecklist(),
    steps.length ? el("div", { class: "card next" }, el("h3", { text: t("next.title") }),
      el("ul", {}, steps.map((s) => el("li", {}, button(s.text, s.go, "linklike" + (s.urgent ? " urgent" : "")))))) : null,
    started ? null : el("div", { class: "card howto" }, el("h3", { text: t("home.howto") }),
      el("ol", {}, ["home.howto1", "home.howto2", "home.howto3"].map((k) => el("li", { text: t(k) })))),
    el("div", { class: "cards" }, cards.map(([tab, label, n]) => el("a", { class: "card stat", href: "#" + tab },
      el("span", { class: "num", text: String(n) }), el("span", { class: "label", text: label })))),
    el("p", { class: "muted", text: (bucketLine ? bucketLine + " · " : "") + t("home.spent", { amount: money(data.runs.total_cost_usd) }) }),
    el("h3", { text: t("home.quick") }),
    el("p", { class: "muted", text: ready ? t("home.note") : t("home.need_profile") }));

  const field = (key, props) => el("input", { "data-key": "home-" + key, value: homeState[key],
    oninput: (e) => { homeState[key] = e.target.value; }, ...props });
  const allCb = el("input", { type: "checkbox", onchange: (e) => { homeState.all = e.target.checked; } });
  allCb.checked = homeState.all;
  const off = { disabled: !ready };
  const action = (title, desc, ...controls) => el("div", { class: "action" }, el("h4", { text: title }), el("p", { text: desc }), controls);
  const options = el("details", { open: homeState.optionsOpen, ontoggle: (e) => { homeState.optionsOpen = e.target.open; } },
    el("summary", { text: t("home.options") }),
    el("label", { class: "opt" }, allCb, t("home.rank_all")),
    el("label", { class: "opt" }, t("home.rank_limit"), field("limit", { type: "number", min: "1", max: "100", class: "num-input" })),
    el("label", { class: "opt" }, t("home.rank_top"), field("top", { type: "number", min: "1", max: "50", class: "num-input" })));
  root.append(el("div", { class: "actions" },
    action(t("home.scrape"), t("home.scrape_d"),
      field("focus", { type: "text", maxlength: "80", "aria-label": t("home.focus_ph"), placeholder: t("home.focus_ph") }),
      el("div", { class: "row-actions" }, button(t("home.scrape_btn"), () => {
        const f = cleanText(homeState.focus);
        if (f && !/^[\p{L}\p{N} +#-]{1,80}$/u.test(f)) { toast(t("home.focus_bad"), true); return; }
        paidRun("scrape", f, t("home.scrape"));
      }, "primary", off), paidButton(t("home.health"), "scrape", "health", "", off))),
    action(t("home.rank"), t("home.rank_d"), options, button(t("home.rank_btn"), () => {
      const a = rankArgs();
      if (a !== null) paidRun("rank", a, t("home.rank"));
    }, "primary", { ...off, "data-key": "home-rank" })),
    action(t("home.apply"), t("home.apply_d"),
      field("url", { type: "url", "aria-label": t("home.url_ph"), placeholder: t("home.url_ph") }),
      button(t("home.apply_btn"), () => {
        const u = homeState.url.trim();
        if (!u) { toast(t("home.url_empty"), true); return; }
        if (!isHttp(u)) { toast(t("home.url_bad"), true); return; }
        paidRun("apply", u, t("home.apply"));
      }, "primary", off)),
    action(t("home.upskill"), t("home.upskill_d"), paidButton(t("home.upskill_btn"), "upskill", "", "primary", off)),
    action(t("home.report"), t("home.report_d"), paidButton(t("home.report_btn"), "html-report", "", "primary"))));
}

// ---------------------------------------------------------------- Jobs
const jobFilters = { q: "", status: "", verdict: "", sort: "score", onlyRanked: false, hideDone: true };
let selectedJob = null;
let jobRowsShown = ROWS_STEP;
let searchTimer = null;

function renderJobs() {
  const root = clear($("tab-jobs"));
  root.append(el("h2", { text: t("nav.jobs") }));
  if (!data.jobs.length) {
    root.append(el("div", { class: "empty" }, el("p", { text: t("jobs.empty") }),
      profileReady() ? paidButton(t("home.scrape"), "scrape", "", "primary")
        : el("a", { class: "btn", href: "#home", text: t("home.need_profile") })));
    return;
  }
  const rerender = () => { jobRowsShown = ROWS_STEP; renderJobRows(); };
  const select = (key, label, options) => {
    const s = el("select", { "data-key": "jobs-" + key, "aria-label": label, onchange: (e) => { jobFilters[key] = e.target.value; rerender(); } },
      options.map(([v, text]) => el("option", { value: v, text })));
    s.value = jobFilters[key];
    if (s.selectedIndex < 0) { jobFilters[key] = options[0][0]; s.value = jobFilters[key]; }
    return s;
  };
  const check = (key, label) => {
    const cb = el("input", { type: "checkbox", "data-key": "jobs-" + key, onchange: (e) => { jobFilters[key] = e.target.checked; rerender(); } });
    cb.checked = jobFilters[key];
    return el("label", { class: "check" }, cb, label);
  };
  const distinct = (field) => [...new Set(data.jobs.map((j) => j[field]).filter(Boolean))];
  root.append(el("div", { class: "filters" },
    el("input", { type: "search", "data-key": "jobs-q", "aria-label": t("jobs.search"), placeholder: t("jobs.search"), value: jobFilters.q,
      oninput: (e) => { jobFilters.q = e.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(rerender, 150); } }),
    select("sort", t("jobs.sort"), [["score", t("jobs.sort_score")], ["deadline", t("jobs.sort_deadline")], ["seen", t("jobs.sort_seen")]]),
    select("status", t("jobs.h_status"), [["", t("jobs.all_status")], ...distinct("status").map((s) => [s, jobStatusLabel(s)])]),
    select("verdict", t("jobs.h_fit"), [["", t("jobs.all_verdicts")], ...distinct("rank_verdict").map((v) => [v, verdictLabel(v)])]),
    check("onlyRanked", t("jobs.only_ranked")), check("hideDone", t("jobs.hide_done"))));
  root.append(el("div", { class: "split", id: "jobs-split" }, el("div", { class: "main", id: "jobs-main" }),
    el("section", { id: "job-detail", tabindex: "-1", "aria-label": t("jobs.detail") })));
  renderJobRows();
  renderJobDetail();
}

function filteredJobs() {
  const q = jobFilters.q.trim().toLowerCase();
  const jobs = data.jobs.filter((j) =>
    (!q || [j.title, j.company, j.location].join(" ").toLowerCase().includes(q)) &&
    (!jobFilters.status || j.status === jobFilters.status) &&
    (!jobFilters.hideDone || jobFilters.status || (j.status !== "skipped" && j.status !== "expired")) &&
    (!jobFilters.verdict || j.rank_verdict === jobFilters.verdict) &&
    (!jobFilters.onlyRanked || (j.rank_score !== undefined && j.rank_score !== null)));
  if (jobFilters.sort === "deadline") {
    // open deadlines first, soonest on top; then no deadline; then closed
    const rank = (j) => { const n = daysUntil(j.deadline); return n === null ? 1e6 : n < 0 ? 2e6 - n : n; };
    jobs.sort((a, b) => rank(a) - rank(b));
  } else if (jobFilters.sort === "seen") {
    jobs.sort((a, b) => String(b.first_seen || "").localeCompare(String(a.first_seen || "")));
  }
  return jobs;
}

function jobChips(j) {
  return [
    j.tracked_status ? chip(t("jobs.tracked", { status: statusLabel(j.tracked_status) }), "c-info") : null,
    j.location_verdict === "FAIL" ? chip(t("jobs.location_fail"), "c-bad") : j.location_verdict === "FLAG" ? chip(t("jobs.location_flag"), "c-warn") : null,
    j.language_gate === "FAIL" ? chip(t("jobs.language_fail"), "c-bad") : j.language_gate === "FLAG" ? chip(t("jobs.language_flag"), "c-warn") : null,
    guardKind(j.guard) === "warn" ? chip(t("jobs.guard_chip"), "c-bad") : null,
  ].filter(Boolean);
}
function fitCell(j) {
  const badge = scoreBadge(j.rank_score, j.rank_verdict);
  if (badge) return [badge, el("div", { class: "muted small-text", text: verdictLabel(j.rank_verdict) })];
  return j.fit ? el("span", { class: "muted", text: t("jobs.guess", { fit: known("fit.", String(j.fit).toLowerCase()) }) }) : el("span", { class: "muted", text: "—" });
}

function selectJob(key) {
  selectedJob = key;
  document.querySelectorAll("#jobs-main tr[data-job]").forEach((tr) => markRow(tr));
  renderJobDetail();
  const box = $("job-detail");
  if (narrow()) { box.scrollIntoView(); box.focus({ preventScroll: true }); }
}
function markRow(tr) {
  const on = tr.dataset.job === selectedJob;
  tr.classList.toggle("selected", on);
  tr.querySelector(".row-title").setAttribute("aria-pressed", String(on));
}

function renderJobRows() {
  const main = $("jobs-main");
  if (!main) return;
  clear(main);
  const jobs = filteredJobs();
  if (!jobs.length) { main.append(el("div", { class: "empty", text: t("jobs.no_match") })); return; }
  const rows = jobs.slice(0, jobRowsShown).map((j) => {
    const chips = jobChips(j);
    const tr = el("tr", { class: "clickable", "data-job": j.key, onclick: () => selectJob(j.key) },
      el("td", {}, el("button", { type: "button", class: "row-title", "data-key": "job-" + j.key, text: j.title || t("jobs.untitled") }),
        el("div", { class: "muted small-text", text: [j.company, j.location].filter(Boolean).join(" · ") }),
        chips.length ? el("div", { class: "chips" }, chips) : null),
      el("td", {}, fitCell(j)), el("td", {}, deadlineCell(j.deadline)),
      el("td", { class: "extra", text: jobStatusLabel(j.status) }), el("td", { class: "extra nowrap", text: fmtDay(j.first_seen) }));
    markRow(tr);
    return tr;
  });
  add(main, el("p", { class: "muted", role: "status", text: t(jobs.length === 1 ? "jobs.count_one" : "jobs.count", { n: jobs.length }) }),
    table([t("jobs.h_job"), t("jobs.h_fit"), t("jobs.h_deadline"), t("jobs.h_status"), t("jobs.h_seen")], rows, "jobs-table"),
    jobs.length > jobRowsShown ? button(t("jobs.more", { n: jobs.length - jobRowsShown }), () => { jobRowsShown += ROWS_STEP; renderJobRows(); }, "more") : null);
}

// posting_guard's result: "clean...", a warning line, {verdict, findings}, or a note that it could not run
function guardKind(guard) {
  if (!guard) return null;
  const text = String(typeof guard === "object" ? guard.verdict || "warn" : guard).toLowerCase();
  if (/^(clean|ok|pass)/.test(text)) return null;
  return /refused|no text|not run|skipped|unavailable/.test(text) ? "unchecked" : "warn";
}

function renderJobDetail() {
  const box = $("job-detail");
  if (!box) return;
  clear(box);
  const j = data.jobs.find((x) => x.key === selectedJob);
  $("jobs-split").classList.toggle("with-detail", !!j);
  box.className = j ? "detail" : "hidden";
  if (!j) return;
  const list = (title, items) => (Array.isArray(items) && items.length
    ? [el("h3", { text: title }), el("ul", {}, items.map((i) => el("li", { text: String(i) })))] : null);
  const gate = (verdict, note) => ({ FAIL: t("jobs.gate_fail"), FLAG: t("jobs.gate_flag") }[verdict]
    ? el("p", { text: (verdict === "FAIL" ? t("jobs.gate_fail") : t("jobs.gate_flag")) + (note ? " — " + note : "") }) : null);
  const language = gate(j.language_gate, j.language_note);
  const place = gate(j.location_verdict, j.location_note);
  const guard = guardKind(j.guard);
  const facts = [j.employment_type ? cleanText(String(j.employment_type).replace(/_/g, " ")) : null,
    j.posted_date ? t("jobs.posted", { date: fmtDay(j.posted_date) }) : null, j.portal ? String(j.portal).replace(/-search$/, "") : null].filter(Boolean);
  const ready = { disabled: !profileReady() };
  add(box,
    el("div", { class: "detail-head" }, el("h3", { class: "detail-title", text: j.title || t("jobs.untitled") }),
      button("×", () => { const k = selectedJob; selectJob(null); focusKey("job-" + k); }, "small", { "aria-label": t("common.close") })),
    el("p", { class: "muted", text: [j.company, j.location].filter(Boolean).join(" · ") }),
    facts.length ? el("p", { class: "muted", text: facts.join(" · ") }) : null,
    el("div", { class: "fit-line" }, fitCell(j), j.deadline ? [t("jobs.h_deadline") + ": ", deadlineCell(j.deadline)] : null),
    guard === "warn" ? el("div", { class: "notice bad", text: t("jobs.guard_warn") }) : null,
    guard === "unchecked" ? el("p", { class: "muted", text: t("jobs.guard_unchecked") }) : null,
    j.tracked_status ? el("div", { class: "notice" }, t("jobs.tracked", { status: statusLabel(j.tracked_status) })) : null,
    el("div", { class: "row-actions" },
      j.tracked_status ? button(t("jobs.view_app"), () => goTo("applications", "app-" + j.tracked_index), "primary small") : null,
      extLink(j.url, t("jobs.open")),
      isHttp(j.url) ? paidButton(t("jobs.evaluate"), "evaluate", j.url, "small", { ...ready, "data-key": "job-evaluate" }) : null,
      isHttp(j.url) ? paidButton(j.tracked_status ? t("jobs.apply_again") : t("jobs.apply"), "apply", j.url,
        j.tracked_status ? "small" : "primary small", { ...ready, "data-key": "job-apply" }) : null,
      j.status === "skipped" ? button(t("jobs.restore"), () => setJobStatus(j.key, "new"))
        : button(t("jobs.skip"), () => setJobStatus(j.key, "skipped"))),
    list(t("jobs.strengths"), j.strengths), list(t("jobs.gaps"), j.gaps),
    language ? [el("h3", { text: t("jobs.languages") }), language] : null,
    place ? [el("h3", { text: t("jobs.location") }), place] : null);
}

async function setJobStatus(key, status) {
  try {
    await api("POST", "/api/jobs/" + encodeURIComponent(key) + "/status", { status });
    if (status === "skipped") {
      if (selectedJob === key && jobFilters.hideDone) selectedJob = null;
      toast(t("jobs.skipped"), null, { text: t("common.undo"), onclick: () => setJobStatus(key, "new") });
    } else toast(t("jobs.restored"));
    await refreshData();
  } catch (e) { toast(errMsg(e), true); }
}

// ---------------------------------------------------------------- Applications
const pendingStatus = new Map();  // status picked but not saved yet, kept across re-renders
const appId = (a) => [a.index, a.date, a.company, a.role].join("|");

async function saveApp(a, change) {
  try {
    const r = await api("PUT", "/api/applications",
      { index: a.index, date: a.date, company: a.company, role: a.role, prev_status: a.status, ...change });
    pendingStatus.delete(appId(a));
    toast(change.note ? t("apps.note_saved") : r.date_updated ? t("apps.status_sent", { date: fmtDay(r.date_updated) }) : t("apps.status_updated"));
    await refreshData();
    return true;
  } catch (e) {
    toast(errMsg(e), true);
    if (e.code === "stale") await refreshData();
    return false;
  }
}

function openNote(a) {
  const input = el("textarea", { id: "note-text", maxlength: "300", rows: "4", autofocus: true });
  const m = openModal(t("apps.note_title", { company: a.company }), [
    a.notes ? el("div", { class: "old-notes" }, notesList(a.notes)) : null,
    el("label", { for: "note-text", text: t("apps.note_prompt") }), input,
    el("div", { class: "modal-actions" }, button(t("common.cancel"), () => m.close(), ""),
      button(t("profile.save"), async () => {
        const note = cleanText(input.value);
        if (!note) { input.focus(); return; }
        if (await saveApp(a, { note })) m.close();  // on failure the text stays in the box
      }, "primary"))]);
}
const splitNotes = (notes) => String(notes || "").split(/;\s+/).map((n) => n.trim()).filter(Boolean);
const notesList = (notes) => el("ul", {}, splitNotes(notes).map((n) => el("li", { text: n })));

async function openFolder(a) {
  try {
    const files = await api("GET", "/api/application-folder?path=" + encodeURIComponent(a.folder));
    const viewer = el("div", { class: "folder-viewer" }, el("div", { class: "empty", text: t("apps.pick_file") }));
    const list = files.length
      ? el("ul", { class: "doc-list" }, files.map((f) => el("li", {}, el("span", { class: "name", text: f.name }),
        button(t("apps.view"), () => clear(viewer).append(fileViewer(f.path, f.name)), "small", { "aria-label": t("apps.view") + " " + f.name }))))
      : el("p", { class: "muted", text: t("apps.folder_empty") });
    openModal(t("apps.folder_title", { company: a.company, role: a.role }),
      el("div", { class: "folder-view" }, el("div", { class: "folder-list" }, list), viewer), { wide: true });
  } catch (e) { toast(errMsg(e), true); }
}

function statusEditor(a) {
  const id = appId(a);
  const current = String(a.status || "").trim().toLowerCase().replace("no response", "no_response").replace("offer declined", "offer_declined");
  const save = button(t("profile.save"), () => saveApp(a, { status: sel.value }), "primary small hidden", { "data-key": "app-save-" + a.index });
  const sync = () => {
    const changed = sel.value !== current;
    save.classList.toggle("hidden", !changed);
    if (changed) pendingStatus.set(id, sel.value); else pendingStatus.delete(id);
  };
  // Saved with the button (or Enter), not on change: arrow keys fire "change" on every step.
  const sel = el("select", { class: "status-select", "data-key": "app-" + a.index, "aria-label": t("apps.status_of", { company: a.company, role: a.role }),
    onchange: sync, onkeydown: (e) => { if (e.key === "Enter" && sel.value !== current) { e.preventDefault(); save.click(); } } },
    !STATUSES.includes(current) ? el("option", { value: current, text: a.status || t("apps.no_status") }) : null,
    STATUSES.map((v) => el("option", { value: v, text: statusLabel(v) })));
  sel.value = pendingStatus.get(id) || current;
  sync();
  return el("div", { class: "status-edit" }, sel, save);
}

// ---- mail of each application (found by the read-only Gmail task, see ui/mail_sync.py)
const mailSkipped = new Set();  // found applications the user unticked, kept across re-renders
const mailNames = {};           // company and role typed for a message that did not name them
const signalLabel = (s) => known("signal.", s);
const gmailLink = (m) => extLink("https://mail.google.com/mail/#all/" + encodeURIComponent(m.id), t("mail.open"), "link");

async function mailAction(body, done) {
  try {
    const r = await api("POST", "/api/mail", body);
    if (done) toast(typeof done === "function" ? done(r) : done, null,
      body.action === "ignore" ? { text: t("common.undo"), onclick: () => mailAction({ action: "restore", ids: body.ids }) } : null);
  } catch (e) { toast(errMsg(e), true); }
  await refreshData();
}

function mailLine(m, extra) {
  return el("li", {}, el("div", {}, el("span", { class: "muted nowrap", text: fmtDay(m.date) }), " ", el("strong", { text: signalLabel(m.signal) }), " · ", m.subject),
    el("div", { class: "muted" }, m.summary ? m.summary + " " : "", t("mail.from", { name: m.from }), " · ", gmailLink(m), extra ? [" · ", extra] : null));
}

// The evolution of one application: sent, every email about it, and where it stands now.
function timeline(a) {
  const mail = data.mail.apps[a.index];
  if (!mail) return null;
  const last = mail[mail.length - 1];
  const start = a.bucket !== "Drafted" && a.date && a.date <= mail[0].date
    ? el("li", {}, el("span", { class: "muted nowrap", text: fmtDay(a.date) }), " ", el("strong", { text: t("mail.sent") })) : null;
  return el("details", { class: "small-text mail-line", open: openTimelines.has(appId(a)),
    ontoggle: (e) => { if (e.target.open) openTimelines.add(appId(a)); else openTimelines.delete(appId(a)); } },
    el("summary", { "data-key": "mail-line-" + a.index, text: t(mail.length === 1 ? "mail.count_one" : "mail.count", { n: mail.length, signal: signalLabel(last.signal), date: fmtDay(last.date) }) }),
    el("ol", { class: "timeline" }, start, mail.map((m) => mailLine(m, button(t("mail.detach"), () => mailAction({ action: "detach", ids: [m.id] }, t("mail.detached")), "linklike")))));
}
const openTimelines = new Set();

function mailProposals() {
  return data.mail.proposals.map((p) => {
    const a = data.apps[p.index];
    const m = (data.mail.apps[p.index] || []).find((x) => x.id === p.id);
    if (!a || !m) return null;
    return el("li", {}, el("div", {}, el("strong", { text: a.company }), " · " + a.role + ": ", statusLabel(String(a.status).toLowerCase()), " → ", el("strong", { text: statusLabel(p.status) })),
      el("div", { class: "muted" }, fmtDay(m.date) + " · " + (m.summary || m.subject) + " ", gmailLink(m)),
      el("div", { class: "row-actions" },
        button(t("mail.accept", { status: statusLabel(p.status) }), () => mailAction({ action: "accept", ids: [p.id], status: p.status }, t("apps.status_updated")), "primary small", { "data-key": "mail-yes-" + p.id }),
        button(t("mail.keep"), () => mailAction({ action: "dismiss", ids: [p.id] }), "small")));
  });
}

function mailFound() {
  const groups = data.mail.unassigned;
  if (!groups.length) return null;
  const idOf = (g) => g.messages[0].id;
  const ids = (g) => g.messages.map((m) => m.id);
  const nameOf = (g, k) => cleanText((mailNames[idOf(g)] || {})[k] || g[k]);
  const ready = (g) => nameOf(g, "company") && nameOf(g, "role") && !mailSkipped.has(idOf(g));
  const create = button("", () => mailAction({ action: "create",
    groups: groups.filter(ready).map((g) => ({ ids: ids(g), company: nameOf(g, "company"), role: nameOf(g, "role") })) },
    (r) => t(r.created === 1 ? "mail.created_one" : "mail.created", { n: r.created })), "primary", { "data-key": "mail-create" });
  const count = () => {
    const n = groups.filter(ready).length;
    create.textContent = t(n === 1 ? "mail.create_one" : "mail.create", { n });
    create.disabled = !n;
  };
  const rows = groups.map((g) => {
    const id = idOf(g);
    const cb = el("input", { type: "checkbox", "data-key": "mail-cb-" + id, "aria-label": t("mail.include", { name: g.company || g.messages[0].subject }),
      onchange: () => { if (cb.checked) mailSkipped.delete(id); else mailSkipped.add(id); count(); } });
    cb.checked = !mailSkipped.has(id);
    const input = (k, label) => el("input", { type: "text", maxlength: "80", placeholder: label, "aria-label": label, "data-key": `mail-${k}-${id}`,
      value: (mailNames[id] || {})[k] || "", oninput: (e) => { mailNames[id] = { ...mailNames[id], [k]: e.target.value }; count(); } });
    const pick = data.apps.length ? el("select", { "data-key": "mail-to-" + id, "aria-label": t("mail.assign"), onchange: (e) => {
      const a = data.apps[Number(e.target.value)];
      if (a) mailAction({ action: "assign", ids: ids(g), index: a.index, company: a.company, role: a.role }, t("mail.assigned", { company: a.company }));
    } }, el("option", { value: "", text: t("mail.assign") }), data.apps.map((a) => el("option", { value: String(a.index), text: a.company + " · " + a.role }))) : null;
    return el("li", {}, el("div", { class: "found-head" }, cb,
      el("div", { class: "grow" }, g.company ? el("strong", { text: g.company }) : input("company", t("mail.company")), " ", g.role ? el("span", { text: g.role }) : input("role", t("mail.role"))),
      el("span", { class: "chip c-info", text: statusLabel(g.status) }), pick,
      button(t("mail.ignore"), () => mailAction({ action: "ignore", ids: ids(g) }, t("mail.ignored")), "small", { "aria-label": t("mail.ignore") + ": " + (g.company || g.messages[0].subject) })),
      !g.company || !g.role ? el("ol", { class: "timeline small-text" }, g.messages.map((m) => mailLine(m)))
        : el("details", { class: "small-text" }, el("summary", { text: t(g.messages.length === 1 ? "mail.n_one" : "mail.n", { n: g.messages.length }) }),
        el("ol", { class: "timeline" }, g.messages.map((m) => mailLine(m)))));
  });
  count();
  return [el("h3", { text: t("mail.found_title") }), el("p", { class: "muted", text: t("mail.found_hint") }), el("ul", { class: "mail-list" }, rows), create];
}

function mailBox() {
  const proposals = mailProposals().filter(Boolean);
  const found = mailFound();
  if (!proposals.length && !found) return null;
  return el("section", { class: "card mail-box", tabindex: "-1", "data-key": "mail-box", "aria-label": t("mail.title") },
    proposals.length ? [el("h3", { text: t("mail.title") }), el("ul", { class: "mail-list" }, proposals)] : null, found);
}

function renderApplications() {
  const root = clear($("tab-applications"));
  add(root, el("h2", { text: t("nav.applications") }), el("div", { class: "filters" },
    paidButton(t("mail.check"), "mail", getLang, "", { "data-key": "mail-check" }),
    el("span", { class: "muted", text: data.mail.last_check ? t("mail.last", { date: fmtDay(data.mail.last_check) }) : t("mail.hint") })), mailBox());
  if (!data.apps.length) {
    root.append(el("div", { class: "empty" }, el("p", { text: t("apps.empty") }),
      el("a", { class: "btn primary", href: data.jobs.length ? "#jobs" : "#home", text: data.jobs.length ? t("apps.see_jobs") : t("nav.home") })));
    return;
  }
  root.append(el("div", { class: "filters" },
    paidButton(t("apps.followups"), "outcome", "followup", "small"), paidButton(t("apps.stale"), "outcome", "stale", "small"),
    el("span", { class: "muted", text: t("apps.hint") })));
  const rows = data.apps.map((a) => {
    const target = cleanText(`${a.company} ${a.role}`);
    const notes = splitNotes(a.notes);
    return el("tr", {},
      el("td", { class: "nowrap", text: fmtDay(a.date) }),
      el("td", {}, el("strong", { text: a.role }), el("div", { text: a.company }),
        a.contact_person ? el("div", { class: "muted small-text", text: t("apps.contact", { name: a.contact_person }) }) : null,
        notes.length === 1 ? el("div", { class: "muted small-text", text: notes[0] }) : null,
        notes.length > 1 ? el("details", { class: "small-text" }, el("summary", { text: notes[notes.length - 1] }), notesList(a.notes)) : null,
        timeline(a)),
      el("td", {}, statusEditor(a),
        a.followup_due ? el("div", { class: "chips" }, chip(t("apps.quiet", { n: a.days_quiet }), "c-warn", t("apps.quiet_title"))) : null),
      el("td", {}, ["Drafted", "Active"].includes(a.bucket) ? deadlineCell(a.deadline) : fmtDay(a.deadline)),
      el("td", {}, el("div", { class: "row-actions inline" },
        button(t("apps.note"), () => openNote(a), "small", { "data-key": "app-note-" + a.index }),
        a.cv_pdf ? fileLink(a.cv_pdf, t("apps.cv")) : null, a.cover_pdf ? fileLink(a.cover_pdf, t("apps.cover")) : null,
        a.folder ? button(t("apps.folder"), () => openFolder(a), "small", { "data-key": "app-folder-" + a.index }) : null,
        extLink(a.source, t("jobs.open")),
        paidButton(t("apps.interview"), "interview", target, "small", { "data-key": "app-interview-" + a.index }),
        paidButton(t("apps.outcome"), "outcome", target, "small", { "data-key": "app-outcome-" + a.index }))));
  });
  root.append(table([t("apps.h_date"), t("apps.h_application"), t("apps.h_status"), t("apps.h_deadline"), t("apps.h_actions")], rows, "apps-table"));
}

// ---------------------------------------------------------------- Documents
let preview = null;  // {path, modified, node}
let compilingPath = null;
const compileLogs = {};
const isExample = (d) => d.name === "main_example" || d.name === "cover_example";

// main_acme_data_analyst -> "Acme data analyst"; the file name stays as the tooltip
function prettyName(d) {
  if (isExample(d)) return t("docs.example");
  const words = d.name.replace(/^(main|cover)_/, "").replace(/_/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : d.name;
}

async function compileDoc(d) {
  if (compilingPath) { toast(t("err.compile_busy"), "warn"); return; }
  compilingPath = d.tex;
  keepFocus(renderDocuments);
  try {
    const r = await api("POST", "/api/compile", { path: d.tex });
    if (r.ok) delete compileLogs[d.tex]; else compileLogs[d.tex] = r.log_tail || t("docs.log_empty");
    const showLog = { text: t("docs.show_log"), onclick: () => openLog(d) };
    if (r.timeout) toast(t("docs.timeout"), true, showLog);
    else if (!r.ok) toast(t("docs.failed", { name: prettyName(d) }), true, showLog);
    else {
      const n = r.pages;
      const expected = d.kind === "cv" ? 2 : 1;
      const wrong = n !== null && n !== expected;
      toast((n === null ? t("docs.compiled") : t(n === 1 ? "docs.compiled_one" : "docs.compiled_n", { n }))
        + (wrong ? " — " + t(d.kind === "cv" ? "docs.cv_pages" : "docs.cover_pages") : ""), wrong ? "warn" : null);
    }
  } catch (e) { toast(errMsg(e), true); }
  compilingPath = null;
  await refreshData();
}
function openLog(d) {
  openModal(t("docs.log_title", { path: d.tex }), el("pre", { class: "logbox", tabindex: "0", text: compileLogs[d.tex] || t("docs.log_empty") }), { wide: true });
}

function renderDocuments() {
  const root = $("tab-documents");
  const previewBox = el("div", { id: "preview", class: "hidden" });
  const showPreview = (path, modified, title, scroll) => {
    // keep the same frame when nothing changed, so a refresh does not send a PDF back to page 1
    if (!preview || preview.path !== path || preview.modified !== modified) preview = { path, modified, title, node: fileViewer(path, title) };
    previewBox.className = "preview";
    if (preview.node.parentNode !== previewBox) previewBox.replaceChildren(preview.node);
    if (scroll && narrow()) previewBox.scrollIntoView();
  };
  const main = el("div", { class: "main" });
  const examples = [];
  const item = (d) => {
    const view = d.pdf || d.html || d.md;
    const name = prettyName(d);
    const btn = (text, onclick, key, extra) => button(text, onclick, "small", { "data-key": `doc-${key}-${d.kind}-${d.name}`, "aria-label": text + ": " + name, ...extra });
    return el("li", {}, el("span", { class: "name", text: name, title: d.name }), el("span", { class: "muted", text: fmtDay(d.modified) }),
      el("div", { class: "row-actions inline" },
        view ? btn(t("docs.view"), () => showPreview(view, d.modified, name, true), "view") : null,
        view && !d.md ? fileLink(view, t("docs.open_tab")) : null,
        d.tex ? btn(t("docs.view_source"), () => showPreview(d.tex, d.modified, name, true), "source") : null,
        d.tex ? btn(compilingPath === d.tex ? t("docs.compiling") : d.pdf ? t("docs.recompile") : t("docs.compile"), () => compileDoc(d), "compile", { "aria-disabled": compilingPath ? "true" : null }) : null,
        compileLogs[d.tex] ? btn(t("docs.show_log"), () => openLog(d), "log") : null));
  };
  for (const [title, kind] of [["docs.cvs", "cv"], ["docs.letters", "cover_letter"], ["docs.reports", "report"], ["docs.plans", "plan"]]) {
    const items = data.docs.filter((d) => d.kind === kind);
    examples.push(...items.filter(isExample));
    const own = items.filter((d) => !isExample(d));
    add(main, el("h3", { text: t(title) }), own.length ? el("ul", { class: "doc-list" }, own.map(item)) : el("p", { class: "muted", text: t("docs.none") }));
  }
  if (examples.length) add(main, el("details", {}, el("summary", { text: t("docs.examples") }), el("ul", { class: "doc-list" }, examples.map(item))));
  if (preview) {
    const d = data.docs.find((x) => [x.pdf, x.html, x.md, x.tex].includes(preview.path));
    if (d) showPreview(preview.path, d.modified, preview.title); else preview = null;
  }
  root.replaceChildren(el("h2", { text: t("nav.documents") }), el("div", { class: "split" }, main, previewBox));
}

// ---------------------------------------------------------------- Profile
let profileDirty = false;
let profileRunEnded = null;  // called when a Claude task ends: it may have edited the open file
function buildProfile() {
  const root = $("tab-profile");
  const select = el("select", { id: "profile-select", "aria-label": t("profile.file") });
  const editor = el("textarea", { id: "editor", spellcheck: "false", "aria-label": t("profile.content") });
  const flag = el("span", { class: "unsaved hidden", role: "status", text: t("profile.unsaved") });
  const left = el("p", { class: "notice hidden" });
  const save = button(t("profile.save"), () => doSave(), "primary", { disabled: true });
  let mtime = null;
  let current = null;  // id of the file in the editor
  let seq = 0;
  let saving = false;
  const setDirty = (d) => { profileDirty = d; flag.classList.toggle("hidden", !d); save.disabled = !d || saving; };
  const countPlaceholders = () => {
    const n = (editor.value.match(/\[(?:YOUR_)?[A-Z][A-Z0-9_ /]{2,}\]/g) || []).length;
    left.textContent = t(n === 1 ? "profile.left_one" : "profile.left", { n });
    left.classList.toggle("hidden", !n);
  };
  const get = (id) => api("GET", "/api/profile-file?id=" + encodeURIComponent(id));

  async function load(id) {
    const n = ++seq;
    const before = editor.value;
    try {
      const r = await get(id);
      if (n !== seq || (id === current && editor.value !== before)) return;  // superseded, or the user typed meanwhile
      const scroll = id === current ? editor.scrollTop : 0;
      editor.value = r.content; mtime = r.mtime || null; current = id; select.value = id;
      editor.scrollTop = scroll;
      setDirty(false); countPlaceholders();
    } catch (e) {
      if (n === seq && current) select.value = current;
      toast(errMsg(e), true);
    }
  }
  async function doSave() {
    if (saving || !current) return;
    const sent = editor.value;
    const id = current;
    saving = true; save.disabled = true;
    try {
      const r = await api("PUT", "/api/profile-file", { id, content: sent, mtime });
      mtime = r.mtime || null;
      saving = false;
      setDirty(editor.value !== sent); countPlaceholders();
      toast(t("profile.saved"));
    } catch (e) {
      saving = false; setDirty(true);
      if (e.code !== "file_changed") { toast(t("profile.save_failed", { msg: errMsg(e) }), true); return; }
      if (await askConfirm(t("profile.conflict"), t("profile.reload_confirm"), t("profile.reload"))) { setDirty(false); await load(id); return; }
      try {
        mtime = (await get(id)).mtime;  // the next save knowingly replaces the version on disk
        toast(t("profile.overwrite_next"), "warn");
      } catch (e2) { toast(errMsg(e2), true); }
    }
  }
  profileRunEnded = async () => {
    if (!current) return;
    if (!profileDirty) { load(current); return; }
    try { if ((await get(current)).mtime !== mtime) toast(t("profile.changed_while_editing"), "warn"); } catch (e) { /* shown on save */ }
  };
  select.addEventListener("change", async () => {
    const wanted = select.value;
    if (profileDirty) {
      select.value = current;
      if (!await askConfirm(t("profile.unsaved"), t("profile.discard"), t("profile.discard_ok"))) return;
      setDirty(false);
    }
    load(wanted);
  });
  editor.addEventListener("input", () => { setDirty(true); countPlaceholders(); });
  editor.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (profileDirty) doSave(); } });
  window.addEventListener("beforeunload", (e) => { if (profileDirty) { e.preventDefault(); e.returnValue = ""; } });

  add(root, el("h2", { text: t("nav.profile") }), el("p", { class: "muted", text: t("profile.intro") }), left,
    el("div", { class: "editor-bar" }, select, save, flag), editor);
  api("GET", "/api/profile-files").then((files) => {
    for (const f of files) {
      const name = f.id.split("/").pop();
      select.append(el("option", { value: f.id, title: f.id, text: hasMessage("file." + name) ? t("file." + name) : name }));
    }
    if (files.length) load(files[0].id);
  }).catch((e) => toast(errMsg(e), true));
}

// ---------------------------------------------------------------- Claude console
const con = { sessionId: null, running: false, es: null, count: 0, runId: null, runStart: 0, transcript: [], finished: false,
  retries: 0, replay: false, command: null, starting: false };
const MAX_RETRIES = 20;
const KEEP_EVENTS = 500;
const MAX_LOG_NODES = 1500;
let notifAsked = false;
let titleTimer = null;
let logEl, statusPill, stopBtn, sendBtn, inputEl, permBody;
let toolGroup = null;  // the open "technical details" block that consecutive tool lines join

let saveTimer = null;
function saveConsoleNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const drop = Math.max(0, con.transcript.length - KEEP_EVENTS);
  if (drop) { con.transcript = con.transcript.slice(drop); con.runStart = Math.max(0, con.runStart - drop); }
  store(sessionStorage, "ajs-console", JSON.stringify({ sessionId: con.sessionId, transcript: con.transcript, runId: con.runId, runStart: con.runStart }));
}
function saveConsole() { if (!saveTimer) saveTimer = setTimeout(saveConsoleNow, 1000); }
window.addEventListener("pagehide", saveConsoleNow);

function scrollLog() { if (logEl) logEl.scrollTop = logEl.scrollHeight; }
function setStatus(kind) {
  const [key, cls] = { running: ["console.running", "running"], ok: ["console.done", "ok"], err: ["console.error", "err"], idle: ["console.ready", ""] }[kind];
  statusPill.textContent = t(key);
  statusPill.className = "pill " + cls;
  con.running = kind === "running";
  stopBtn.classList.toggle("hidden", !con.running);
  $("nav-running").classList.toggle("hidden", !con.running);
  updateSend();
}
function updateSend() { sendBtn.disabled = con.running || con.starting; }

// "/apply https://..." -> "Apply to a job: https://..."
function friendlyLabel(text) {
  const m = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/.exec(text || "");
  if (!m || !hasMessage("cmd." + m[1])) return text || "";
  const args = m[2] ? (hasMessage(`cmd.${m[1]} ${m[2]}`) ? t(`cmd.${m[1]} ${m[2]}`) : m[2]) : "";
  return t("cmd." + m[1]) + (args ? ": " + args : "");
}
function technicalLine(cls, text) {
  if (!toolGroup) {
    const summary = el("summary");
    const box = el("details", { class: "tools" }, summary);
    toolGroup = { box, summary, n: 0 };
    logEl.append(box);
  }
  toolGroup.n += 1;
  toolGroup.summary.textContent = t(toolGroup.n === 1 ? "console.step" : "console.steps", { n: toolGroup.n }) + " · " + String(text).slice(0, 90);
  toolGroup.box.append(el("div", { class: "line " + cls, text }));
}
function nextButton(command) {
  const target = { scrape: "jobs", rank: "jobs", apply: "documents", "html-report": "documents", upskill: "documents",
    outcome: "applications", mail: "applications" }[command];
  return target ? el("a", { class: "btn small", href: "#" + target, text: t("console.see_" + target) }) : null;
}

function renderEvent(ev) {
  const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
  const intro = $("log-empty");
  if (intro) intro.remove();
  if (["tool", "tool_error", "stderr"].includes(ev.kind)) {
    technicalLine(ev.kind === "tool" ? "" : ev.kind === "stderr" ? "stderr" : "err", ev.kind === "tool" ? `${ev.name} — ${ev.summary || ""}` : ev.text);
  } else {
    toolGroup = null;
    if (ev.kind === "user") {
      const m = /^\/([a-z-]+)/.exec(ev.text || "");
      con.command = m ? m[1] : null;
      logEl.append(el("div", { class: "bubble user", text: friendlyLabel(ev.text) }));
    } else if (ev.kind === "info") {
      logEl.append(el("div", { class: "line " + (ev.error ? "err" : ""), text: ev.key ? t(ev.key, ev.vars) : ev.text }));
    } else if (ev.kind === "text") {
      logEl.append(el("div", { class: "bubble" }, markdown(ev.text)));
    } else if (ev.kind === "done") {
      const parts = [ev.is_error ? t("console.error") : t("console.done")];
      if (ev.is_error) {
        if (ev.code && hasMessage("done." + ev.code)) parts[0] = t("done." + ev.code, { n: ev.exit_code });
        else if (ev.result) parts.push(ev.result);
      }
      if (typeof ev.mail_new === "number") parts.push(t(ev.mail_new === 1 ? "mail.found_one" : "mail.found", { n: ev.mail_new }));
      if (typeof ev.duration_ms === "number") {
        const s = Math.round(ev.duration_ms / 1000);
        parts.push(s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
      }
      if (typeof ev.cost_usd === "number") parts.push("≈ " + money(ev.cost_usd));
      logEl.append(el("div", { class: "footer-done" }, parts.join(" · ") + " ", ev.is_error ? null : nextButton(con.command)));
      if (ev.denials && ev.denials.length) {
        logEl.append(el("div", { class: "notice", text: t("console.denied", { tools: [...new Set(ev.denials)].join(", ") }) }));
      }
    }
  }
  while (logEl.childNodes.length > MAX_LOG_NODES) logEl.firstChild.remove();
  if (stick) scrollLog();
}

function pushEvent(ev, persist) {
  if (ev.session_id) con.sessionId = ev.session_id;
  if (ev.kind !== "session") { renderEvent(ev); con.transcript.push(ev); }
  if (persist !== false) saveConsole();
}

function notifyDone(ev) {
  const title = (ev.is_error ? t("notify.error") : t("notify.done")) + " · Jobdeck";
  if (document.hidden) {
    clearInterval(titleTimer);
    let on = true;
    document.title = title;
    titleTimer = setInterval(() => { on = !on; document.title = on ? title : baseTitle(); }, 1000);
  }
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification(title); } catch (e) { /* not available */ }
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { clearInterval(titleTimer); titleTimer = null; document.title = baseTitle(); }
});

function connectionLost() {
  if (con.es) con.es.close();
  con.es = null; con.finished = true;
  pushEvent({ kind: "info", key: "console.lost", error: true });
  setStatus("err");
}

function connect(runId, since, opts) {
  if (con.es) con.es.close();
  if (since === 0) con.runStart = con.transcript.length;  // where this run's events begin, to replay without duplicates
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
      store(sessionStorage, "ajs-last-run", runId);
      saveConsoleNow();
      setStatus(ev.is_error ? "err" : "ok");
      if (!con.replay) notifyDone(ev);
      refreshData();
      if (profileRunEnded) profileRunEnded();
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
      if (con.finished || con.es !== es) return;
      if (con.count === 0) con.transcript.length = con.runStart;
      connect(runId, con.count, { replay: con.replay });
    }, 1500);
  };
}

// Resolves to true when a run was started.
async function startRun(command, args, opts) {
  if (con.starting) return false;
  con.starting = true; updateSend();
  try {
    if (!notifAsked && "Notification" in window && Notification.permission === "default") {
      notifAsked = true;
      try { Notification.requestPermission(); } catch (e) { /* ignore */ }
    }
    const body = { command, args };
    if (opts && opts.sessionId) body.session_id = opts.sessionId;
    const r = await api("POST", "/api/run", body);
    location.hash = "#claude";
    con.retries = 0;
    connect(r.run_id, 0);  // the prompt label arrives as the first event of the stream
    return true;
  } catch (e) {
    toast(errMsg(e), true);
    return false;
  } finally {
    con.starting = false; updateSend();
  }
}

// ---- history
let historyBody = null;
function renderHistory() {
  if (!historyBody) return;
  clear(historyBody);
  const info = data.runs;
  historyBody.append(el("p", { class: "muted", text: t("history.total", { amount: money(info.total_cost_usd) }) }));
  if (!info.runs.length) { historyBody.append(el("p", { class: "muted", text: t("history.none") })); return; }
  const when = new Intl.DateTimeFormat(getLang(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const rows = info.runs.map((r) => {
    const label = friendlyLabel(r.label || r.command || "");
    const started = new Date(r.started);
    return el("tr", {},
      el("td", { class: "nowrap", text: Number.isNaN(started.getTime()) ? "" : when.format(started) }), el("td", { class: "wrap-any", text: label }),
      el("td", { text: r.is_error ? t("console.error") : t("console.done") }),
      el("td", { text: typeof r.cost_usd === "number" ? money(r.cost_usd) : "—" }),
      el("td", {}, r.session_id ? button(t("history.continue"), () => {
        if (con.running) { toast(t("console.wait"), "warn"); return; }
        con.sessionId = r.session_id;
        pushEvent({ kind: "info", key: "history.selected", vars: { label } });
        inputEl.focus();
      }, "small", { "data-key": "run-" + r.run_id, "aria-label": t("history.continue") + ": " + label }) : null));
  });
  historyBody.append(table([t("history.h_date"), t("history.h_task"), t("history.h_status"), t("history.h_cost"), ""], rows));
}

function renderPermissions() {
  if (!permBody) return;
  clear(permBody);
  const h = data.health;
  if (!h || !Array.isArray(h.allowed_tools)) return;
  add(permBody, el("p", { text: t("perm.intro") }),
    el("p", { text: t("perm.budget", { amount: money(h.max_budget_usd) }) }),
    el("details", {}, el("summary", { text: t("perm.list") }), el("ul", {}, h.allowed_tools.map((x) => el("li", {}, el("code", { text: x }))))),
    el("p", { class: "muted", text: t("perm.denied") }));
}

function emptyLog() { clear(logEl).append(el("p", { id: "log-empty", class: "muted", text: t("console.empty") })); toolGroup = null; }

function buildClaude() {
  const root = $("tab-claude");
  statusPill = el("span", { class: "pill", role: "status", text: t("console.ready") });
  stopBtn = button(t("console.stop"), async () => {
    if (!con.runId) return;
    stopBtn.disabled = true;
    try { await api("POST", `/api/run/${encodeURIComponent(con.runId)}/stop`); } catch (e) { toast(errMsg(e), true); }
    stopBtn.disabled = false;
  }, "danger small hidden");
  const newBtn = button(t("console.new"), () => {
    if (con.running) { toast(t("console.wait"), "warn"); return; }
    con.sessionId = null; con.transcript = []; con.runStart = 0; emptyLog(); saveConsoleNow(); setStatus("idle"); inputEl.focus();
  });
  logEl = el("div", { id: "log", tabindex: "0", role: "region", "aria-label": t("console.log") });
  historyBody = el("div", {});
  permBody = el("div", {});
  inputEl = el("textarea", { "aria-label": t("console.placeholder"), placeholder: t("console.placeholder") });
  sendBtn = button(t("console.send"), async () => {
    const raw = inputEl.value;
    const text = raw.trim();
    if (!text || sendBtn.disabled) return;
    const ok = con.sessionId ? await startRun("reply", text, { sessionId: con.sessionId }) : await startRun("custom", text);
    if (ok && inputEl.value === raw) inputEl.value = "";  // if it did not start, the message is still there
  }, "primary");
  inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendBtn.click(); });
  add(root, el("h2", { text: t("nav.claude") }),
    el("div", { class: "console" },
      el("div", { class: "console-head" }, statusPill, stopBtn, newBtn, el("span", { class: "muted", text: t("console.hint") })),
      logEl, el("div", { class: "composer" }, inputEl, sendBtn)),
    el("details", { class: "history" }, el("summary", { text: t("history.title") }), historyBody),
    el("details", { class: "history" }, el("summary", { text: t("perm.title") }), permBody));
  setStatus("idle");
  emptyLog();

  // Restore the previous transcript; reattach to an active run (its events replay from 0), or replay a
  // finished run that was never shown to the end in this tab.
  api("GET", "/api/run/current").then((cur) => {
    const active = cur.run_id && cur.active && !cur.finished;
    const missed = cur.run_id && !active && cur.run_id !== store(sessionStorage, "ajs-last-run");
    restoreTranscript(active || missed ? cur.run_id : null);
    if (active || missed) connect(cur.run_id, 0, { replay: !active });
  }).catch(() => restoreTranscript(null));
}

// replayId: a run about to be replayed from its first event, so its saved events are left out.
function restoreTranscript(replayId) {
  try {
    const s = JSON.parse(store(sessionStorage, "ajs-console") || "{}");
    con.sessionId = s.sessionId || null;
    con.runId = s.runId || null;
    con.runStart = s.runStart || 0;
    let events = s.transcript || [];
    if (replayId && replayId === s.runId) events = events.slice(0, con.runStart);
    for (const ev of events) pushEvent(ev, false);
  } catch (e) { /* ignore corrupted storage */ }
}

// ---------------------------------------------------------------- init
function initLanguage() {
  applyStaticTranslations();
  const sel = $("lang-select");
  sel.value = getLang();
  sel.addEventListener("change", async () => {
    const lang = sel.value;
    if (profileDirty) {
      sel.value = getLang();
      if (!await askConfirm(t("profile.unsaved"), t("profile.discard"), t("profile.discard_ok"))) return;
      profileDirty = false;
    }
    setLang(lang);
    location.reload();  // simplest way to re-render every tab
  });
}

$("skip-link").addEventListener("click", (e) => { e.preventDefault(); $("main-content").focus(); });
initLanguage();
buildProfile();
buildClaude();
showTab();
refreshData();

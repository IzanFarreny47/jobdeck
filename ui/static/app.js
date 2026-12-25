"use strict";
// All untrusted text (postings, tracker notes, Claude output) is rendered with textContent only.
// i18n.js (loaded first) provides t(id, vars), hasMessage(id), getLang() and setLang().

const TABS = ["home", "jobs", "applications", "mail", "documents", "profile", "claude"];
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
const narrow = () => window.matchMedia("(max-width: 1180px)").matches;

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
function deadlineChip(value) {
  const n = daysUntil(value);
  if (n === null) return chip(String(value));
  if (n > SOON_DAYS) return chip(t("jobs.closes", { date: fmtDay(value) }));
  return chip(deadlineText(n), n < 0 ? "" : n < 1 ? "c-bad" : "c-warn", fmtDay(value));
}

// Icons are 24px line drawings; the content security policy allows no inline styles, so CSS sets size and colour.
const ICONS = {
  mail: "M4 6h16v12H4zM4 7l8 6 8-6", star: "m12 4 2.4 5 5.600.7-4.100 3.800 1.100 5.500-5-2.800-5 2.800 1.100-5.500L4 9.700 9.600 9z",
  send: "M20 4 3.500 10.500l6.500 3 3 6.500zM10 13.500l4-4", talk: "M4 5.500h16v11h-8L7.500 20v-3.500H4z", clock: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M12 8v4.500l3 2",
  cards: "M10 4h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M5.500 6.500 4 7l3 12", check: "m5 12.500 4.500 4.500L19 7.500", dash: "M6 12h12",
  system: "M4 5h16v11H4zM9 20h6M12 16v4", light: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M18.700 5.300l-1.400 1.400M6.700 17.300l-1.400 1.400",
  dark: "M19.500 14.500A8 8 0 0 1 9.500 4.500a8 8 0 1 0 10 10z", spark: "M12 3c.9 5.200 3.800 8.100 9 9-5.200.9-8.100 3.800-9 9-.9-5.200-3.800-8.100-9-9 5.200-.9 8.100-3.800 9-9z",
};
function svgNode(tag, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}
function svg(name) {
  const s = svgNode("svg", { viewBox: "0 0 24 24", class: "icon" + (name === "spark" ? " spark" : ""), "aria-hidden": "true" });
  s.append(svgNode("path", { d: ICONS[name] }));
  return s;
}

function button(text, onclick, cls, extra) { return el("button", { type: "button", class: cls === undefined ? "small" : cls, text, onclick, ...extra }); }
// Every button that starts Claude carries the same mark.
const claudeButton = (text, props) => el("button", { type: "button", title: t("claude.uses"), ...props }, svg("spark"), text);
// Secondary options stay folded; what is open survives a re-render.
const openDisclosures = new Set();
function disclosure(key, label, ...children) {
  return el("details", { class: "disclosure", open: openDisclosures.has(key),
    ontoggle: (e) => { if (e.target.open) openDisclosures.add(key); else openDisclosures.delete(key); } },
    el("summary", { "data-key": "open-" + key, text: label }), children);
}
function extLink(url, text, cls, extra) {
  if (!isHttp(url)) return null;
  return el("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: cls || "btn small", text, ...extra });
}
function fileLink(path, text, extra) {
  return el("a", { href: fileUrl(path), target: "_blank", rel: "noopener noreferrer", class: "btn small", text, ...extra });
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
  return document.activeElement === node;  // false when it is hidden
}
const focusHeading = () => { const h = $("tab-" + currentTab()).querySelector("h2"); if (h) h.focus({ preventScroll: true }); };

// ---------------------------------------------------------------- toast and dialogs
let toastTimer = null;
function hideToast() { clearTimeout(toastTimer); const b = clear($("toast")); b.className = "toast empty-toast"; }
// kind: true = error (stays until dismissed), "warn", or nothing. action: {text, onclick, stay}
function toast(msg, kind, action) {
  const box = clear($("toast"));
  box.className = "toast" + (kind === true ? " error" : kind === "warn" ? " warn" : "");
  add(box, el("span", { text: msg }),
    action ? button(action.text, () => { hideToast(); action.onclick(); }) : null,
    kind === true || action ? button("×", hideToast, "small", { "aria-label": t("common.close") }) : null);
  clearTimeout(toastTimer);
  if (kind !== true && !(action && action.stay)) toastTimer = setTimeout(hideToast, action ? 12000 : 5000);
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
      el("div", { class: "modal-head" }, el("h3", { id: "modal-title", text: title }), button(opts.closeText || t("common.close"), () => m.close())),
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

function table(headers, rows, cls) {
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
  if (!titleNews) document.title = baseTitle();
  if (tab === "claude") scrollLog();
}
const baseTitle = () => t("nav." + currentTab()) + " - Jobdeck";
window.addEventListener("hashchange", () => {
  showTab();
  renderWorking();
  const at = document.activeElement;  // the button that brought us here may be hidden now
  if (!at || at === document.body || at.closest(".tab.hidden")) focusHeading();
});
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
    renderHome(); renderJobs(); renderApplications(); renderMail(); renderDocuments(); renderHistory(); renderPermissions();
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
  claudeButton(text, { class: cls || "", onclick: () => paidRun(command, typeof args === "function" ? args() : args, text), ...extra });

// ---------------------------------------------------------------- applying with your own CV
// Pieces, not a package: your CV as it is, a letter only if you want one. Oldest first, so the original leads.
const ownCvs = () => data.docs.filter((d) => d.kind === "upload" && d.pdf && d.pdf.startsWith("documents/cv/") && !/[,"]/.test(d.pdf))
  .sort((a, b) => String(a.modified).localeCompare(String(b.modified)));
const fullPath = (p) => (/^[A-Z]:/i.test((data.health || {}).root || "") ? (data.health.root + "/" + p).replace(/\//g, "\\") : ((data.health || {}).root || "") + "/" + p);
async function copyPath(p, text) {
  try { await navigator.clipboard.writeText(fullPath(p)); toast(text || t("send.copied")); return true; } catch (e) { toast(t("send.copy_failed", { path: fullPath(p) }), "warn"); return false; }
}
function cvPicker() {
  const cvs = ownCvs();
  const last = store(localStorage, "ajs-my-cv");
  const chosen = cvs.find((d) => d.pdf === last) || cvs[0];
  const box = cvs.length ? el("fieldset", { class: "cv-pick" }, el("legend", { text: t("send.cv") }), cvs.map((d) => {
    const radio = el("input", { type: "radio", name: "own-cv", value: d.pdf });
    radio.checked = d === chosen;
    return el("div", { class: "cv-row" }, el("label", { class: "opt" }, radio, el("span", { class: "wrap-any", text: d.name.replace(/\.pdf$/i, "") })),
      fileLink(d.pdf, t("docs.view"), { "aria-label": t("docs.view") + ": " + d.name }));
  })) : el("p", { class: "notice", text: t("send.no_cv") });
  return { box, value: () => { const r = box.querySelector("input:checked"); if (r) store(localStorage, "ajs-my-cv", r.value); return r ? r.value : null; } };
}
// job: {title, company, url, deadline, rank_score}; company and title are asked for when only the link is known
function openApply(job) {
  const pick = cvPicker();
  const url = String(job.url).trim().replace(/,/g, "%2C").replace(/"/g, "%22");
  const field = (label) => el("input", { type: "text", maxlength: "120", "aria-label": label, placeholder: label });
  const company = job.company ? null : field(t("mail.company"));
  const role = job.title ? null : field(t("mail.role"));
  const letter = el("input", { type: "checkbox", disabled: !profileReady() || con.running });
  const go = button(t("send.go"), async () => {
    const cv = pick.value();
    const who = { company: company ? company.value.trim() : job.company, role: role ? role.value.trim() : job.title };
    if (!cv) { toast(t("send.no_cv"), true); return; }
    if (!who.company || !who.role) { toast(t("send.names"), true); (company && !who.company ? company : role).focus(); return; }
    if (con.running) { toast(t("err.busy"), "warn"); return; }
    const copied = copyPath(cv, t("send.saved"));  // before the new tab takes the focus
    window.open(url, "_blank", "noopener,noreferrer");
    const wantsLetter = letter.checked;
    go.disabled = true;
    let r;
    try {
      r = await api("POST", "/api/apply", { ...who, source: url, cv, deadline: job.deadline || null, score: hasScore(job) ? Number(job.rank_score) : null });
    } catch (e) { toast(errMsg(e), true); go.disabled = false; return; }
    m.close();
    await copied;
    homeState.url = "";
    await refreshData();
    openApp(r.index);
    if (wantsLetter) await startRun("letter", url);
  }, "primary", { disabled: !ownCvs().length });
  const m = openModal(job.company ? t("send.title", { company: job.company }) : t("send.btn"), [
    job.title ? el("p", { class: "muted", text: job.title }) : null, company, role, pick.box,
    el("label", { class: "opt" }, letter, svg("spark"), el("span", { text: t("send.letter") })),
    el("p", { class: "muted", text: t("send.how") }),
    el("div", { class: "modal-actions" }, button(t("common.cancel"), () => m.close(), ""), go)]);
}
function changeCv(a) {
  const pick = cvPicker();
  const m = openModal(t("send.change_title", { company: a.company }), [pick.box, el("div", { class: "modal-actions" }, button(t("common.cancel"), () => m.close(), ""),
    button(t("profile.save"), async () => { const cv = pick.value(); if (cv && await saveApp(a, { cv })) m.close(); }, "primary", { disabled: !ownCvs().length }))]);
}

// ---------------------------------------------------------------- Home
const homeState = { url: "", focus: "", all: false, limit: "", top: "", moreSteps: false };
const STEPS_SHOWN = 5;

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
function searchJobs() {
  const f = cleanText(homeState.focus);
  if (f && !/^[\p{L}\p{N} +#-]{1,80}$/u.test(f)) { toast(t("home.focus_bad"), true); return; }
  paidRun("scrape", f, t("home.scrape"));
}
function applyFromLink() {
  const u = homeState.url.trim();
  if (!u) { toast(t("home.url_empty"), true); return; }
  if (!isHttp(u)) { toast(t("home.url_bad"), true); return; }
  openApply({ url: u });
}
const homeField = (key, props) => el("input", { "data-key": "home-" + key, value: homeState[key],
  oninput: (e) => { homeState[key] = e.target.value; }, ...props });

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
  return items.length ? el("div", { class: "panel setup" }, el("h3", { text: t("setup.title") }), el("ul", {}, items)) : null;
}

// still to decide: not in applications, not dismissed, not expired
const isOpenJob = (j) => !j.tracked_status && !["skipped", "expired"].includes(j.status);
const openForApplying = (j) => isOpenJob(j)
  && j.location_verdict !== "FAIL" && j.language_gate !== "FAIL" && !(daysUntil(j.deadline) < 0);
const isNewJob = (j) => (j.status || "new") === "new";
// scored jobs first, by score; then the quick guess made when the job was found
const fitOrder = (j) => (hasScore(j) ? 1000 + Number(j.rank_score) : { high: 3, medium: 2, low: 1 }[String(j.fit).toLowerCase()] || 0);

function nextSteps() {
  const items = [];
  const mail = mailPending();
  if (mail) items.push({ icon: "mail", text: t(mail === 1 ? "next.mail_one" : "next.mail", { n: mail }), urgent: true, go: () => goTo("mail") });
  const app = (icon, a, text, urgent) => items.push({ icon, text, urgent, go: () => openApp(a.index) });
  const by = (bucket) => data.apps.filter((a) => a.bucket === bucket);
  for (const a of by("Offer")) app("star", a, t("next.offer", { company: a.company }), true);
  for (const a of by("Drafted").filter((x) => x.deadline_days !== null && x.deadline_days >= 0).sort((x, y) => x.deadline_days - y.deadline_days)) {
    app("send", a, t("next.draft_due", { company: a.company, when: deadlineText(a.deadline_days).toLowerCase() }), a.deadline_days <= SOON_DAYS);
  }
  for (const a of by("Interview")) app("talk", a, t("next.interview", { company: a.company }));
  for (const a of by("Drafted").filter((x) => x.deadline_days === null)) app("send", a, t("next.draft", { company: a.company }));
  const strong = data.jobs.filter((j) => Number(j.rank_score) >= STRONG_SCORE && openForApplying(j));
  if (strong.length) {
    items.push({ icon: "cards", text: t(strong.length === 1 ? "next.strong_one" : "next.strong", { n: strong.length }), go: () => openJob(strong[0].key) });
  }
  const quiet = data.apps.filter((a) => a.followup_due);
  if (quiet.length) items.push({ icon: "clock", text: t(quiet.length === 1 ? "next.quiet_one" : "next.quiet", { n: quiet.length }), go: () => openApp(quiet[0].index) });
  const fresh = data.jobs.filter(isNewJob).length;
  if (fresh) items.push({ icon: "cards", text: t(fresh === 1 ? "next.new_one" : "next.new", { n: fresh }), go: () => goTo("jobs", "jobs-rank") });
  return items;
}

const signs = (items, cls, icon) => (Array.isArray(items) ? items : []).map((i) => el("div", { class: cls }, svg(icon), el("span", { text: String(i) })));

// The best undecided job, lying on top of the others.
function topCard() {
  const waiting = data.jobs.filter(openForApplying).sort((a, b) => fitOrder(b) - fitOrder(a));
  const j = waiting[0];
  if (!j) {
    return el("div", {}, el("h3", { text: t("home.top") }), el("div", { class: "empty slot" }, el("p", { text: t("home.no_top") }),
      paidButton(t("home.scrape"), "scrape", "", "primary", { disabled: !profileReady() })));
  }
  const rest = waiting.length - 1;
  const edges = rest >= 5 ? 3 : rest >= 2 ? 2 : rest;
  return el("div", {}, el("h3", { text: t("home.top") }),
    el("div", { class: "deck" },
      el("article", { class: "top-card" }, fitIndex(j, true),
        el("div", { class: "body" }, el("h4", { text: j.title || t("jobs.untitled") }),
          el("p", { class: "where", text: [j.company, j.location].filter(Boolean).join(", ") }),
          signs((j.strengths || []).slice(0, 2), "plus", "check"), signs((j.gaps || []).slice(0, 1), "minus", "dash"),
          j.deadline ? el("div", { class: "chips" }, deadlineChip(j.deadline)) : null,
          el("div", { class: "row-actions" },
            isHttp(j.url) ? button(t("send.btn"), () => openApply(j), "primary", { "data-key": "home-top-apply" }) : null,
            button(t("home.details"), () => openJob(j.key), "", { "data-key": "home-top-open" })))),
      [1, 2, 3].slice(0, edges).map((n) => el("div", { class: "edge e" + n }))),
    rest ? el("p", { class: "waiting", text: t(rest === 1 ? "home.waiting_one" : "home.waiting", { n: rest }) }) : null);
}

function pipeline() {
  const step = (n, label, go, key) => el("button", { type: "button", class: n ? "" : "zero", onclick: go, "data-key": key },
    el("span", { class: "n", text: String(n) }), el("span", { class: "w", text: label }));
  const stages = BUCKETS.filter((b) => b !== "Rejected/Closed" && (b !== "Hired" || data.apps.some((a) => a.bucket === b)));
  return el("section", { class: "section" }, el("h3", { text: t("home.pipeline") }), el("div", { class: "pipeline" },
    step(data.jobs.filter(isOpenJob).length, t("stage.jobs"), () => { jobFilters.view = "open"; renderJobs(); goTo("jobs"); }, "pipe-jobs"),
    stages.map((b) => step(data.apps.filter((a) => a.bucket === b).length, t("stage." + b), () => goTo("applications", "stage-" + b), "pipe-" + b))));
}

function renderHome() {
  const root = clear($("tab-home"));
  const started = data.overview.jobs.total || data.overview.applications.total;
  const off = { disabled: !profileReady() };
  const steps = nextSteps();
  const shown = homeState.moreSteps ? steps : steps.slice(0, STEPS_SHOWN);
  const guide = el("div", {}, el("h3", { text: t("home.first_title") }),
    el("ol", { class: "first" }, ["home.first_1", "home.first_2", "home.first_3"].map((k) => el("li", { text: t(k) }))));
  const todo = el("div", {}, el("h3", { text: t("next.title") }), !steps.length ? el("p", { class: "muted", text: t("next.none") })
    : el("ul", { class: "steps" }, shown.map((s) => el("li", { class: s.urgent ? "urgent" : "" }, el("button", { type: "button", onclick: s.go }, svg(s.icon), s.text)))),
    steps.length > shown.length ? button(t("next.more", { n: steps.length - shown.length }), () => { homeState.moreSteps = true; renderHome(); }, "quiet small") : null);
  add(root, el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.home") })), setupChecklist(),
    el("div", { class: "home-top" }, topCard(), started ? todo : guide), started ? pipeline() : null);

  const tool = (title, desc, control) => el("div", { class: "tool" }, el("div", { class: "what" }, el("h4", { text: title }), el("p", { text: desc })), control);
  const form = (submit, ...children) => el("form", { onsubmit: (e) => { e.preventDefault(); submit(); } }, children);
  root.append(el("section", { class: "section" }, el("h3", { text: t("home.tools") }),
    profileReady() ? null : el("p", { class: "notice", text: t("home.need_profile") }),
    el("div", { class: "tools" },
      tool(t("home.scrape"), t("home.scrape_d"), form(searchJobs,
        homeField("focus", { type: "text", maxlength: "80", "aria-label": t("home.focus_ph"), placeholder: t("home.focus_ph") }),
        claudeButton(t("home.scrape_btn"), { type: "submit", ...off, "data-key": "home-scrape" }))),
      tool(t("home.apply"), t("home.apply_d"), form(applyFromLink,
        homeField("url", { type: "text", inputmode: "url", "aria-label": t("home.url_ph"), placeholder: t("home.url_ph") }),
        el("button", { type: "submit", "data-key": "home-apply", text: t("send.btn") }))),
      disclosure("home-more", t("home.more_tools"),
        tool(t("home.upskill"), t("home.upskill_d"), paidButton(t("home.upskill_btn"), "upskill", "", "", off)),
        tool(t("home.report"), t("home.report_d"), paidButton(t("home.report_btn"), "html-report", "", "")),
        tool(t("home.health"), t("home.health_d"), paidButton(t("home.health"), "scrape", "health", "", off))))));
}

// ---------------------------------------------------------------- Jobs
const jobFilters = { view: "open", q: "", status: "", verdict: "", sort: "score" };
const JOB_VIEWS = { open: isOpenJob, all: () => true, skipped: (j) => j.status === "skipped" };
let selectedJob = null;
let jobRowsShown = ROWS_STEP;
let searchTimer = null;

function openJob(key) {
  Object.assign(jobFilters, { q: "", status: "", verdict: "", sort: "score" });
  if (!JOB_VIEWS[jobFilters.view](data.jobs.find((j) => j.key === key) || {})) jobFilters.view = "all";
  selectedJob = key;
  renderJobs();
  goTo("jobs", "job-" + key);
}

function renderJobs() {
  const root = clear($("tab-jobs"));
  const off = { disabled: !profileReady() };
  const fresh = data.jobs.filter(isNewJob).length;
  add(root, el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.jobs") }),
    data.jobs.length ? [paidButton(t("home.scrape"), "scrape", "", "", { ...off, "data-key": "jobs-scrape" }),
      claudeButton(fresh > 1 ? t("jobs.rank_n", { n: fresh }) : t("home.rank"), { ...off, "data-key": "jobs-rank",
        onclick: () => { const a = rankArgs(); if (a !== null) paidRun("rank", a, t("home.rank")); } })] : null));
  if (!data.jobs.length) {
    root.append(el("div", { class: "empty" }, el("p", { text: t("jobs.empty") }),
      profileReady() ? paidButton(t("home.scrape"), "scrape", "", "primary")
        : el("a", { class: "btn", href: "#home", text: t("home.need_profile") })));
    return;
  }
  const rerender = () => { jobRowsShown = ROWS_STEP; renderJobRows(); };
  const select = (key, label, options) => {
    const s = el("select", { "data-key": "jobs-" + key, "aria-label": label, onchange: (e) => { jobFilters[key] = e.target.value; rerender(); syncFilters(); } },
      options.map(([v, text]) => el("option", { value: v, text })));
    s.value = jobFilters[key];
    if (s.selectedIndex < 0) { jobFilters[key] = options[0][0]; s.value = jobFilters[key]; }
    return s;
  };
  const distinct = (field) => [...new Set(data.jobs.map((j) => j[field]).filter(Boolean))];
  const views = el("div", { class: "segmented", role: "group", "aria-label": t("jobs.views") }, Object.keys(JOB_VIEWS).map((v) =>
    button(`${t("jobs.view_" + v)} (${data.jobs.filter(JOB_VIEWS[v]).length})`, () => { jobFilters.view = v; keepFocus(renderJobs); }, "",
      { "data-key": "jobs-view-" + v, "aria-pressed": String(jobFilters.view === v) })));
  const allCb = el("input", { type: "checkbox", onchange: (e) => { homeState.all = e.target.checked; } });
  allCb.checked = homeState.all;
  const reset = button(t("jobs.clear"), () => { Object.assign(jobFilters, { status: "", verdict: "" }); renderJobs(); focusKey("open-jobs-filters"); }, "small");
  const filters = disclosure("jobs-filters", t("jobs.filters"),
    el("div", { class: "filter-row" },
      select("verdict", t("jobs.h_fit"), [["", t("jobs.all_verdicts")], ...distinct("rank_verdict").map((v) => [v, verdictLabel(v)])]),
      select("status", t("jobs.h_status"), [["", t("jobs.all_status")], ...distinct("status").map((s) => [s, jobStatusLabel(s)])]), reset));
  const syncFilters = () => {
    const n = [jobFilters.status, jobFilters.verdict].filter(Boolean).length;
    filters.firstChild.textContent = n ? t("jobs.filters_n", { n }) : t("jobs.filters");
    reset.classList.toggle("hidden", !n);
  };
  syncFilters();
  add(root, el("div", { class: "filters" }, views,
    el("input", { type: "search", "data-key": "jobs-q", "aria-label": t("jobs.search"), placeholder: t("jobs.search"), value: jobFilters.q,
      oninput: (e) => { jobFilters.q = e.target.value; clearTimeout(searchTimer); searchTimer = setTimeout(rerender, 150); } }),
    select("sort", t("jobs.sort"), [["score", t("jobs.sort_score")], ["deadline", t("jobs.sort_deadline")], ["seen", t("jobs.sort_seen")]])),
    el("div", { class: "row-actions" }, filters,
      disclosure("jobs-options", t("home.rank") + ": " + t("home.options").toLowerCase(), el("div", { class: "filter-row" },
        el("label", { class: "opt" }, allCb, t("home.rank_all")),
        el("label", { class: "opt" }, t("home.rank_limit"), homeField("limit", { type: "number", min: "1", max: "100", class: "num-input", placeholder: "10" })),
        el("label", { class: "opt" }, t("home.rank_top"), homeField("top", { type: "number", min: "1", max: "50", class: "num-input", placeholder: "5" }))))),
    el("div", { class: "split", id: "jobs-split", onkeydown: jobKeys },
      el("div", { class: "main" }, el("p", { class: "muted", id: "jobs-count", role: "status" }), el("div", { id: "jobs-main" })),
      el("section", { id: "job-detail", tabindex: "-1", "aria-label": t("jobs.detail") })));
  renderJobRows();
  renderJobDetail();
}

function filteredJobs() {
  const q = jobFilters.q.trim().toLowerCase();
  const jobs = data.jobs.filter((j) => JOB_VIEWS[jobFilters.view](j) &&
    (!q || [j.title, j.company, j.location].join(" ").toLowerCase().includes(q)) &&
    (!jobFilters.status || j.status === jobFilters.status) &&
    (!jobFilters.verdict || j.rank_verdict === jobFilters.verdict));
  if (jobFilters.sort === "deadline") {
    // open deadlines first, soonest on top; then no deadline; then closed
    const rank = (j) => { const n = daysUntil(j.deadline); return n === null ? 1e6 : n < 0 ? 2e6 - n : n; };
    jobs.sort((a, b) => rank(a) - rank(b));
  } else if (jobFilters.sort === "seen") {
    jobs.sort((a, b) => String(b.first_seen || "").localeCompare(String(a.first_seen || "")));
  } else jobs.sort((a, b) => fitOrder(b) - fitOrder(a));
  return jobs;
}

function jobChips(j) {
  return [
    j.tracked_status ? chip(t("jobs.tracked", { status: statusLabel(j.tracked_status) }), "c-info") : null,
    !j.tracked_status && j.status && j.status !== "ranked" && !(isNewJob(j) && !hasScore(j)) ? chip(jobStatusLabel(j.status)) : null,
    j.location_verdict === "FAIL" ? chip(t("jobs.location_fail"), "c-bad") : j.location_verdict === "FLAG" ? chip(t("jobs.location_flag"), "c-warn") : null,
    j.language_gate === "FAIL" ? chip(t("jobs.language_fail"), "c-bad") : j.language_gate === "FLAG" ? chip(t("jobs.language_flag"), "c-warn") : null,
    guardKind(j.guard) === "warn" ? chip(t("jobs.guard_chip"), "c-bad") : null,
  ].filter(Boolean);
}

const hasScore = (j) => j.rank_score !== undefined && j.rank_score !== null && j.rank_score !== "";
// Score and one word, like the corner of a playing card. Dashed while the job has only a quick guess.
function fitIndex(j, big) {
  const cls = "index" + (big ? " big" : "");
  if (hasScore(j)) {
    const n = Number(j.rank_score);
    const verdict = String(j.rank_verdict || "");
    const word = hasMessage("short." + verdict) ? t("short." + verdict) : verdict;
    const colour = { "Strong Fit": "f-good", "Good Fit": "f-info", "Moderate Fit": "f-warn", "Weak Fit": "f-low", "Poor Fit": "f-low" }[verdict]
      || (n >= STRONG_SCORE ? "f-good" : n >= 60 ? "f-info" : n >= 45 ? "f-warn" : "f-low");
    return el("div", { class: cls + " " + colour, title: verdict ? verdictLabel(verdict) : null },
      el("span", { class: "n", text: String(j.rank_score) }), el("span", { class: "w", text: word }));
  }
  const fit = String(j.fit || "").toLowerCase();
  const guess = hasMessage("fit." + fit);
  return el("div", { class: cls + " guess", title: guess ? t("jobs.guess", { fit: t("fit." + fit) }) : null },
    el("span", { class: "w", text: guess ? t("short." + fit) : t("short.none") }), guess ? el("span", { class: "small-text", text: t("short.none").toLowerCase() }) : null);
}

const isWide = () => !narrow();
function selectJob(key) {
  selectedJob = key;
  document.querySelectorAll("#jobs-main [data-job]").forEach(markRow);
  renderJobDetail();
  if (key && narrow()) { $("main-content").scrollIntoView(); $("job-detail").focus({ preventScroll: true }); }
}
function closeJob() {
  const k = selectedJob;
  selectJob(null);
  if (!focusKey("job-" + k)) focusHeading();
}
function markRow(row) {
  const on = row.dataset.job === selectedJob;
  row.classList.toggle("selected", on);
  row.querySelector(".row-title").setAttribute("aria-pressed", String(on));
}

// Quick triage from the list or the open job. No key starts Claude.
function jobKeys(e) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest("input, select, textarea, summary")) return;
  const rows = [...document.querySelectorAll("#jobs-main [data-job]")];
  const row = e.target.closest("[data-job]");
  const key = row ? row.dataset.job : selectedJob;
  const job = data.jobs.find((j) => j.key === key);
  const k = e.key.toLowerCase();
  if ((k === "arrowdown" || k === "arrowup") && row) {
    const next = rows[rows.indexOf(row) + (k === "arrowdown" ? 1 : -1)];
    if (next) { if (selectedJob && isWide()) selectJob(next.dataset.job); next.querySelector(".row-title").focus(); }
  } else if (k === "x" && job && job.status !== "skipped") setJobStatus(key, "skipped");
  else if (k === "o" && job && isHttp(job.url)) window.open(job.url, "_blank", "noopener,noreferrer");
  else if (k === "escape" && selectedJob) closeJob();
  else return;
  e.preventDefault();
}

function renderJobRows() {
  const main = $("jobs-main");
  if (!main) return;
  clear(main);
  const jobs = filteredJobs();
  $("jobs-count").textContent = jobs.length ? t(jobs.length === 1 ? "jobs.count_one" : "jobs.count", { n: jobs.length })
    : t(jobFilters.view === "open" && !jobFilters.q && !jobFilters.status && !jobFilters.verdict ? "jobs.none_open" : "jobs.no_match");
  if (!jobs.length) return;
  const rows = jobs.slice(0, jobRowsShown).map((j) => {
    const chips = jobChips(j);
    const row = el("li", { class: "job", "data-job": j.key, onclick: () => { if (!String(window.getSelection())) selectJob(j.key); } }, fitIndex(j),
      el("div", { class: "body" }, el("button", { type: "button", class: "row-title", "data-key": "job-" + j.key, text: j.title || t("jobs.untitled") }),
        el("div", { class: "muted", text: [j.company, j.location].filter(Boolean).join(", ") }),
        chips.length ? el("div", { class: "chips" }, chips) : null),
      j.deadline ? el("div", { class: "when" }, deadlineChip(j.deadline)) : null);
    markRow(row);
    return row;
  });
  add(main, el("ul", { class: "job-list" }, rows),
    jobs.length > jobRowsShown ? button(t("jobs.more", { n: jobs.length - jobRowsShown }), () => {
      const first = jobs[jobRowsShown].key;
      jobRowsShown += ROWS_STEP; renderJobRows(); focusKey("job-" + first);
    }, "more-rows") : null, el("p", { class: "muted keys", text: t("jobs.keys") }));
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
  const block = (title, body) => (body && body.length ? el("div", { class: "block" }, el("h4", { text: title }), body) : null);
  const gate = (verdict, note) => (["FAIL", "FLAG"].includes(verdict)
    ? [el("p", { text: t(verdict === "FAIL" ? "jobs.gate_fail" : "jobs.gate_flag") }), note ? el("p", { class: "muted", text: note }) : null] : null);
  const guard = guardKind(j.guard);
  const facts = [j.employment_type ? cleanText(String(j.employment_type).replace(/_/g, " ")) : null,
    j.posted_date ? t("jobs.posted", { date: fmtDay(j.posted_date) }) : null, j.first_seen ? t("jobs.seen_on", { date: fmtDay(j.first_seen) }) : null,
    j.portal ? String(j.portal).replace(/-search$/, "") : null].filter(Boolean);
  const ready = { disabled: !profileReady() };
  const evaluate = isHttp(j.url) ? paidButton(t("jobs.evaluate"), "evaluate", j.url, "", { ...ready, "data-key": "job-evaluate" }) : null;
  const tailored = isHttp(j.url) ? paidButton(t(j.tracked_status ? "jobs.apply_again" : "jobs.apply"), "apply", j.url, "", { ...ready, "data-key": "job-tailored" }) : null;
  const scored = hasScore(j);
  add(box,
    button(t("jobs.back"), closeJob, "small back"),
    el("div", { class: "detail-head" }, fitIndex(j, true),
      el("div", { class: "body" }, el("h3", { class: "detail-title", text: j.title || t("jobs.untitled") }),
        el("p", { class: "muted", text: [j.company, j.location].filter(Boolean).join(", ") })),
      button("×", closeJob, "small quiet", { "aria-label": t("common.close") })),
    el("div", { class: "chips" }, j.deadline ? deadlineChip(j.deadline) : null, facts.map((f) => chip(f))),
    guard === "warn" ? el("div", { class: "notice bad", text: t("jobs.guard_warn") }) : null,
    guard === "unchecked" ? el("p", { class: "muted", text: t("jobs.guard_unchecked") }) : null,
    j.tracked_status ? el("div", { class: "notice info" }, t("jobs.tracked", { status: statusLabel(j.tracked_status) })) : null,
    el("div", { class: "row-actions" },
      j.tracked_status ? button(t("jobs.view_app"), () => openApp(j.tracked_index), "primary")
        : isHttp(j.url) ? button(t("send.btn"), () => openApply(j), "primary", { "data-key": "job-apply" }) : null,
      extLink(j.url, t("jobs.open"), "btn"), scored ? null : evaluate,
      button(t(j.status === "skipped" ? "jobs.restore" : "jobs.skip"), () => setJobStatus(j.key, j.status === "skipped" ? "new" : "skipped"), "", { "data-key": "job-skip" })),
    tailored ? disclosure("job-more", t("common.more"), el("div", { class: "row-actions" }, scored ? evaluate : null, tailored)) : null,
    block(t("jobs.strengths"), signs(j.strengths, "plus", "check")), block(t("jobs.gaps"), signs(j.gaps, "minus", "dash")),
    block(t("jobs.languages"), gate(j.language_gate, j.language_note)), block(t("jobs.location"), gate(j.location_verdict, j.location_note)));
}

// After dismissing a job the next one takes its place, so a pile can be worked through without going back.
async function setJobStatus(key, status) {
  const list = filteredJobs().map((j) => j.key);
  const at = list.indexOf(key);
  const wasOpen = selectedJob !== null;
  try {
    await api("POST", "/api/jobs/" + encodeURIComponent(key) + "/status", { status });
  } catch (e) { toast(errMsg(e), true); return; }
  const job = data.jobs.find((j) => j.key === key);
  if (job) job.status = status;
  if (status === "skipped") {
    toast(t("jobs.skipped"), null, { text: t("common.undo"), onclick: () => setJobStatus(key, "new") });
  } else { toast(t("jobs.restored")); selectedJob = key; }
  const left = filteredJobs().map((j) => j.key);
  let target = key;
  if (!left.includes(key)) target = at < 0 ? null : list.slice(at + 1).find((k) => left.includes(k)) || left[left.length - 1] || null;
  selectedJob = wasOpen || status !== "skipped" ? target : null;
  renderJobs();
  if (currentTab() === "jobs" && !(target && focusKey("job-" + target))) { if (selectedJob) $("job-detail").focus(); else focusHeading(); }
  await refreshData();
}

// ---------------------------------------------------------------- Applications
const pendingStatus = new Map();  // status picked but not saved yet, kept across re-renders
const appId = (a) => [a.index, a.date, a.company, a.role].join("|");

async function saveApp(a, change) {
  try {
    const r = await api("PUT", "/api/applications",
      { index: a.index, date: a.date, company: a.company, role: a.role, prev_status: a.status, ...change });
    pendingStatus.delete(appId(a));
    toast(change.cv ? t("send.changed") : change.note ? t("apps.note_saved") : r.date_updated ? t("apps.status_sent", { date: fmtDay(r.date_updated) }) : t("apps.status_updated"));
    await refreshData();
    if (change.status && !focusKey("app-" + a.index)) focusHeading();  // it may have moved to the folded "closed" group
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
        button(t("docs.view"), () => clear(viewer).append(fileViewer(f.path, f.name)), "small", { "aria-label": t("docs.view") + " " + f.name }))))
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
  return el("li", {}, el("div", {}, el("span", { class: "muted nowrap", text: fmtDay(m.date) }), " ", el("strong", { text: signalLabel(m.signal) })),
    el("div", { text: m.summary || m.subject }), m.summary ? el("div", { class: "muted small-text", text: m.subject }) : null,
    el("div", { class: "mail-meta small-text" }, el("span", { text: t("mail.from", { name: m.from }) }), gmailLink(m), extra));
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
    return el("li", {}, el("strong", { text: t("mail.proposal", { company: a.company, role: a.role, from: statusLabel(String(a.status).toLowerCase()).toLowerCase(), to: statusLabel(p.status).toLowerCase() }) }),
      el("div", { class: "mail-meta" }, el("span", { text: fmtDay(m.date) }), el("span", { text: m.summary || m.subject }), gmailLink(m)),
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
    // linked with the button, not on change: arrow keys fire "change" on every step
    const link = button(t("mail.assign_btn"), () => {
      const a = data.apps[Number(pick.value)];
      if (a) mailAction({ action: "assign", ids: ids(g), index: a.index, company: a.company, role: a.role }, t("mail.assigned", { company: a.company }));
    }, "primary small hidden");
    const pick = data.apps.length ? el("select", { "data-key": "mail-to-" + id, "aria-label": t("mail.assign"), onchange: () => link.classList.toggle("hidden", !pick.value) },
      el("option", { value: "", text: t("mail.assign") }), data.apps.map((a) => el("option", { value: String(a.index), text: a.company + ", " + a.role }))) : null;
    return el("li", {}, el("div", { class: "found-head" }, el("label", { class: "tick" }, cb),
      el("div", { class: "grow" }, g.company ? el("strong", { text: g.company }) : input("company", t("mail.company")), " ", g.role ? el("span", { text: g.role }) : input("role", t("mail.role"))),
      el("span", { class: "chip c-info", text: statusLabel(g.status) }), pick, link,
      g.company && g.role && !["rejected", "hired"].includes(g.status) ? button(t("close.btn"), () => askClosed(g.company, g.role, g.status === "offer", (status) =>
        mailAction({ action: "create", groups: [{ ids: ids(g), company: g.company, role: g.role, status }] }, t("close.done", { company: g.company }))),
      "small", { "data-key": "mail-close-" + id, "aria-label": `${t("close.btn")}: ${g.company}, ${g.role}` }) : null,
      button(t("mail.ignore"), () => mailAction({ action: "ignore", ids: ids(g) }, t("mail.ignored")), "small", { "aria-label": t("mail.ignore") + ": " + (g.company || g.messages[0].subject) })),
      !g.company || !g.role ? el("ol", { class: "timeline small-text" }, g.messages.map((m) => mailLine(m)))
        : el("details", { class: "small-text" }, el("summary", { text: t(g.messages.length === 1 ? "mail.n_one" : "mail.n", { n: g.messages.length }) }),
        el("ol", { class: "timeline" }, g.messages.map((m) => mailLine(m)))));
  });
  count();
  return [el("h3", { text: t("mail.found_title") }), el("p", { class: "muted", text: t("mail.found_hint") }), el("ul", { class: "mail-list" }, rows), create];
}

const mailPending = () => data.mail.proposals.length + data.mail.unassigned.length;
function renderMail() {
  const root = clear($("tab-mail"));
  const n = mailPending();
  const badge = $("mail-badge");
  badge.classList.toggle("hidden", !n);
  badge.replaceChildren(String(n), el("span", { class: "sr-only", text: " " + t("mail.pending") }));
  const proposals = mailProposals().filter(Boolean);
  const found = mailFound();
  add(root, el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.mail") }),
    data.mail.last_check ? el("span", { class: "muted", text: t("mail.last", { date: fmtDay(data.mail.last_check) }) }) : null,
    paidButton(t("mail.check"), "mail", getLang, n ? "" : "primary", { "data-key": "mail-check" })),
    el("p", { class: "muted", text: t("mail.hint") }),
    proposals.length ? el("section", { class: "panel mail-panel" }, el("h3", { text: t("mail.title") }), el("ul", { class: "mail-list" }, proposals)) : null,
    found ? el("section", { class: "panel mail-panel" }, found) : null,
    n ? null : el("div", { class: "empty section" }, el("p", { text: t(data.mail.last_check ? "mail.none" : "mail.never") }),
      el("a", { class: "btn", href: "#applications", text: t("nav.applications") })));
}

// Two clicks to close an application: the reason keeps the rejection figures right.
function askClosed(company, role, offer, onpick) {
  const m = openModal(t("close.title", { company }), [el("p", { class: "muted", text: role }), el("p", { text: t("close.why") }),
    el("div", { class: "choices" }, ["rejected", "no_response", offer ? "offer_declined" : "withdrawn"].map((s) =>
      button(t("close." + s), () => { m.close(); onpick(s); }, "")))], { closeText: t("common.cancel") });
}
function closeApp(a) {
  askClosed(a.company, a.role, a.bucket === "Offer", async (status) => {
    if (!await saveApp(a, { status })) return;
    // a draft gets a new date when it closes, so going back is left to the status menu
    const back = data.apps[a.index];
    toast(t("close.done", { company: a.company }), null, a.bucket === "Drafted" || !back ? null
      : { text: t("common.undo"), onclick: () => saveApp(back, { status: a.status.trim().toLowerCase().replace(/ /g, "_") }) });
  });
}

let closedOpen = false;
function openApp(index) {
  const a = data.apps[index];
  if (a && a.bucket === "Rejected/Closed") { closedOpen = true; renderApplications(); }
  goTo("applications", "app-" + index);
}

function appCard(a) {
  const target = cleanText(`${a.company} ${a.role}`);
  const named = (text) => ({ "aria-label": `${text}: ${a.company}, ${a.role}` });
  const notes = splitNotes(a.notes);
  const waiting = ["Drafted", "Active"].includes(a.bucket);
  const note = button(t("apps.note"), () => openNote(a), "small", { "data-key": "app-note-" + a.index, ...named(t("apps.note")) });
  const files = [a.cv_pdf ? fileLink(a.cv_pdf, t("apps.cv"), named(t("apps.cv"))) : null, a.cover_pdf ? fileLink(a.cover_pdf, t("apps.cover"), named(t("apps.cover"))) : null];
  const interview = paidButton(t("apps.interview"), "interview", target, "small", { "data-key": "app-interview-" + a.index, ...named(t("apps.interview")) });
  const letter = !a.cover_pdf && a.bucket === "Drafted" && isHttp(a.source) ? paidButton(t("send.write_letter"), "letter", a.source, "small", { disabled: !profileReady(), "data-key": "app-letter-" + a.index, ...named(t("send.write_letter")) }) : null;
  if (a.bucket === "Drafted") {
    files.unshift(button(t("send.sent"), () => saveApp(a, { status: "applied" }), "primary small", { "data-key": "app-sent-" + a.index, ...named(t("send.sent")) }));
    files.push(letter);
  }
  const first = a.bucket === "Drafted" ? files : a.bucket === "Interview" ? [interview] : [note];
  const rest = [first === files ? null : [files, letter], first.includes(note) ? null : note,
    a.cv_pdf && waiting ? button(t("send.copy"), () => copyPath(a.cv_pdf), "small", named(t("send.copy"))) : null,
    a.cover_pdf && waiting ? button(t("send.copy_letter"), () => copyPath(a.cover_pdf), "small", named(t("send.copy_letter"))) : null,
    waiting ? button(t(a.cv_pdf ? "send.change" : "send.choose"), () => changeCv(a), "small", { "data-key": "app-cv-" + a.index, ...named(t(a.cv_pdf ? "send.change" : "send.choose")) }) : null,
    a.folder ? button(t("apps.folder"), () => openFolder(a), "small", { "data-key": "app-folder-" + a.index, ...named(t("apps.folder")) }) : null,
    extLink(a.source, t("jobs.open"), "btn small", named(t("jobs.open"))), first.includes(interview) ? null : interview,
    paidButton(t("apps.outcome"), "outcome", target, "small", { "data-key": "app-outcome-" + a.index, ...named(t("apps.outcome")) })];
  return el("article", { class: "app" },
    el("div", {}, el("h4", { text: a.role }), el("div", { class: "company", text: a.company }),
      a.date ? el("div", { class: "muted", text: t(a.bucket === "Drafted" ? "apps.draft_on" : "apps.sent_on", { date: fmtDay(a.date) }) }) : null,
      a.contact_person ? el("div", { class: "muted", text: t("apps.contact", { name: a.contact_person }) }) : null),
    (waiting && a.deadline) || a.followup_due ? el("div", { class: "chips" }, waiting && a.deadline ? deadlineChip(a.deadline) : null,
      a.followup_due ? chip(t("apps.quiet", { n: a.days_quiet }), "c-warn", t("apps.quiet_title")) : null) : null,
    statusEditor(a), timeline(a),
    notes.length === 1 ? el("p", { class: "small-text", text: notes[0] })
      : notes.length ? el("details", { class: "small-text" }, el("summary", { text: notes[notes.length - 1] }), notesList(a.notes)) : null,
    el("div", { class: "row-actions" }, first,
      ["Rejected/Closed", "Hired"].includes(a.bucket) ? null : button(t("close.btn"), () => closeApp(a), "small", { "data-key": "app-close-" + a.index, ...named(t("close.btn")) })),
    disclosure("app-" + appId(a), t("common.more"), el("div", { class: "row-actions" }, rest)));
}

function renderApplications() {
  const root = clear($("tab-applications"));
  add(root, el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.applications") }),
    el("a", { class: "btn", href: "#mail", "data-key": "apps-mail" }, svg("mail"), mailPending() ? t("apps.mail_n", { n: mailPending() }) : t("nav.mail"))));
  if (!data.apps.length) {
    const found = data.mail.unassigned.length;
    root.append(el("div", { class: "empty section" }, el("p", { text: found ? t("apps.empty_mail", { n: found }) : t("apps.empty") }),
      found ? el("a", { class: "btn primary", href: "#mail", text: t("apps.see_mail") }) :
      el("a", { class: "btn primary", href: data.jobs.length ? "#jobs" : "#home", text: data.jobs.length ? t("apps.see_jobs") : t("nav.home") })));
    return;
  }
  const board = el("div", { class: "board" });  // one column per stage in use; a lone stage takes the full width
  root.append(board);
  for (const b of ["Drafted", "Active", "Interview", "Offer", "Hired", "Rejected/Closed"]) {
    const apps = data.apps.filter((a) => a.bucket === b);
    if (!apps.length) continue;
    const closed = b === "Rejected/Closed";
    const head = [el("h3", { text: t("stage." + b), tabindex: closed ? null : "-1", "data-key": closed ? null : "stage-" + b }), " ", el("span", { class: "n", text: String(apps.length) })];
    const grid = el("div", { class: "app-grid" }, apps.map(appCard));
    (closed ? root : board).append(closed
      ? el("details", { class: "stage", open: closedOpen, ontoggle: (e) => { closedOpen = e.target.open; } }, el("summary", { class: "stage-head-closed", "data-key": "stage-" + b }, head), grid)
      : el("section", { class: "stage s-" + b }, el("div", { class: "stage-head" }, head), grid));
  }
  root.append(el("section", { class: "section" }, disclosure("apps-more", t("common.more"), el("div", { class: "row-actions" },
    paidButton(t("apps.followups"), "outcome", "followup", ""), paidButton(t("apps.stale"), "outcome", "stale", "")))));
}

// ---------------------------------------------------------------- Documents
let preview = null;  // {path, modified, node}
let compilingPath = null;
const compileLogs = {};
const isExample = (d) => !!d.template;

// main_acme_data_analyst -> "Acme data analyst"; the file name stays as the tooltip
function prettyName(d) {
  if (isExample(d)) return t("docs.example");
  if (d.kind === "upload") return d.name;
  if (d.name === "main_example") return t("docs.base_cv");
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
        + (wrong ? ". " + t(d.kind === "cv" ? "docs.cv_pages" : "docs.cover_pages") : ""), wrong ? "warn" : null);
    }
  } catch (e) { toast(errMsg(e), true); }
  compilingPath = null;
  await refreshData();
}
function openLog(d) {
  openModal(t("docs.log_title", { path: d.tex }), el("pre", { class: "logbox", tabindex: "0", text: compileLogs[d.tex] || t("docs.log_empty") }), { wide: true });
}

// A small drawing of a page: lines of text, a header mark, a folded corner.
function sheet(d) {
  const letter = d.kind === "cover_letter";
  const lines = letter ? "M22 42h40M22 50h40M22 58h40M22 66h32M22 82h16" : "M22 38h40M22 45h34M22 58h40M22 65h40M22 72h28M22 85h36";
  const s = svgNode("svg", { viewBox: "0 0 84 100", "aria-hidden": "true" });
  s.append(svgNode("path", { class: "paper", d: "M10 8h50l14 14v86H10z" }), svgNode("path", { class: "paper", d: "M60 8v14h14" }),
    svgNode("path", { class: "head", d: letter ? "M22 26h16" : "M22 26h26" }), svgNode("path", { class: "ink", d: lines }));
  return el("div", { class: "sheet" + (d.tex && !d.pdf ? " draft" : "") }, s);
}

function renderDocuments() {
  const root = $("tab-documents");
  const previewBox = el("section", { id: "preview", class: "hidden", "aria-label": t("docs.preview") });
  const showPreview = (path, modified, title, scroll) => {
    // keep the same frame when nothing changed, so a refresh does not send a PDF back to page 1
    if (!preview || preview.path !== path || preview.modified !== modified) preview = { path, modified, title, node: fileViewer(path, title) };
    previewBox.className = "preview";
    if (preview.node.parentNode !== previewBox) {
      previewBox.replaceChildren(el("div", { class: "preview-head" }, el("h4", { text: title }), el("div", { class: "row-actions" },
        /\.md$/i.test(path) ? null : fileLink(path, t("docs.open_tab")),
        button("×", () => { preview = null; renderDocuments(); focusHeading(); }, "small quiet", { "aria-label": t("common.close") }))), preview.node);
    }
    main.querySelectorAll(".doc").forEach((n) => n.classList.toggle("open", n.dataset.paths.split("|").includes(path)));
    if (scroll && narrow()) previewBox.scrollIntoView();
  };
  const main = el("div", { class: "main" });
  const examples = [];
  const item = (d) => {
    const view = d.pdf || d.html || d.md;
    const name = prettyName(d);
    const btn = (text, onclick, key, extra) => button(text, onclick, "small", { "data-key": `doc-${key}-${d.kind}-${d.path || d.name}`, "aria-label": text + ": " + name, ...extra });
    const compile = d.tex ? btn(compilingPath === d.tex ? t("docs.compiling") : d.pdf ? t("docs.recompile") : t("docs.compile"), () => compileDoc(d), "compile", { "aria-disabled": compilingPath ? "true" : null }) : null;
    const log = compileLogs[d.tex] ? btn(t("docs.show_log"), () => openLog(d), "log") : null;
    const open = view || d.tex;
    const face = [sheet(d), el("span", { text: name })];
    return el("li", { class: "doc", title: d.path || d.name, "data-paths": [d.pdf, d.html, d.md, d.tex].filter(Boolean).join("|") },
      open ? el("button", { type: "button", class: "face", "data-key": `doc-view-${d.kind}-${d.path || d.name}`, onclick: () => showPreview(open, d.modified, name, true) }, face)
        : el("div", { class: "face" }, face),
      el("div", { class: "date", text: fmtDay(d.modified) }),
      d.tex && !d.pdf ? compile : null, log,
      d.tex && d.pdf ? disclosure(`doc-${d.kind}-${d.name}`, t("common.more"), el("div", { class: "row-actions" }, compile,
        btn(t("docs.view_source"), () => showPreview(d.tex, d.modified, name, true), "source"))) : null);
  };
  for (const [title, kind] of [["docs.cvs", "cv"], ["docs.letters", "cover_letter"], ["docs.reports", "report"], ["docs.plans", "plan"], ["docs.uploads", "upload"]]) {
    const items = data.docs.filter((d) => d.kind === kind);
    examples.push(...items.filter(isExample));
    const own = items.filter((d) => !isExample(d));
    if (!own.length && ["report", "plan"].includes(kind)) continue;
    add(main, el("section", { class: "section" }, el("h3", { text: t(title) }), own.length ? el("ul", { class: "doc-grid" }, own.map(item))
      : el("p", { class: "muted", text: t(kind === "upload" ? "docs.uploads_none" : "docs.none") })));
  }
  if (examples.length) add(main, el("section", { class: "section" }, disclosure("doc-examples", t("docs.examples"), el("ul", { class: "doc-grid" }, examples.map(item)))));
  if (preview) {
    const d = data.docs.find((x) => [x.pdf, x.html, x.md, x.tex].includes(preview.path));
    if (d) showPreview(preview.path, d.modified, preview.title); else preview = null;
  }
  root.replaceChildren(el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.documents") })), el("div", { class: "split docs-split" }, main, previewBox));
}

// ---------------------------------------------------------------- Profile
let profileDirty = false;
let profileRunEnded = null;  // called when a Claude task ends: it may have edited the open file
function buildProfile() {
  const root = $("tab-profile");
  const list = el("div", { class: "file-list", role: "group", "aria-label": t("profile.file") });
  const mark = (id) => { for (const b of list.children) b.setAttribute("aria-current", String(b.dataset.id === id)); };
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
      editor.value = r.content; mtime = r.mtime || null; current = id; mark(id);
      editor.scrollTop = scroll;
      setDirty(false); countPlaceholders();
    } catch (e) {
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
  const pick = async (wanted) => {
    if (wanted === current) return;
    if (profileDirty) {
      if (!await askConfirm(t("profile.unsaved"), t("profile.discard"), t("profile.discard_ok"))) return;
      setDirty(false);
    }
    load(wanted);
  };
  editor.addEventListener("input", () => { setDirty(true); countPlaceholders(); });
  editor.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (profileDirty) doSave(); } });
  window.addEventListener("beforeunload", (e) => { if (profileDirty) { e.preventDefault(); e.returnValue = ""; } });

  add(root, el("h2", { tabindex: "-1", text: t("nav.profile") }), el("p", { class: "muted", text: t("profile.intro") }),
    el("div", { class: "profile-split" }, list, el("div", { class: "editor-side" }, left, el("div", { class: "editor-bar" }, save, flag), editor)));
  api("GET", "/api/profile-files").then((files) => {
    for (const f of files) {
      const name = f.id.split("/").pop();
      list.append(button(hasMessage("file." + name) ? t("file." + name) : name, () => pick(f.id), "", { "data-id": f.id, title: f.id }));
    }
    if (files.length) load(files[0].id);
  }).catch((e) => toast(errMsg(e), true));
}

// ---------------------------------------------------------------- Claude console
const con = { sessionId: null, running: false, es: null, count: 0, runId: null, runStart: 0, transcript: [], finished: false,
  retries: 0, replay: false, command: null, starting: false, startedAt: 0 };
const MAX_RETRIES = 20;
const KEEP_EVENTS = 500;
const MAX_LOG_NODES = 1500;
let notifAsked = false;
let titleNews = null;  // "Claude has finished", kept in the title until the page is seen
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
  renderWorking();
  updateSend();
}
// Always visible while Claude works, so any other tab can be used meanwhile.
const workingText = () => known("working.", hasMessage("working." + con.command) ? con.command : "other");
function renderWorking() {
  const box = clear($("working"));
  box.classList.toggle("hidden", !con.running);
  if (!con.running) return;
  const minutes = con.startedAt ? Math.floor((Date.now() - con.startedAt) / 60000) : 0;
  add(box, el("div", {}, el("strong", { text: workingText() }), minutes ? el("span", { class: "muted", text: t("working.elapsed", { n: minutes }) }) : null),
    el("div", { class: "row-actions" }, currentTab() === "claude" ? null : el("a", { class: "btn small", href: "#claude", "data-key": "working-view", text: t("working.view") }),
      button(t("console.stop"), stopRun, "small danger", { "data-key": "working-stop" })));
}
setInterval(() => { if (con.running) keepFocus(renderWorking); }, 30000);
async function stopRun() {
  if (!con.runId) return;
  try { await api("POST", `/api/run/${encodeURIComponent(con.runId)}/stop`); } catch (e) { toast(errMsg(e), true); }
}
function updateSend() { sendBtn.disabled = con.running || con.starting; }

// "/apply https://..." -> "Prepare CV and letter: https://..."
function friendlyLabel(text) {
  const m = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/.exec(text || "");
  if (!m || !hasMessage("cmd." + m[1])) return text || "";
  const args = m[2] ? (hasMessage(`cmd.${m[1]} ${m[2]}`) ? t(`cmd.${m[1]} ${m[2]}`) : m[2]) : "";
  return t("cmd." + m[1]) + (args ? ": " + args : "");
}
function technicalLine(cls, text) {
  if (!toolGroup) {
    const summary = el("summary");
    const box = el("details", { class: "tech" }, summary);
    toolGroup = { box, summary, n: 0 };
    logEl.append(box);
  }
  toolGroup.n += 1;
  toolGroup.summary.textContent = t(toolGroup.n === 1 ? "console.step" : "console.steps", { n: toolGroup.n }) + ": " + String(text).slice(0, 90);
  toolGroup.box.append(el("div", { class: "line " + cls, text }));
}
const resultTab = (command) => ({ scrape: "jobs", rank: "jobs", evaluate: "jobs", interview: "applications", apply: "documents", "html-report": "documents", upskill: "documents",
  outcome: "applications", letter: "applications", mail: "mail" }[command]);
function nextButton(command) {
  const target = resultTab(command);
  return target ? el("a", { class: "btn small", href: "#" + target, text: t("console.see_" + target) }) : null;
}

function renderEvent(ev) {
  const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
  const intro = $("log-empty");
  if (intro) intro.remove();
  if (["tool", "tool_error", "stderr"].includes(ev.kind)) {
    technicalLine(ev.kind === "tool" ? "" : ev.kind === "stderr" ? "stderr" : "err", ev.kind === "tool" ? `${ev.name}: ${ev.summary || ""}` : ev.text);
  } else {
    toolGroup = null;
    if (ev.kind === "user") {
      const m = /^\/([a-z-]+)/.exec(ev.text || "");
      con.command = m ? m[1] : null;
      if (con.running) renderWorking();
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
      logEl.append(el("div", { class: "footer-done" }, parts.map((x) => el("span", { text: x })), ev.is_error ? null : nextButton(con.command)));
      if (ev.denials && ev.denials.length) {
        const n = ev.denials.length;
        logEl.append(el("details", { class: "tech" }, el("summary", { text: t(n === 1 ? "console.denied_one" : "console.denied", { n }) }),
          el("p", { text: t("console.denied_why") }), (ev.denied || [...new Set(ev.denials)]).map((x) => el("div", { class: "line", text: x }))));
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
  const text = ev.is_error ? t("notify.error") : t("notify.done");
  $("announce").textContent = text;
  if (currentTab() !== "claude") {
    const target = ev.is_error ? "claude" : resultTab(con.command) || "claude";
    toast(text, ev.is_error ? "warn" : null, { text: t("working.see_result"), stay: true, onclick: () => goTo(target) });
  }
  if (document.hidden) document.title = titleNews = text + " - Jobdeck";
  if ("Notification" in window && Notification.permission === "granted") {
    try { new Notification(text, { body: "Jobdeck" }); } catch (e) { /* not available */ }
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { titleNews = null; document.title = baseTitle(); }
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
  const [startedId, startedAt] = String(store(sessionStorage, "ajs-run-start") || "").split("|");
  con.startedAt = startedId === runId ? Number(startedAt) : 0;  // unknown after opening the page in another tab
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
    if (command === "scrape") clearConsole();  // a search never needs the previous conversation; History keeps it
    con.retries = 0;
    con.command = command; con.startedAt = Date.now();
    store(sessionStorage, "ajs-run-start", r.run_id + "|" + con.startedAt);
    // these need no answer from the user: stay where they are. The rest may ask something, so show the conversation
    if (["scrape", "rank", "mail", "letter", "html-report"].includes(command) && currentTab() !== "claude") {
      const text = t("working.free", { task: workingText() });
      toast(text, null, { text: t("working.view"), onclick: () => goTo("claude") });
    } else location.hash = "#claude";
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
    el("p", { class: "muted", text: t("perm.denied") }),
    store(localStorage, "ajs-skip-confirm") === "1" ? button(t("claude.ask_again"), () => {
      store(localStorage, "ajs-skip-confirm", "0"); renderPermissions(); toast(t("claude.ask_again_done"));
    }) : null);
}

function emptyLog() { clear(logEl).append(el("p", { id: "log-empty", class: "muted", text: t("console.empty") })); toolGroup = null; }

function clearConsole() { con.sessionId = null; con.transcript = []; con.runStart = 0; emptyLog(); saveConsoleNow(); }

function buildClaude() {
  const root = $("tab-claude");
  statusPill = el("span", { class: "pill", role: "status", text: t("console.ready") });
  stopBtn = button(t("console.stop"), stopRun, "danger small hidden");
  const newBtn = button(t("console.new"), () => {
    if (con.running) { toast(t("console.wait"), "warn"); return; }
    clearConsole(); setStatus("idle"); inputEl.focus();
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
  add(root, el("div", { class: "page-head" }, el("h2", { tabindex: "-1", text: t("nav.claude") }), statusPill, stopBtn, newBtn),
    el("div", { class: "console" },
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
function initSettings() {
  applyStaticTranslations();
  const langs = $("lang-switch");
  for (const [lang, name] of Object.entries(LANG_NAMES)) {
    langs.append(button(name, async () => {
      if (lang === getLang()) return;
      if (profileDirty) {
        if (!await askConfirm(t("profile.unsaved"), t("profile.discard"), t("profile.discard_ok"))) return;
        profileDirty = false;
      }
      setLang(lang);
      location.reload();  // simplest way to re-render every tab
    }, "", { lang, "aria-pressed": String(lang === getLang()) }));
  }
  const themes = $("theme-switch");
  const current = () => document.documentElement.dataset.theme || "system";
  for (const theme of ["system", "light", "dark"]) {
    themes.append(el("button", { type: "button", title: t("theme." + theme), "aria-label": t("theme." + theme), "aria-pressed": String(theme === current()), onclick: (e) => {
      if (theme === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme;
      store(localStorage, "ajs-theme", theme);
      for (const b of themes.children) b.setAttribute("aria-pressed", String(b === e.currentTarget));
    } }, svg(theme)));
  }
}

// Tell the server which tabs are open: started from ui/start.bat, it ends when the last one is closed.
const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
function reportTab(open) {
  fetch("/api/tab", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-AJS": "1" },
    body: JSON.stringify({ id: tabId, open, visible: !document.hidden }) }).catch(() => { /* the server is gone: the next action says so */ });
}
reportTab(true);
setInterval(() => reportTab(true), 20000);
window.addEventListener("pageshow", (e) => { if (e.persisted) reportTab(true); });
window.addEventListener("pagehide", () => reportTab(false));
document.addEventListener("visibilitychange", () => { if (!document.hidden) reportTab(true); });
// One tab per browser (whoever has the lock) holds a connection, which drops even if the browser is closed at once.
if (navigator.locks) navigator.locks.request("jobdeck-alive", () => { new EventSource("/api/alive"); return new Promise(() => {}); });

$("skip-link").addEventListener("click", (e) => { e.preventDefault(); $("main-content").focus(); });
initSettings();
buildProfile();
buildClaude();
showTab();
refreshData();

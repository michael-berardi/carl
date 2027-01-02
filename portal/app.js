// Carl web app: no framework, no build. Talks to the gateway's /carl API with the bearer key kept in this browser.
const $ = (sel) => document.querySelector(sel);
const store = {
  get key() { try { return localStorage.getItem("carl.key") || ""; } catch { return ""; } },
  set key(v) { try { v ? localStorage.setItem("carl.key", v) : localStorage.removeItem("carl.key"); } catch {} },
  get conversation() { try { return localStorage.getItem("carl.conversation") || "web:main"; } catch { return "web:main"; } },
  set conversation(v) { try { localStorage.setItem("carl.conversation", v); } catch {} },
  get updateLater() { try { return JSON.parse(localStorage.getItem("carl.updateLater") || "{}"); } catch { return {}; } },
  set updateLater(v) { try { localStorage.setItem("carl.updateLater", JSON.stringify(v)); } catch {} },
};

class ApiError extends Error {}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${store.key}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { showLogin("The key was not accepted."); throw new ApiError("unauthorized"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) if (c !== undefined && c !== null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

// Minimal Markdown for replies: code, bold, italics, links and bullets, everything escaped. Nothing else renders. Code and
// link addresses are set apart before the rest, so a "*" inside one is a "*".
function md(text) {
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const words = (t) => esc(t)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?!\w)/g, "$1<em>$2</em>");
  const link = /^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)$/;
  const prose = (t) => t.replace(/^[-*] (.*)$/gm, "• $1").split(/(`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/).map((s, i) => {
    if (i % 2 === 0) return words(s);
    if (s[0] === "`") return `<code>${esc(s.slice(1, -1))}</code>`;
    const [, label, url] = s.match(link);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${words(label)}</a>`;
  }).join("");
  return String(text).split(/```(?:[\w+-]*\n)?([\s\S]*?)```/g).map((part, i, all) => {
    if (i % 2) return `<pre class="code">${esc(part)}</pre>`;
    // The line breaks around a block of code are its edges, not empty lines of the text.
    return prose(part.replace(i ? /^\n/ : "", "").replace(i < all.length - 1 ? /\n$/ : "", ""));
  }).join("");
}
function rich(text) { const span = document.createElement("span"); span.innerHTML = md(text); return span; }

/** A log line's time: this browser's own, as everywhere on the page, with the day when it is not today. */
function clock(iso, now = new Date()) {
  const d = new Date(iso ?? NaN);
  if (isNaN(d)) return "";
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return d.toDateString() === now.toDateString() ? t : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${t}`;
}
const time = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); };

/** Text that may carry a service's raw JSON, as a person would read it: what the JSON says, without its braces. */
function plain(text) {
  const s = String(text);
  const at = s.search(/\{\s*"/);
  const said = at < 0 ? null : s.slice(at).match(/"(?:message|error_description|detail|error|code)"\s*:\s*"((?:[^"\\]|\\.)+)("?)/);
  if (!said) return s;
  let words = said[1];
  try { words = JSON.parse(`"${words}"`); } catch {}
  return s.slice(0, at) + (said[2] ? words : `${words.trimEnd()}…`);
}
/** The start of a long text, cut between words where there are any. */
function clip(text, max) {
  const all = [...String(text).replace(/\s+/g, " ").trim()];
  if (all.length <= max) return all.join("");
  const head = all.slice(0, max - 1).join("");
  const word = head.lastIndexOf(" ");
  return `${(word > head.length * 0.6 ? head.slice(0, word) : head).replace(/[\s,;:]+$/, "")}…`;
}
/** Any value of a log line, in words. */
function inWords(v) {
  if (Array.isArray(v)) return v.map(inWords).join(", ");
  if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${k} ${inWords(x)}`).join(", ");
  return plain(v ?? "none");
}

// ---- login --------------------------------------------------------------------------------------------------
function showLogin(error = "") {
  stopRail(); // or it would come back here every 15 seconds, in the middle of typing the key
  const already = !$("#login").hidden;
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#login-error").textContent = error;
  if (!already) $("#key").focus();
}
const unauthorized = (err) => err instanceof ApiError && err.message === "unauthorized"; // showLogin has already said so
async function open() {
  try { await api("/carl/status"); start(); }
  catch (err) { if (!unauthorized(err)) showLogin(`Carl is not answering: ${err.message}`); }
}
$("#login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  store.key = $("#key").value.trim();
  void open();
});

// ---- navigation ---------------------------------------------------------------------------------------------
const loaders = { chat: loadChat, schedules: loadSchedules, psyche: loadPsyche, status: loadStatus };
function show(view) {
  for (const b of document.querySelectorAll(".rail button")) if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  for (const s of document.querySelectorAll(".view")) s.hidden = s.id !== `view-${view}`;
  loaders[view]?.().catch(report);
}
for (const b of document.querySelectorAll(".rail button")) b.addEventListener("click", () => show(b.dataset.view));
let noticeTimer = null;
/** What went wrong, on the page: an action that fails must not look like one that worked. */
function report(err) {
  if (unauthorized(err)) return;
  $("#notice").textContent = err.message;
  $("#notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $("#notice").hidden = true; }, 8_000);
}

// ---- chat ---------------------------------------------------------------------------------------------------
const empty = () => el("li", { class: "empty" }, "No messages yet", el("small", {}, "Write to Carl below to start."));
/** On a narrow screen the conversations are folded away until asked for; on a wide one they are always there. */
function listing(on) {
  $("#view-chat").classList.toggle("listing", on);
  $("#conversations-toggle").setAttribute("aria-expanded", String(on));
}
$("#conversations-toggle").addEventListener("click", () => listing($("#conversations-toggle").getAttribute("aria-expanded") !== "true"));

/** The message being answered: its conversation, its text and its lines on the page, so that looking elsewhere loses nothing. */
let live = null;
let opening = 0;

async function loadList() {
  const { data } = await api("/carl/conversations");
  // The one on the page is in the list, also before its first message.
  const rows = data.some((c) => c.key === store.conversation) ? data : [{ key: store.conversation }, ...data];
  $("#conversation-list").replaceChildren(...rows.map((c) => el("li", {},
    el("button", { "data-key": c.key, "aria-current": c.key === store.conversation ? "true" : "false", onclick: () => { listing(false); openConversation(c.key).catch(report); } },
      c.key, el("small", {}, c.busy ? "working" : c.updatedAt ? time(c.updatedAt) : "new")))));
}
async function loadChat() {
  await loadList();
  await openConversation(store.conversation);
}

async function openConversation(key) {
  const mine = ++opening;
  store.conversation = key;
  $("#thread-title").textContent = key;
  for (const b of document.querySelectorAll("#conversation-list button")) b.setAttribute("aria-current", b.dataset.key === key ? "true" : "false");
  const { data } = await api(`/carl/conversations/${encodeURIComponent(key)}/messages?limit=200`);
  if (mine !== opening) return; // another was opened while this one loaded
  // The transcript may already hold the message being answered; its lines here are the newer ones.
  const at = live?.key === key ? data.findLastIndex((m) => m.role === "user" && m.text.includes(live.text)) : -1;
  const lines = [...(at < 0 ? data : data.slice(0, at)).map(line), ...(live?.key === key ? live.nodes : [])];
  $("#messages").replaceChildren(...(lines.length ? lines : [empty()]));
  scrollDown();
  if (live?.key === key) return;
  // After a reload the stream is gone, but a question of the turn behind it still waits for its answer.
  const waiting = await api(`/carl/conversations/${encodeURIComponent(key)}/approvals`).catch(() => ({ data: [] }));
  if (mine !== opening || live?.key === key || !waiting.data?.length) return;
  $("#messages .empty")?.remove();
  $("#messages").append(...waiting.data.map((a) => approvalCard(key, a)));
  scrollDown();
}

function line(m) {
  if (m.role === "tool") return el("li", { class: "tool" }, `⚙ ${m.tool} ${m.text}`);
  return el("li", { class: m.role }, m.role === "assistant" ? rich(m.text) : m.text, m.model && m.role === "assistant" ? el("span", { class: "meta" }, `${m.model.split("/").pop()} · ${time(m.at)}`) : null);
}
const APPROVAL_ENDS = { approved: "Approved", denied: "Denied. Nothing was run.", expired: "Expired. Nothing was run." };
/** A command the agent may run only after a tap: all of it, never shortened, with the two answers. */
function approvalCard(key, a) {
  const answer = (decision) => async () => {
    for (const b of card.querySelectorAll("button")) b.disabled = true;
    try { closeApproval(card, (await api(`/carl/conversations/${encodeURIComponent(key)}/approvals`, { method: "POST", body: { id: a.id, decision } })).status); }
    catch (err) {
      if (!card.querySelector("button")) return; // the stream was faster and has closed it
      for (const b of card.querySelectorAll("button")) b.disabled = false;
      report(err);
    }
  };
  const card = el("li", { class: "approval", "data-approval": a.id, role: "group", "aria-label": "Approval needed" },
    el("strong", {}, "Run this command?"),
    el("pre", { class: "code", tabindex: "0" }, a.command),
    el("small", {}, a.reason),
    el("div", { class: "answers" }, el("button", { type: "button", onclick: answer("approve") }, "Run once"), el("button", { type: "button", class: "quiet", onclick: answer("deny") }, "Deny")));
  return card;
}
function closeApproval(card, status) { card?.querySelector(".answers")?.replaceChildren(APPROVAL_ENDS[status] ?? "Closed. Nothing was run."); }
function scrollDown() { const box = $("#messages"); box.scrollTop = box.scrollHeight; }
/** Whether the end of the thread is in view: only then does it follow a reply being written. */
function atEnd() { const box = $("#messages"); return box.scrollHeight - box.scrollTop - box.clientHeight < 80; }

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#input").value.trim();
  if (!text || live) return;
  $("#input").value = "";
  const key = store.conversation;
  const question = el("li", { class: "user" }, text);
  let hasText = false, accepted = false, finished = false;
  const replyText = document.createTextNode("…");
  const reply = el("li", { class: "assistant" }, replyText);
  $("#messages .empty")?.remove();
  $("#messages").append(question, reply);
  scrollDown();
  live = { key, text, nodes: [question, reply] };
  $("#messages").setAttribute("aria-busy", "true"); // a screen reader hears the reply once it is whole
  $("#send").disabled = true;
  $("#stop").hidden = false;
  try {
    const res = await fetch(`/carl/conversations/${encodeURIComponent(key)}/messages`, {
      method: "POST", headers: { authorization: `Bearer ${store.key}`, "content-type": "application/json" }, body: JSON.stringify({ text, delta: true }),
    });
    if (res.status === 401) { showLogin("The key was not accepted."); throw new ApiError("unauthorized"); }
    if (!res.ok) throw new ApiError((await res.json().catch(() => ({})))?.error?.message || `HTTP ${res.status}`);
    accepted = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const event = frame.match(/^event: (.*)$/m)?.[1];
        let data;
        try { data = JSON.parse(frame.match(/^data: (.*)$/m)?.[1] ?? "{}"); } catch { continue; }
        const follow = reply.isConnected && atEnd();
        if (event === "text") { hasText = true; replyText.data = data.text; }
        else if (event === "delta") { if (!hasText) { hasText = true; replyText.data = data.delta; } else replyText.appendData(data.delta); }
        else if (event === "tool") {
          const row = el("li", { class: "tool" }, `⚙ ${data.name} ${data.detail}`);
          live.nodes.splice(-1, 0, row);
          if (reply.isConnected) reply.before(row);
        } else if (event === "approval") {
          const card = approvalCard(key, data);
          live.nodes.splice(-1, 0, card);
          $("#messages").removeAttribute("aria-busy"); // the turn stands still until this is answered
          if (reply.isConnected) { reply.before(card); scrollDown(); }
        } else if (event === "approval_closed") {
          closeApproval(live.nodes.find((n) => n.dataset?.approval === data.id), data.status);
          $("#messages").setAttribute("aria-busy", "true");
        } else if (event === "done") {
          finished = true;
          for (const n of live.nodes) if (n.dataset?.approval && n.querySelector("button")) closeApproval(n, "expired");
          if (data.steered) reply.textContent = "(added to the running reply)";
          else if (!data.ok) reply.replaceChildren(rich(`${data.text ? data.text + "\n\n" : ""}${data.aborted ? "Stopped." : `Run failed: ${data.error}`}`));
          else reply.replaceChildren(rich(data.text || "Done."));
          const modelLabel = data.model ? data.model.split("/").pop() : "unknown";
          reply.append(el("span", { class: "meta" }, `${modelLabel} · ${((data.ms || 0) / 1000).toFixed(1)} s`));
        }
        if (follow) scrollDown();
      }
    }
    if (!finished) throw new Error("the connection closed");
  } catch (err) {
    // What had been said stays; a message that never went out goes back to be sent again.
    if (hasText) reply.append(el("span", { class: "meta" }, `The reply was cut off (${err.message}). Carl may still be working; open the conversation again to see.`));
    else reply.textContent = accepted ? `No reply arrived (${err.message}). Carl may still be working; open the conversation again to see.` : `Could not send: ${err.message}`;
    if (!accepted && !$("#input").value) $("#input").value = text;
  } finally {
    live = null;
    $("#messages").removeAttribute("aria-busy");
    $("#send").disabled = false;
    $("#stop").hidden = true;
    if (accepted) loadList().catch(() => {}); // its first message puts a conversation in the list
  }
});
$("#input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); } });
$("#stop").addEventListener("click", () => api(`/carl/conversations/${encodeURIComponent(live?.key ?? store.conversation)}/stop`, { method: "POST" }).catch(report));
$("#thread-reset").addEventListener("click", async () => {
  const key = store.conversation;
  try {
    await api(`/carl/conversations/${encodeURIComponent(key)}/new`, { method: "POST" });
    if (store.conversation === key) $("#messages").replaceChildren(empty());
  } catch (err) { report(err); }
});
$("#new-conversation").addEventListener("click", () => {
  const key = `web:${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}`;
  listing(false);
  openConversation(key).then(loadList).then(() => $("#input").focus()).catch(report);
});

// ---- schedules ----------------------------------------------------------------------------------------------
/** How a job's last run ended. The reason often begins with the same word ("interrupted by restart"), which is said once. */
function lastRun(j) {
  if (!j.lastStatus) return el("span", { class: "none" }, "never");
  const label = j.retrying && j.lastStatus !== "running" ? `retrying (${j.failureStreak || 1})` : j.lastStatus;
  const cls = j.retrying && j.lastStatus !== "running" ? "retrying" : j.lastStatus;
  const why = plain(j.lastError || "");
  const rest = why.toLowerCase().startsWith(j.lastStatus) && !/^\w/.test(why.slice(j.lastStatus.length)) ? why.slice(j.lastStatus.length).replace(/^[\s:]+/, "") : why;
  return el("span", {}, el("span", { class: `state ${cls}` }, label),
    rest ? el("span", { class: "why", title: j.lastError }, ` ${clip(rest, 160)}`) : null,
    j.lastRunAt ? el("small", {}, ` ${time(j.lastRunAt)}`) : null);
}
async function loadSchedules() {
  const { data } = await api("/carl/schedules");
  const act = (id, action) => api(`/carl/schedules/${encodeURIComponent(id)}/${action}`, { method: "POST" }).then(loadSchedules).catch(report);
  $("#schedule-rows").replaceChildren(...data.map((j) => el("tr", {},
    el("td", { class: "name" }, j.name),
    el("td", { "data-label": "When" }, j.when),
    el("td", { "data-label": "Kind" }, j.prompt ? "agent" : j.command ? "command" : "built-in"),
    el("td", { class: "time", "data-label": "Next" }, !j.enabled ? "paused" : j.nextRunAt ? time(j.nextRunAt) : "none"),
    el("td", { "data-label": "Last" }, lastRun(j)),
    el("td", { class: "actions" },
      el("button", { class: "quiet", "aria-label": `Run ${j.name}`, onclick: () => act(j.id, "run") }, "Run"),
      el("button", { class: "quiet", "aria-label": `${j.enabled ? "Pause" : "Resume"} ${j.name}`, onclick: () => act(j.id, j.enabled ? "pause" : "resume") }, j.enabled ? "Pause" : "Resume"),
      j.builtin ? null : el("button", { class: "quiet danger", "aria-label": `Remove ${j.name}`, onclick: () => { if (confirm(`Remove the schedule "${j.name}"? This cannot be undone.`)) act(j.id, "remove"); } }, "Remove")),
  )));
}
$("#schedule-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api("/carl/schedules", { method: "POST", body: Object.fromEntries(form) });
    e.target.reset();
    $("#schedule-error").textContent = "";
    await loadSchedules();
  } catch (err) {
    $("#schedule-error").textContent = err.message;
  }
});

// ---- psyche -------------------------------------------------------------------------------------------------
async function loadPsyche() {
  const p = await api("/carl/psyche");
  $("#self").value = p.self;
  $("#persona").value = p.persona;
  $("#lessons").textContent = p.lessons || "None yet.";
  $("#lessons-when").textContent = p.lastIndividuation ? `updated ${time(p.lastIndividuation)}` : "";
  const none = () => el("li", { class: "none" }, "None");
  $("#shadow").replaceChildren(...(p.shadow.length ? p.shadow.map((s) => el("li", { title: s.summary }, clip(plain(s.summary), 180), el("small", {}, `${s.kind} · ${time(s.at)}`))) : [none()]));
  $("#decisions").replaceChildren(...(p.decisions.length ? p.decisions.map((d) => el("li", {}, d.decision, el("small", {}, `${time(d.at)}${d.outcome ? ` · outcome: ${d.outcome}` : " · outcome open"}`))) : [none()]));
}
for (const b of document.querySelectorAll("[data-save]")) {
  b.addEventListener("click", async () => {
    const which = b.dataset.save;
    try {
      const r = await api(`/carl/psyche/${which}`, { method: "PUT", body: { text: $(`#${which}`).value } });
      $("#psyche-note").textContent = r.note;
    } catch (err) {
      $("#psyche-note").textContent = err.message;
    }
  });
}
$("#reflect").addEventListener("click", async () => {
  $("#reflect").disabled = true;
  try {
    const r = await api("/carl/reflect", { method: "POST" });
    $("#reflect-report").hidden = false;
    $("#reflect-report").textContent = r.report || "Nothing to flag.";
    $("#lessons").textContent = r.lessons || "";
  } catch (err) {
    $("#reflect-report").hidden = false;
    $("#reflect-report").textContent = err.message;
  } finally {
    $("#reflect").disabled = false;
  }
});

// ---- status -------------------------------------------------------------------------------------------------
// Updates: the banner offers Install Update / Remind Me Later / Skip This Version and the opt-in for automatic installs
// (unchecked); "later" hides this version's banner in this browser for a day.
let offered = "";
async function updateAction(body) {
  const result = $("#update-result");
  try { result.textContent = (await api("/carl/update", { method: "POST", body })).message || ""; }
  catch (err) { result.textContent = err.message; }
  result.hidden = !result.textContent;
  await loadStatus();
}
async function answerUpdate(body) {
  if ($("#update-auto-next").checked) await updateAction({ action: "auto", on: true });
  if (body) return updateAction(body);
  store.updateLater = { version: offered, at: Date.now() };
  await loadStatus();
}
$("#update-install").addEventListener("click", () => void answerUpdate({ action: "install" }));
$("#update-later").addEventListener("click", () => void answerUpdate(null));
$("#update-skip").addEventListener("click", () => void answerUpdate({ action: "skip" }));
$("#update-check-now").addEventListener("click", () => void updateAction({ action: "check" }));
$("#update-check-toggle").addEventListener("change", (e) => void updateAction({ action: "checks", on: e.target.checked }));
$("#update-auto-toggle").addEventListener("change", (e) => void updateAction({ action: "auto", on: e.target.checked }));

/** Model names, each kept whole: side by side where they fit, one to a line where they do not. */
const models = (refs, note = () => null) => refs.length ? el("span", { class: "chips" }, refs.map((r) => [el("span", { class: "chip", title: r }, r), " ", note(r)])) : "none";
function logLine(l) {
  const { at, level, msg, ...more } = l;
  const fields = Object.entries(more).map(([k, v]) => { const said = inWords(v); return [" ", el("span", { class: "field", title: `${k}: ${said}` }, el("b", {}, k), ` ${clip(said, 240)}`)]; });
  return el("li", { class: level },
    el("time", { datetime: at, title: at ? new Date(at).toLocaleString() : null }, clock(at)), " ",
    el("span", { class: "entry" }, level === "warn" || level === "error" ? [el("b", { class: "level" }, level), " "] : null, clip(plain(msg ?? ""), 400), fields));
}
async function loadStatus() {
  const [s, logs] = await Promise.all([api("/carl/status"), api("/carl/logs?lines=120")]);
  const facts = [
    ["Model", models(s.primary ? [s.primary] : [])], ["Fallbacks", models(s.fallbacks)],
    ["At its limit", models(Object.keys(s.limits), (m) => el("small", {}, `until ${time(s.limits[m])}`))],
    ["Telegram", `${s.telegram.state}${s.telegram.error ? ` (${s.telegram.error})` : ""}`], ["API", `${s.api.state} :${s.api.port}`],
    ["Runs active", s.activeRuns], ["Conversations open", s.conversations], ["Schedules", s.schedules], ["Lessons", s.lessons], ["Started", time(s.startedAt)],
  ];
  const later = store.updateLater;
  offered = s.updateAvailable || "";
  $("#update-banner").hidden = !offered || (later.version === offered && Date.now() - later.at < 24 * 3600_000);
  $("#update-banner-text").textContent = offered ? `Carl ${offered} is available — you have ${s.version}.` : "";
  $("#update-notes").replaceChildren(rich(s.updateNotes || ""));
  $("#update-notes").hidden = !s.updateNotes;
  $("#update-auto-next-row").hidden = !!s.updateAuto;
  $("#update-check-toggle").checked = s.updateCheck !== false;
  $("#update-auto-toggle").checked = !!s.updateAuto;
  $("#update-version").textContent = `Version ${s.version}${offered ? ` (${offered} available)` : ""}`;
  $("#status-list").replaceChildren(...facts.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
  $("#log").replaceChildren(...logs.data.reverse().map(logLine));
}

async function refreshRail() {
  try {
    const s = await api("/carl/status");
    $("#rail-status").textContent = [s.activeRuns && `${s.activeRuns} running`, s.telegram.state !== "off" && `telegram ${s.telegram.state}`].filter(Boolean).join(" · ");
  } catch {}
}

let railTimer = null;
function startRail() {
  if (railTimer || document.hidden) return;
  railTimer = setInterval(refreshRail, 15_000);
}
function stopRail() {
  if (!railTimer) return;
  clearInterval(railTimer);
  railTimer = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopRail();
  else if (!$("#app").hidden) { refreshRail(); startRail(); }
});
function start() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  show("chat");
  if (!document.hidden) refreshRail();
  startRail();
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
if (store.key) void open(); else showLogin();

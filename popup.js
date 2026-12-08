const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;

const EXPORT_COLUMNS = [
  ["eventId", "Event ID"],
  ["company", "Company"],
  ["site", "Site"],
  ["camera", "Camera"],
  ["scenario", "Scenario"],
  ["eventName", "Event Name"],
  ["eventDate", "Event Generated Date"],
  ["reviewDate", "Reviewed Date"],
  ["link", "URL"],
  ["action", "Action"],
  ["comment", "Comment"],
  ["phi3", "Phi3 Response"],
  ["status", "Status"],
  ["error", "Error"],
];

let state = { records: [] };

// ---------- utils ----------
let flashTimer;
function flash(msg) {
  const f = $("flash");
  f.textContent = msg;
  f.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => f.classList.remove("show"), 1600);
}

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.filter((c) => c != null && c !== ""));
  return n;
}

const eventLink = (r) => `https://app.visionify.ai/events/${r.eventId}`;
const isToday = (iso) => new Date(iso).toDateString() === new Date().toDateString();
const timeOf = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const sheetReady = () => Boolean(state.sheetEnabled && state.sheetUrl && (!state.scriptUrl || state.sheetKey));
const SENDABLE = new Set(["disabled", "noted"]);
const waitingCount = () => state.records.filter((r) => SENDABLE.has(r.status) && r.sync !== "synced").length;
const actionOf = (r) => (r.status === "noted" ? "Noted" : r.status === "failed" ? "Not disabled" : "Disabled");

function friendlyTime(iso) {
  const d = new Date(iso);
  const t = timeOf(iso);
  return isToday(iso) ? `today at ${t}` : `${d.toLocaleDateString([], { day: "2-digit", month: "short" })} at ${t}`;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---------- tabs ----------
const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
  store.set({ lastTab: tab.id });
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    const next = tabs[(i + d + tabs.length) % tabs.length];
    selectTab(next);
    next.focus();
  });
});

// ---------- render ----------
function renderSummary() {
  const done = state.records.filter((r) => SENDABLE.has(r.status));
  const today = done.filter((r) => isToday(r.reviewedAt));
  const noted = today.filter((r) => r.status === "noted").length;
  $("summary").textContent = `${today.length} reviewed today${noted ? ` (${noted} noted only)` : ""}, ${done.length} in total`;

  const dot = $("sheet-dot");
  dot.className = "dot";
  if (sheetReady()) dot.classList.add(state.lastSyncError ? "err" : waitingCount() ? "wait" : "ok");
}

function renderList() {
  const q = $("search").value.trim().toLowerCase();
  const rows = state.records.filter(
    (r) => !q || [r.eventId, eventLink(r), r.company, r.site, r.camera, r.scenario, r.eventName].some((v) => String(v || "").toLowerCase().includes(q))
  );
  const list = $("list");
  list.replaceChildren();

  if (!state.records.length) {
    list.append(
      el("li", { class: "empty" },
        el("b", {}, "No reviews yet"),
        "Open an event on Visionify and click the FP stamp to disable it and log it here.")
    );
    return;
  }
  if (!rows.length) {
    list.append(el("li", { class: "empty" }, el("b", {}, "No matches"), `Nothing matches “${q}”.`));
    return;
  }

  for (const r of rows.slice(0, 500)) {
    let stateEl;
    if (r.status === "failed") stateEl = el("span", { class: "state failed" }, "Not disabled");
    else if (r.status === "noted")
      stateEl = el("span", { class: "state noted" }, r.sync === "synced" ? "Noted, in sheet" : r.sync === "pending" || r.sync === "error" ? "Noted, waiting for sheet" : "Noted");
    else if (r.sync === "synced") stateEl = el("span", { class: "state synced" }, `${r.comment || "FP"}, in sheet`);
    else if (r.sync === "pending" || r.sync === "error")
      stateEl = el("span", { class: "state wait", title: r.syncError || "" }, "Waiting for sheet");
    else stateEl = el("span", { class: "state local" }, `Marked ${r.comment || "FP"}`);

    list.append(
      el("li", { class: "item" },
        el("a", { class: "id", href: eventLink(r), target: "_blank", rel: "noopener", title: `Open ${eventLink(r)}` }, String(r.eventId)),
        el("span", { class: "where" },
          [r.company, r.site].filter(Boolean).join(", ") || "Company not found",
          r.eventName || r.scenario || r.camera
            ? el("small", {}, [[r.eventName, r.scenario && `(${r.scenario})`].filter(Boolean).join(" "), r.camera && `camera ${r.camera}`].filter(Boolean).join(", "))
            : null),
        el("span", { class: "when", title: "Event generated" }, r.eventDate || "Date not found"),
        el("span", { class: "when", title: "Reviewed" }, isToday(r.reviewedAt) ? `Today, ${timeOf(r.reviewedAt)}` : r.reviewDate),
        stateEl,
        r.status === "failed" && r.error ? el("span", { class: "err" }, r.error) : null,
        r.status === "noted" && r.comment ? el("span", { class: "note" }, `Note: ${r.comment}`) : null
      )
    );
  }
}

function renderSheet() {
  const box = $("sheet-status");
  box.className = "status";
  box.replaceChildren();
  const waiting = waitingCount();

  let kind, title, detail;
  if (state.lastSyncError) {
    kind = "err"; title = state.sheetName ? "Last send failed" : "Couldn't connect"; detail = state.lastSyncError;
  } else if (!state.sheetUrl || !state.sheetName) {
    kind = "idle"; title = "Not connected"; detail = "Paste your Google Sheet link and click Connect. Google asks you to sign in once.";
  } else if (!state.sheetEnabled) {
    kind = "idle"; title = "Connected, but paused"; detail = "Turn on the checkbox below to add reviews automatically.";
  } else {
    kind = "ok";
    title = `Connected to “${state.sheetName}”${state.sheetTabName ? `, tab “${state.sheetTabName}”` : ""}`;
    detail = state.lastSyncAt ? `Last row added ${friendlyTime(state.lastSyncAt)}.` : "New reviews will be added as rows.";
  }
  box.classList.add(kind);
  box.append(el("span", { class: "mark" }, kind === "ok" ? "✓" : kind === "err" ? "!" : "–"), el("div", {}, el("b", {}, title), detail));

  // Once connected, link to the existing projects: the "create" link would make a new, empty project.
  const open = $("openScript");
  if (state.scriptUrl) {
    open.href = "https://script.google.com/home/my";
    open.textContent = "Open my Apps Script projects";
  } else {
    open.href = "https://script.google.com/home/projects/create";
    open.textContent = "Create Apps Script project";
  }

  $("account").hidden = !(state.googleEmail && !state.scriptUrl);
  $("accountEmail").textContent = state.googleEmail || "";
  if (state.scriptUrl) $("advanced").open = true;

  $("syncNow").hidden = !(sheetReady() && waiting);
  $("syncNow").textContent = `Send ${plural(waiting, "waiting review")}`;
}

function renderSaved() {
  const list = $("savedList");
  list.replaceChildren(
    ...(state.savedComments || []).map((c) => {
      const remove = el("button", { class: "remove", "aria-label": `Remove ${c}` }, "Remove");
      remove.addEventListener("click", () => {
        store.set({ savedComments: (state.savedComments || []).filter((x) => x !== c) });
      });
      return el("li", {}, el("span", { class: "text", title: c }, c), remove);
    })
  );
}

function render() {
  renderSaved();
  renderSummary();
  renderList();
  renderSheet();
}

// ---------- load ----------
async function load() {
  state = await store.get(null);
  state.records = state.records || [];
  if (!state.sheetKey) {
    state.sheetKey = crypto.randomUUID().replace(/-/g, "");
    await store.set({ sheetKey: state.sheetKey });
  }
  $("enabled").checked = state.enabled !== false;
  $("comment").value = state.comment || "FP";
  $("sheetUrl").value = state.sheetUrl || "";
  $("scriptUrl").value = state.scriptUrl || "";
  $("sheetKey").value = state.sheetKey;
  $("sheetTab").value = state.sheetTab || "";
  $("sheetEnabled").checked = state.sheetEnabled !== false;
  markSaved("sheet");
  markSaved("settings");
  if (state.lastTab && $(state.lastTab)) selectTab($(state.lastTab));
  render();
  setTimeout(() => document.body.classList.add("ready"), 300); // no toggle animation on open

  chrome.commands.getAll((cmds) => {
    const c = cmds.find((x) => x.name === "review-event");
    $("shortcut").textContent = (c && c.shortcut) || "Not set";
  });
}

chrome.storage.onChanged.addListener((changes) => {
  for (const [k, { newValue }] of Object.entries(changes)) state[k] = newValue;
  state.records = state.records || [];
  render();
});

// ---------- reviews actions ----------
$("search").addEventListener("input", renderList);

function exportText(sep) {
  const q = (v) => {
    const s = String(v ?? "");
    return sep === "," ? (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s) : s.replace(/[\t\n]/g, " ");
  };
  return [
    EXPORT_COLUMNS.map(([, h]) => h).join(sep),
    ...state.records.map((r) => EXPORT_COLUMNS.map(([k]) => q(k === "link" ? eventLink(r) : k === "action" ? actionOf(r) : r[k])).join(sep)),
  ].join("\n");
}

$("copy").addEventListener("click", async () => {
  if (!state.records.length) return flash("Nothing to copy yet");
  await navigator.clipboard.writeText(exportText("\t"));
  flash(`Copied ${plural(state.records.length, "review")}`);
});

$("csv").addEventListener("click", () => {
  if (!state.records.length) return flash("Nothing to download yet");
  const url = URL.createObjectURL(new Blob(["﻿" + exportText(",")], { type: "text/csv" }));
  const a = el("a", { href: url, download: `event-reviews-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// ---------- sheet actions ----------
const SHEET_RE = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/;
const SCRIPT_RE = /^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec/;

$("copyKey").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("sheetKey").value.trim());
  flash("Key copied");
});

$("copyScript").addEventListener("click", async () => {
  if ($("sheetKey").value.trim() !== state.sheetKey) return flash("Save the new private key first");
  const src = await (await fetch(chrome.runtime.getURL("apps-script.gs"))).text();
  await navigator.clipboard.writeText(src.replace("__KEY__", state.sheetKey));
  flash("Script copied with your private key");
});

function readSheetForm() {
  return {
    sheetUrl: $("sheetUrl").value.trim(),
    scriptUrl: $("scriptUrl").value.trim(),
    sheetTab: $("sheetTab").value.trim() || "Reviews",
    sheetEnabled: $("sheetEnabled").checked,
    sheetKey: $("sheetKey").value.trim(),
  };
}

// Returns an error message, or "" if the form looks right.
function validateSheetForm(f) {
  const badSheet = !SHEET_RE.test(f.sheetUrl);
  const badScript = Boolean(f.scriptUrl) && !SCRIPT_RE.test(f.scriptUrl);
  const badKey = Boolean(f.scriptUrl) && !/^[A-Za-z0-9]{16,64}$/.test(f.sheetKey);
  $("sheetUrl").classList.toggle("invalid", badSheet);
  $("scriptUrl").classList.toggle("invalid", badScript);
  $("sheetKey").classList.toggle("invalid", badKey);
  if (badSheet) return f.sheetUrl ? "That isn't a Google Sheets link" : "Paste your Google Sheet link first";
  if (badScript) return "The Web app URL should end in /exec";
  if (badKey) return "The private key should be 16 to 64 letters and numbers";
  return "";
}

async function testConnection(f) {
  const res = await chrome.runtime.sendMessage({ type: "sheet:test", settings: f });
  return res || { ok: false, error: "No response from the extension. Reload it and try again." };
}

// ---------- unsaved changes ----------
const savedValues = {};
function snapshot(form) {
  return [...document.querySelectorAll(`[data-form="${form}"]`)].map((i) => (i.type === "checkbox" ? i.checked : i.value.trim())).join("\u0000");
}
function markSaved(form) {
  savedValues[form] = snapshot(form);
  updateDirty(form);
}
function updateDirty(form) {
  const dirty = snapshot(form) !== savedValues[form];
  $(`${form}-dirty`).hidden = !dirty;
  if (form === "settings") $("saveSettings").disabled = !dirty; // Connect stays clickable (it also signs in)
  return dirty;
}
for (const form of ["sheet", "settings"]) {
  document.querySelectorAll(`[data-form="${form}"]`).forEach((i) => {
    i.addEventListener("input", () => updateDirty(form));
    i.addEventListener("change", () => updateDirty(form));
  });
}
addEventListener("beforeunload", (e) => {
  if (updateDirty("sheet") | updateDirty("settings")) e.preventDefault();
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    const tab = document.querySelector('[role="tab"][aria-selected="true"]').id;
    if (tab === "tab-sheet") $("saveSheet").click();
    if (tab === "tab-settings") $("saveSettings").click();
  }
});

$("saveSheet").addEventListener("click", async () => {
  const f = readSheetForm();
  const err = validateSheetForm(f);
  if (err) return flash(err);

  const btn = $("saveSheet");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  const res = await testConnection(f); // may open Google's sign-in window
  const extra = res.ok
    ? { sheetName: res.sheet, sheetTabName: res.tab, lastSyncError: "" }
    : { sheetName: "", sheetTabName: "", lastSyncError: res.error };
  await store.set({ ...f, ...extra });
  Object.assign(state, f, extra);
  btn.disabled = false;
  btn.textContent = "Connect";
  markSaved("sheet");
  renderSheet();

  if (!res.ok) {
    $("sheet-status").scrollIntoView({ behavior: "smooth", block: "center" });
    return flash("Couldn't connect. The reason is in the box at the top.");
  }
  flash(`Connected to “${res.sheet}”`);
  if (f.sheetEnabled && waitingCount()) chrome.runtime.sendMessage({ type: "sheet:sync" });
});

$("signout").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "google:signout" });
  await store.set({ sheetName: "", sheetTabName: "" });
  flash("Signed out. Click Connect to choose another account.");
});

$("syncNow").addEventListener("click", async () => {
  const btn = $("syncNow");
  btn.disabled = true;
  btn.textContent = "Sending…";
  const res = await chrome.runtime.sendMessage({ type: "sheet:sync" });
  btn.disabled = false;
  flash(res && res.error ? "Send failed" : `Added ${plural(res ? res.synced : 0, "row")}`);
  renderSheet();
});

// ---------- settings ----------
$("enabled").addEventListener("change", (e) => {
  store.set({ enabled: e.target.checked });
  flash(e.target.checked ? "Stamp button shown on Visionify" : "Stamp button hidden");
});

$("saveSettings").addEventListener("click", async () => {
  const v = $("comment").value.trim() || "FP";
  $("comment").value = v;
  await store.set({ comment: v });
  markSaved("settings");
  flash("Settings saved");
});
function addSavedComment() {
  const v = $("newComment").value.replace(/\s+/g, " ").trim();
  if (!v) return flash("Write a comment first");
  const list = [v, ...(state.savedComments || []).filter((x) => x !== v)].slice(0, 30);
  store.set({ savedComments: list });
  $("newComment").value = "";
  flash("Comment saved");
}
$("addComment").addEventListener("click", addSavedComment);
$("newComment").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); addSavedComment(); }
});

// ---------- backup ----------
const BACKUP_KEYS = ["records", "savedComments", "comment", "enabled", "sheetUrl", "sheetEnabled", "scriptUrl", "sheetTab", "sheetKey"];

$("exportBackup").addEventListener("click", async () => {
  const data = await store.get(BACKUP_KEYS);
  const blob = new Blob([JSON.stringify({ app: "event-reviewer", exportedAt: new Date().toISOString(), data }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  el("a", { href: url, download: `event-reviewer-backup-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$("importBackup").addEventListener("click", () => $("backupFile").click());
$("backupFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  let data;
  try {
    const json = JSON.parse(await file.text());
    data = json.app === "event-reviewer" ? json.data : null;
  } catch {}
  if (!data) return flash("That file isn't an Event Reviewer backup");

  // Merge: keep reviews from both, newest first; settings from the backup fill in what's missing here.
  const cur = await store.get(BACKUP_KEYS);
  const byId = new Map();
  for (const r of [...(cur.records || []), ...(data.records || [])]) if (!byId.has(r.id)) byId.set(r.id, r);
  const records = [...byId.values()].sort((a, b) => String(b.reviewedAt).localeCompare(String(a.reviewedAt)));
  const savedComments = [...new Set([...(cur.savedComments || []), ...(data.savedComments || [])])].slice(0, 30);
  const merged = { records, savedComments };
  for (const k of ["comment", "sheetUrl", "sheetEnabled", "scriptUrl", "sheetTab"]) {
    if (data[k] !== undefined && (cur[k] === undefined || cur[k] === "")) merged[k] = data[k];
  }
  // The Apps Script key must match the script, so bring it along with the script URL.
  if (data.scriptUrl && data.sheetKey && (!cur.scriptUrl || cur.scriptUrl === data.scriptUrl)) {
    merged.scriptUrl = data.scriptUrl;
    merged.sheetKey = data.sheetKey;
    merged.lastSyncError = "";
  }
  await store.set(merged);
  flash(`Loaded ${plural(records.length, "review")}. Reloading…`);
  setTimeout(() => location.reload(), 900);
});

$("resetPos").addEventListener("click", () => {
  store.remove("fabPos");
  flash("Button moved to the corner");
});
$("shortcuts").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});
$("clear").addEventListener("click", () => {
  if (confirm(`Delete ${plural(state.records.length, "review")} from this browser? Your Google Sheet isn't affected.`)) {
    store.set({ records: [] });
    flash("History cleared");
  }
});

load();

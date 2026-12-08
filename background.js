// Single writer for review records + Google Sheet sync.

const MAX_RECORDS = 2000;

const get = (keys) => chrome.storage.local.get(keys);
const set = (obj) => chrome.storage.local.set(obj);

// Serialize all record mutations so concurrent messages can't clobber each other.
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn, fn));

// Two ways to reach the sheet:
//  - Google sign-in (default): the extension writes with the Sheets API. Only the sheet link is needed.
//  - Apps Script (advanced): used when a Web app URL is set.
const useScript = (s) => Boolean(s.scriptUrl);

function sheetConfigured(s) {
  return Boolean(s.sheetEnabled && s.sheetUrl && (!useScript(s) || s.sheetKey));
}

const SCRIPT_VERSION = 4;
// Reviews that go to the sheet: disabled events, and events noted without disabling.
const SENDABLE = new Set(["disabled", "noted"]);
const eventLink = (r) => `https://app.visionify.ai/events/${r.eventId}`;

// Sheet columns, in order. The script adds any column missing from the sheet,
// so changing this list doesn't need a script update.
const COLUMNS = [
  ["Event ID", (r) => r.eventId],
  ["Company", (r) => r.company],
  ["Site", (r) => r.site],
  ["Camera", (r) => r.camera],
  ["Scenario", (r) => r.scenario],
  ["Event Name", (r) => r.eventName],
  ["Event Generated Date", (r) => r.eventDate],
  ["Reviewed Date", (r) => r.reviewDate],
  ["URL", eventLink],
  ["Action", (r) => (r.status === "noted" ? "Noted" : "Disabled")],
  ["Comment", (r) => r.comment],
  ["Phi3 Response", (r) => r.phi3],
];
const HEADERS = COLUMNS.map(([h]) => h);

function toRow(r) {
  return COLUMNS.map(([, get]) => get(r) || "");
}

async function callScript(settings, payload) {
  let res;
  try {
    res = await fetch(settings.scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        secret: settings.sheetKey,
        sheetUrl: settings.sheetUrl,
        tab: settings.sheetTab || "Reviews",
        headers: HEADERS,
        ...payload,
      }),
    });
  } catch {
    throw new Error("Couldn't reach Google. Check your internet connection.");
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    if (/accounts\.google\.com|ServiceLogin/i.test(text) || res.url.includes("accounts.google")) {
      throw new Error(
        "Google asked this browser to sign in. Sign in to Chrome/Google with the account allowed to use the script " +
          '(e.g. your work account), or set the deployment\'s "Who has access" to "Anyone".'
      );
    }
    throw new Error(`Script URL didn't return data (HTTP ${res.status}). Check the Web app URL.`);
  }
  // Older scripts expect a different column layout and would write rows into the wrong columns.
  if ((data.version || 0) < SCRIPT_VERSION) {
    throw new Error(
      `The Web app URL is still running an old script. Copy the script again and redeploy it. Opening the URL in a browser should say "Version ${SCRIPT_VERSION}". If not, redeploy as a new version, or paste the URL of your newest deployment.`
    );
  }
  if (!data.ok && /key doesn't match/i.test(data.error || "")) {
    throw new Error(
      "The private key here doesn't match the script. Either paste the key from a computer where sending works " +
        "(Advanced, Private key), or click Copy script, paste it into your Apps Script project and redeploy it as a new version. Then click Connect."
    );
  }
  if (!data.ok) throw new Error(data.error || "The script rejected the request.");
  return data;
}

// ---------- Google sign-in + Sheets API ----------
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

function clientId() {
  const o = chrome.runtime.getManifest().oauth2;
  return o && o.client_id && !o.client_id.startsWith("REPLACE_") ? o.client_id : "";
}

const SCOPES = "https://www.googleapis.com/auth/spreadsheets email";

// Opens Google's sign-in (interactive) or refreshes it silently. The access token lives in
// session storage (cleared when the browser closes); the account email is remembered so the
// silent refresh picks the same account.
async function webAuth(interactive, email) {
  const params = new URLSearchParams({
    client_id: clientId(),
    response_type: "token",
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: SCOPES,
    include_granted_scopes: "true",
    prompt: interactive ? "select_account" : "none",
  });
  if (email) params.set("login_hint", email);
  const redirect = await chrome.identity.launchWebAuthFlow({
    url: "https://accounts.google.com/o/oauth2/v2/auth?" + params,
    interactive,
  });
  const h = new URLSearchParams(new URL(redirect).hash.slice(1));
  if (h.get("error")) throw new Error(h.get("error"));
  const token = h.get("access_token");
  if (!token) throw new Error("no token");
  const exp = Date.now() + Number(h.get("expires_in") || 3600) * 1000;

  let who = email;
  try {
    const info = await (await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: `Bearer ${token}` } })).json();
    who = info.email || email;
  } catch {}
  await chrome.storage.session.set({ gToken: { token, exp } });
  await set({ googleEmail: who || "" });
  return token;
}

async function getToken(interactive) {
  if (!clientId()) {
    throw new Error("Google sign-in isn't set up in this copy of the extension (no client ID in manifest.json). See the README.");
  }
  const { gToken } = await chrome.storage.session.get("gToken");
  if (gToken && gToken.exp > Date.now() + 60000) return gToken.token;
  const { googleEmail } = await get(["googleEmail"]);
  if (googleEmail) {
    try {
      return await webAuth(false, googleEmail);
    } catch {}
  }
  if (!interactive) throw new Error("Signed out of Google. Open the Google Sheet tab and click Connect.");
  try {
    return await webAuth(true, googleEmail);
  } catch (err) {
    const m = String((err && err.message) || err);
    if (/did not approve|cancel|closed|access_denied/i.test(m)) throw new Error("Google sign-in was cancelled. Click Connect and choose Allow.");
    throw new Error(`Google sign-in failed: ${m}`);
  }
}

// Calls the Sheets API, refreshing the sign-in once if Google says the token expired.
async function sheetsApi(path, { method = "GET", body, interactive = false } = {}, retried = false) {
  const token = await getToken(interactive);
  let res;
  try {
    res = await fetch(SHEETS + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Couldn't reach Google. Check your internet connection.");
  }
  if (res.status === 401 && !retried) {
    await chrome.storage.session.remove("gToken");
    return sheetsApi(path, { method, body, interactive }, true);
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
  if (res.status === 403 && /has not been used|is disabled|SERVICE_DISABLED/i.test(msg)) {
    throw new Error("The Google Sheets API isn't enabled in this extension's Google Cloud project. See the README.");
  }
  if (res.status === 403) {
    const { googleEmail } = await get(["googleEmail"]);
    throw new Error(`${googleEmail || "This Google account"} can't edit this sheet. Share the sheet with it as Editor, or connect a different account.`);
  }
  if (res.status === 404) throw new Error("Sheet not found. Check the link.");
  throw new Error(`Google Sheets: ${msg}`);
}

function parseSheetUrl(url) {
  const id = (String(url).match(/\/spreadsheets\/d\/([\w-]+)/) || [])[1];
  const gid = (String(url).match(/[#&?]gid=(\d+)/) || [])[1];
  if (!id) throw new Error("That isn't a Google Sheets link.");
  return { id, gid: gid == null ? null : Number(gid) };
}

const a1 = (title) => `'${title.replace(/'/g, "''")}'`;

// Finds the tab (the one in the link, or the first), makes sure every header exists,
// and returns { id, title, sheetId, spreadsheet, header, rows }.
async function openSheet(sheetUrl, interactive) {
  const { id, gid } = parseSheetUrl(sheetUrl);
  const meta = await sheetsApi(`/${id}?fields=properties.title,sheets.properties(sheetId,title)`, { interactive });
  const tabs = (meta.sheets || []).map((x) => x.properties);
  const tab = tabs.find((t) => t.sheetId === gid) || tabs[0];
  const range = encodeURIComponent(a1(tab.title));
  const values = (await sheetsApi(`/${id}/values/${range}?majorDimension=ROWS`)).values || [];
  let header = values[0] || [];
  const rows = values.slice(1);

  if (!header.some(Boolean)) {
    header = HEADERS.slice();
    await sheetsApi(`/${id}/values/${encodeURIComponent(a1(tab.title) + "!A1")}?valueInputOption=RAW`, {
      method: "PUT",
      body: { values: [header] },
    });
    await sheetsApi(`/${id}:batchUpdate`, {
      method: "POST",
      body: {
        requests: [
          { repeatCell: { range: { sheetId: tab.sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: "userEnteredFormat.textFormat.bold" } },
          { updateSheetProperties: { properties: { sheetId: tab.sheetId, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
        ],
      },
    });
  } else {
    // Insert any missing column next to its neighbour in our order (same behaviour as the script).
    for (let i = 0; i < HEADERS.length; i++) {
      const h = HEADERS[i];
      if (header.includes(h)) continue;
      let after = 0;
      for (let j = i - 1; j >= 0; j--) {
        const k = header.indexOf(HEADERS[j]);
        if (k >= 0) { after = k + 1; break; }
      }
      await sheetsApi(`/${id}:batchUpdate`, {
        method: "POST",
        body: { requests: [{ insertDimension: { range: { sheetId: tab.sheetId, dimension: "COLUMNS", startIndex: after, endIndex: after + 1 }, inheritFromBefore: after > 0 } }] },
      });
      const col = colLetter(after);
      await sheetsApi(`/${id}/values/${encodeURIComponent(`${a1(tab.title)}!${col}1`)}?valueInputOption=RAW`, {
        method: "PUT",
        body: { values: [[h]] },
      });
      header.splice(after, 0, h);
      for (const r of rows) if (r.length > after) r.splice(after, 0, "");
    }
  }
  return { id, title: tab.title, spreadsheet: meta.properties.title, header, rows };
}

function colLetter(index) {
  let n = index + 1, s = "";
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

async function appendWithSheets(settings, records) {
  const sh = await openSheet(settings.sheetUrl, false);
  const idCol = sh.header.indexOf("Event ID"), dateCol = sh.header.indexOf("Reviewed Date");
  const seen = new Set(sh.rows.map((r) => `${r[idCol] || ""}|${r[dateCol] || ""}`));
  const out = [];
  for (const rec of records) {
    const row = new Array(sh.header.length).fill("");
    COLUMNS.forEach(([h, get]) => (row[sh.header.indexOf(h)] = String(get(rec) || "")));
    const key = `${row[idCol]}|${row[dateCol]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  if (out.length) {
    await sheetsApi(
      `/${sh.id}/values/${encodeURIComponent(a1(sh.title) + "!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      { method: "POST", body: { values: out } }
    );
  }
  return out.length;
}

async function testConnection(settings) {
  if (useScript(settings)) {
    const data = await callScript(settings, { action: "ping" });
    return { sheet: data.sheet, tab: data.tab };
  }
  const sh = await openSheet(settings.sheetUrl, true); // interactive: may show Google's sign-in window
  return { sheet: sh.spreadsheet, tab: sh.title };
}

// Push every disabled-but-unsynced record. Returns { synced, failed, error }.
function syncPending() {
  return serial(async () => {
    const s = await get(["records", "sheetEnabled", "sheetUrl", "scriptUrl", "sheetKey", "sheetTab"]);
    const records = s.records || [];
    if (!sheetConfigured(s)) return { synced: 0, failed: 0, skipped: true };

    const pending = records.filter((r) => SENDABLE.has(r.status) && r.sync !== "synced").reverse(); // oldest first
    if (!pending.length) return { synced: 0, failed: 0 };

    try {
      if (useScript(s)) await callScript(s, { action: "append", rows: pending.map(toRow) });
      else await appendWithSheets(s, pending);
      const ids = new Set(pending.map((r) => r.id));
      for (const r of records) if (ids.has(r.id)) { r.sync = "synced"; delete r.syncError; }
      await set({ records, lastSyncAt: new Date().toISOString(), lastSyncError: "" });
      return { synced: pending.length, failed: 0 };
    } catch (err) {
      const ids = new Set(pending.map((r) => r.id));
      for (const r of records) if (ids.has(r.id)) { r.sync = "error"; r.syncError = err.message; }
      await set({ records, lastSyncError: err.message });
      return { synced: 0, failed: pending.length, error: err.message };
    }
  });
}

function addRecord(record) {
  return serial(async () => {
    const s = await get(["records", "sheetEnabled", "sheetUrl", "scriptUrl", "sheetKey"]);
    const records = s.records || [];
    record.sync = SENDABLE.has(record.status) && sheetConfigured(s) ? "pending" : "off";
    records.unshift(record);
    await set({ records: records.slice(0, MAX_RECORDS) });
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg && msg.type) {
      case "record:add": {
        await addRecord(msg.record);
        if (msg.record.sync !== "pending") return reply({ sync: "off" });
        const r = await syncPending();
        return reply(r.error ? { sync: "error", syncError: r.error } : { sync: "synced" });
      }
      case "sheet:sync":
        return reply(await syncPending());
      case "sheet:test": {
        try {
          return reply({ ok: true, ...(await testConnection(msg.settings)) });
        } catch (err) {
          return reply({ ok: false, error: err.message });
        }
      }
      case "google:signout": {
        await chrome.storage.session.remove("gToken");
        await set({ googleEmail: "" });
        return reply({ ok: true });
      }
      default:
        reply(null);
    }
  })();
  return true; // async reply
});

// Keyboard shortcut → run a review in the active tab.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "review-event") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) chrome.tabs.sendMessage(tab.id, { type: "review:run" }).catch(() => {});
});

// Retry unsynced rows periodically (e.g. after being offline).
chrome.alarms.create("sheet-retry", { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener((a) => a.name === "sheet-retry" && syncPending());

// Toolbar icon → open the reviewer page in a tab (or focus it if already open).
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("popup.html");
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] }).catch(() => []);
  if (existing && existing.tabId >= 0) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

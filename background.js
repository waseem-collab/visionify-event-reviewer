// Single writer for review records + Google Sheet sync.

const MAX_RECORDS = 2000;

const get = (keys) => chrome.storage.local.get(keys);
const set = (obj) => chrome.storage.local.set(obj);

// Serialize all record mutations so concurrent messages can't clobber each other.
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn, fn));

function sheetConfigured(s) {
  return Boolean(s.sheetEnabled && s.sheetUrl && s.scriptUrl && s.sheetKey);
}

const SCRIPT_VERSION = 4;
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
  ["Comment", (r) => r.comment],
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
      "This browser's private key doesn't match the script. Copy the key from the computer where you set up the script " +
        "(Google Sheet tab, Private key), paste it here and click Save."
    );
  }
  if (!data.ok) throw new Error(data.error || "The script rejected the request.");
  return data;
}

// Push every disabled-but-unsynced record. Returns { synced, failed, error }.
function syncPending() {
  return serial(async () => {
    const s = await get(["records", "sheetEnabled", "sheetUrl", "scriptUrl", "sheetKey", "sheetTab"]);
    const records = s.records || [];
    if (!sheetConfigured(s)) return { synced: 0, failed: 0, skipped: true };

    const pending = records.filter((r) => r.status === "disabled" && r.sync !== "synced").reverse(); // oldest first
    if (!pending.length) return { synced: 0, failed: 0 };

    try {
      await callScript(s, { action: "append", rows: pending.map(toRow) });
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
    record.sync = record.status === "disabled" && sheetConfigured(s) ? "pending" : "off";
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
          const data = await callScript(msg.settings, { action: "ping" });
          return reply({ ok: true, sheet: data.sheet, tab: data.tab });
        } catch (err) {
          return reply({ ok: false, error: err.message });
        }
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

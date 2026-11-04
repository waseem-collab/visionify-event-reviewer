// Visionify Event Reviewer → Google Sheets
// Deploy: Deploy > New deployment > Web app
//   Execute as: Me    Who has access: Anyone
// Updating: paste the new code, click Save, then Deploy > Manage deployments > Edit > Version: New version > Deploy.
// The key below must match the one in the extension. Don't share it.
//
// The extension sends its column names with every request. Missing columns are inserted
// automatically, so adding a column in the extension doesn't need a script update.

const KEY = "__KEY__";
const VERSION = 4;

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.secret !== KEY) return reply({ ok: false, error: "The key doesn't match. Copy the script again from the extension." });
    const headers = body.headers || [];
    if (!headers.length) return reply({ ok: false, error: "The extension didn't send column names. Update the extension." });

    let ss;
    try {
      ss = SpreadsheetApp.openByUrl(body.sheetUrl);
    } catch (err) {
      return reply({ ok: false, error: "Can't open that sheet. Check the link and that you can edit it." });
    }
    const tabName = body.tab || "Reviews";

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
      const col = ensureColumns(sheet, headers);

      if (body.action === "ping") return reply({ ok: true, sheet: ss.getName(), tab: tabName });

      // A row counts as already added if it has the same Event ID and Reviewed Date.
      const idCol = col["Event ID"], dateCol = col["Reviewed Date"];
      const width = sheet.getLastColumn();
      const last = sheet.getLastRow();
      const existing = new Set();
      if (last > 1 && idCol && dateCol) {
        for (const r of sheet.getRange(2, 1, last - 1, width).getDisplayValues()) existing.add(r[idCol - 1] + "|" + r[dateCol - 1]);
      }

      const out = [];
      for (const values of body.rows || []) {
        const row = new Array(width).fill("");
        headers.forEach((h, i) => (row[col[h] - 1] = values[i] == null ? "" : String(values[i])));
        const k = idCol && dateCol ? row[idCol - 1] + "|" + row[dateCol - 1] : null;
        if (k && existing.has(k)) continue;
        if (k) existing.add(k);
        out.push(row);
      }
      if (out.length) {
        const range = sheet.getRange(last + 1, 1, out.length, width);
        range.setNumberFormat("@"); // keep IDs, links and dates as plain text
        range.setValues(out);
      }
      return reply({ ok: true, added: out.length });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return reply({ ok: false, error: String((err && err.message) || err) });
  }
}

// Makes sure every header exists, inserting missing ones next to their neighbour in the
// extension's order. Returns { header: column number }.
function ensureColumns(sheet, headers) {
  if (sheet.getLastRow() === 0 || sheet.getLastColumn() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold");
    sheet.setFrozenRows(1);
    return indexHeaders(sheet);
  }

  let col = indexHeaders(sheet);
  let addedUrl = false;
  headers.forEach((h, i) => {
    if (col[h]) return;
    // Insert after the nearest earlier header that exists (or at the start).
    let after = 0;
    for (let j = i - 1; j >= 0; j--) if (col[headers[j]]) { after = col[headers[j]]; break; }
    if (after) sheet.insertColumnAfter(after);
    else sheet.insertColumnBefore(1);
    sheet.getRange(1, after + 1).setValue(h).setFontWeight("bold");
    if (h === "URL") addedUrl = true;
    col = indexHeaders(sheet);
  });

  // Older sheets kept the full link in "Event ID". When the URL column is first added,
  // split those links into the plain ID and the URL.
  const rowsCount = sheet.getLastRow() - 1;
  if (addedUrl && rowsCount > 0 && col["Event ID"]) {
    const ids = [], urls = [];
    for (const [v] of sheet.getRange(2, col["Event ID"], rowsCount, 1).getDisplayValues()) {
      const m = String(v).match(/\/events\/(\d+)/) || String(v).match(/^(\d+)$/);
      ids.push([m ? m[1] : v]);
      urls.push([m ? "https://app.visionify.ai/events/" + m[1] : ""]);
    }
    sheet.getRange(2, col["Event ID"], rowsCount, 1).setNumberFormat("@").setValues(ids);
    sheet.getRange(2, col["URL"], rowsCount, 1).setNumberFormat("@").setValues(urls);
  }
  sheet.setFrozenRows(1);
  return col;
}

function indexHeaders(sheet) {
  const width = Math.max(sheet.getLastColumn(), 1);
  const map = {};
  sheet.getRange(1, 1, 1, width).getDisplayValues()[0].forEach((h, i) => {
    if (h && !map[h]) map[h] = i + 1;
  });
  return map;
}

// Opening the Web app URL in a browser shows this, so you can check which version is live.
function doGet() {
  return ContentService.createTextOutput("Event Reviewer sheet script is live. Version " + VERSION + ".");
}

function reply(obj) {
  obj.version = VERSION;
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

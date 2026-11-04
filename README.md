# Visionify Event Reviewer

Chrome extension for reviewing Visionify events. Click the **FP stamp** on an event page and it:

1. Notes the event ID, company, site, event generated date ("Detected") and today's date/time.
2. Clicks **Disable**, types your comment (`FP` by default) and clicks **Submit**.
3. Adds a row to your Google Sheet (optional).

## Install
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Refresh any open `app.visionify.ai` tabs.

After changing the code, click reload ↻ on the extension card, then refresh the Visionify tab.

## Use
- **Click** the stamp (or press **Alt+Shift+F**) on an event page.
- **Comment bubble** (above the stamp): click it to write a comment or pick a saved one, then press **Disable** (or Enter). Comments you use are saved for next time. You can also manage them under **Settings › Saved comments**.
- **Drag** either bubble to move both. It remembers its position. The small badge shows how many events you've reviewed today.
- The stamp turns green and presses down when the event is disabled, or turns red with a message saying what went wrong.
- Click the extension icon to open the Event Reviewer page in a new tab: see your reviews, copy them, download a CSV, or change settings. Settings are kept only when you click **Save** (or press Ctrl+S).

## Google Sheet setup (one time)
Open the extension, go to the **Google Sheet** tab, and follow the three steps:

1. Paste your Google Sheet link (and optionally a tab name, `Reviews` by default).
2. Click **Copy script**, then **Open Apps Script**. Replace the code with the copied script, then go to
   **Deploy › New deployment › Web app**. Set **Execute as: Me** and **Who has access: Anyone**, deploy, and allow access.
3. Paste the Web app URL (ends in `/exec`) and click **Save**. Saving checks the connection; **Test connection** checks it without saving.

Each review is added as a row: Event ID, Company, Site, Camera, Scenario, Event Name, Event Generated Date, Reviewed Date, URL, Comment.
Scenario is the event's scenario (e.g. "PPE Compliance"); Event Name is the "Detected events" tags (e.g. "No Helmet").
The extension sends its column names with every request, and the script inserts any column missing from the sheet,
so future column changes don't need a script update. Older sheets are upgraded in place (existing rows are kept).

**Updating the script:** paste the newly copied code into Apps Script, then choose **Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy**. The Web app URL stays the same.

The copied script contains a private key unique to your browser. Only requests with that key can write to your sheet, so don't share the script.

You can switch to a different sheet any time by pasting a new link and clicking **Save**. The same script works for any sheet you can edit.

## Files
| File | Purpose |
| --- | --- |
| `content.js` | Stamp button, reads the event page, runs the Disable flow |
| `background.js` | Saves reviews, sends them to Google Sheets, keyboard shortcut |
| `popup.*` | Event Reviewer page, opens in a tab (Reviews, Google Sheet, Settings) |
| `apps-script.gs` | Google Apps Script connector (copied from the panel with your key filled in) |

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
- **Note bubble** (top, bookmark icon): logs the event with your comment and all its details **without disabling it**. These rows show **Noted** in the sheet's Action column.
- **Drag** any bubble to move all of them. It remembers its position. The small badge shows how many events you've reviewed today.
- The stamp turns green and presses down when the event is disabled, or turns red with a message saying what went wrong.
- Click the extension icon to open the Event Reviewer page in a new tab: see your reviews, copy them, download a CSV, or change settings. Settings are kept only when you click **Save** (or press Ctrl+S).

## Google Sheet
On the **Google Sheet** tab, paste your sheet link and click **Connect**. Google asks you to sign in and allow access once; after that, every review is added as a row automatically.

- Rows go into the tab that was open when you copied the link (the `#gid=` part); without it, the first tab.
- The Google account you sign in with needs edit access to the sheet.
- Columns: Event ID, Company, Site, Camera, Scenario, Event Name, Event Generated Date, Reviewed Date, URL, Action (Disabled or Noted), Comment, Phi3 Response (the AI Analysis model output). Missing columns are added to the sheet automatically, existing rows are kept, and a row with the same Event ID and Reviewed Date is never added twice.
- If sending fails (offline, signed out), reviews wait and are retried every 5 minutes, or when you click **Send waiting reviews**.

An Apps Script route is still available under **Advanced** on the same tab, for anyone who can't use Google sign-in.

## One-time Google sign-in setup (whoever maintains the extension)
Google requires an OAuth client for the extension. This is done once; everyone who installs this repo then only pastes a sheet link.

The extension has a fixed ID on every computer (from the `key` in `manifest.json`): `fbbeinlelnidikacdbpmdbjehblnjmgm`.

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project (e.g. "Event Reviewer").
2. **APIs & Services › Library**: enable **Google Sheets API**.
3. **APIs & Services › OAuth consent screen** (Google Auth Platform): user type **Internal** if everyone is in your Google Workspace (no review needed), otherwise **External** and add the reviewers as test users. Add the scope `.../auth/spreadsheets`.
4. **APIs & Services › Credentials › Create credentials › OAuth client ID**: type **Web application**. Under **Authorized redirect URIs** add
   `https://fbbeinlelnidikacdbpmdbjehblnjmgm.chromiumapp.org/`
5. Copy the client ID (`….apps.googleusercontent.com`) into `manifest.json` › `oauth2` › `client_id`, replacing `REPLACE_WITH_YOUR_CLIENT_ID.apps.googleusercontent.com`. Commit it; a client ID isn't a secret.

## Backup
**Settings › Backup** downloads your reviews, saved comments and settings as a file, and loads them on another computer.

## Files
| File | Purpose |
| --- | --- |
| `content.js` | Stamp button, reads the event page, runs the Disable flow |
| `background.js` | Saves reviews, Google sign-in, writes rows with the Sheets API, keyboard shortcut |
| `popup.*` | Event Reviewer page, opens in a tab (Reviews, Google Sheet, Settings) |
| `apps-script.gs` | Optional Apps Script connector (Advanced), copied from the panel with your key filled in |

(() => {
  "use strict";
  if (window.__eventReviewerLoaded) return;
  window.__eventReviewerLoaded = true;

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  // No leading \b: the label and value are adjacent text ("Detected04 Nov…"). "Sept" is en-GB for September.
  const DATE_RE = /(?<!\d)\d{1,2}\s+[A-Z][a-z]{2,3}\s+\d{4},?\s*\d{1,2}:\d{2}(?:\s*[AaPp]\.?[Mm]\.?)?/;
  const FAB_SIZE = 56;

  let busy = false;

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
  const alive = () => Boolean(chrome.runtime && chrome.runtime.id);
  const getStore = (keys) => new Promise((r) => chrome.storage.local.get(keys, r));
  const setStore = (obj) => new Promise((r) => chrome.storage.local.set(obj, r));
  const send = (msg) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => resolve(chrome.runtime.lastError ? null : res));
      } catch {
        resolve(null);
      }
    });

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  }

  async function waitFor(fn, timeout = 6000, interval = 100) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function formatDate(d) {
    const h = d.getHours() % 12 || 12;
    const ap = d.getHours() < 12 ? "AM" : "PM";
    return `${String(d.getDate()).padStart(2, "0")} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(h).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${ap}`;
  }

  const isEventPage = () => /\/events\/\d+/.test(location.pathname);

  // ---------- reading the page ----------
  function getEventId() {
    const m = location.pathname.match(/\/events\/(\d+)/);
    if (m) return m[1];
    const h = [...document.querySelectorAll("h1,h2,h3")].find((e) => /Event\s*#\d+/.test(e.textContent));
    return h ? h.textContent.match(/#(\d+)/)[1] : "";
  }

  // Top bar, left to right: [clock UTC+..] [COMPANY] [SITE] [icon buttons] [EN]
  function getCompanyAndSite() {
    const header = document.querySelector("header");
    let els = header ? [...header.querySelectorAll("button, [role=button], [role=combobox]")] : [];
    if (!els.length) {
      els = [...document.querySelectorAll("button, [role=button], [role=combobox]")].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.top >= 0 && r.top < 110 && r.left > 250;
      });
    }
    els = els.filter((b) => !els.some((o) => o !== b && o.contains(b)));
    const texts = els
      .filter(isVisible)
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      .map((b) => clean(b.textContent))
      .filter((t) => t && !/UTC|GMT|\d{1,2}:\d{2}/i.test(t) && !/^\d+$/.test(t) && !/^[A-Z]{2}$/.test(t));
    return { company: texts[0] || "", site: texts[1] || "" };
  }

  // Own text of an element, ignoring text inside its children (icons, badges).
  const ownText = (el) =>
    clean([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" "));

  // Visionify renders: div.ev-ov-cell > span.ev-ov-k ("Detected") + span.ev-ov-v ("04 Nov 2026, 10:54 AM").
  function getDetectedDate() {
    const cells = [...document.querySelectorAll(".ev-ov-cell")];
    const cell = cells.find((c) => /detected/i.test(clean((c.querySelector(".ev-ov-k") || {}).textContent)));
    const value = cell && clean((cell.querySelector(".ev-ov-v") || {}).textContent);
    if (value) return value;
    // Non-English UI: the label is translated, so take the first cell value that looks like a date.
    for (const c of cells) {
      const m = clean((c.querySelector(".ev-ov-v") || {}).textContent).match(DATE_RE);
      if (m) return m[0];
    }
    // Fallback if the markup changes: find the "Detected" label and climb until a date appears.
    const labels = [...document.querySelectorAll("body *")].filter(
      (e) => /^detected$/i.test(ownText(e)) && isVisible(e)
    );
    for (const label of labels) {
      let node = label;
      for (let i = 0; i < 5 && node; i++) {
        const m = clean(node.textContent).match(DATE_RE);
        if (m) return m[0];
        node = node.parentElement;
      }
    }
    return "";
  }

  // Overview card fields: div.ev-ov-cell > span.ev-ov-k (label) + .ev-ov-v (value, a link for cameras).
  function getOverviewValue(labelRe) {
    const cell = [...document.querySelectorAll(".ev-ov-cell")].find((c) =>
      labelRe.test(clean((c.querySelector(".ev-ov-k") || {}).textContent))
    );
    return cell ? clean((cell.querySelector(".ev-ov-v") || {}).textContent) : "";
  }

  // Scenario title, e.g. "PPE Compliance" (h2.ev-ov-title in the overview card).
  function getScenario() {
    const h = document.querySelector(".ev-overview .ev-ov-title, .ev-ov-title");
    return h ? clean(h.textContent) : "";
  }

  // "Detected events" chips, e.g. "No Helmet". Several are joined with commas.
  function getEventNames() {
    const blocks = [...document.querySelectorAll(".ev-chips-block")];
    const block =
      blocks.find((b) => /detected/i.test(clean((b.querySelector(".ev-chips-k") || {}).textContent))) || blocks[0];
    if (!block) return "";
    return [...block.querySelectorAll(".ev-chip")].map((c) => clean(c.textContent)).filter(Boolean).join(", ");
  }

  // Phi-3 vision model output behind the "AI Analysis" card. Read from Visionify's own API with the
  // page's sign-in (same origin, same token the app uses); falls back to the text shown on the page.
  const PHI3_MAX = 45000; // Google Sheets cells hold 50,000 characters
  async function getPhi3Response(eventId) {
    try {
      const token = localStorage.getItem("visionai_v2_token");
      const site = localStorage.getItem("visionai_v2_site_uuid");
      if (token && eventId) {
        const res = await fetch(`${location.origin}/api/v1/events/${eventId}`, {
          headers: { Authorization: `Bearer ${token}`, ...(site ? { "site-uuid": site } : {}) },
          credentials: "include",
        });
        if (res.ok) {
          const ev = ((await res.json()) || {}).event || {};
          const raw = ev.phi3_vision_response;
          if (raw != null && raw !== "") {
            const text = typeof raw === "string" ? raw.trim() : JSON.stringify(raw);
            return text.slice(0, PHI3_MAX);
          }
        }
      }
    } catch {}
    const shown = document.querySelector(".ev-ai-reason");
    return shown ? clean(shown.textContent).slice(0, PHI3_MAX) : "";
  }

  function collectEventInfo() {
    const { company, site } = getCompanyAndSite();
    const now = new Date();
    return {
      id: `${getEventId()}-${now.getTime()}`,
      eventId: getEventId(),
      company,
      site,
      camera: getOverviewValue(/^camera$/i),
      scenario: getScenario(),
      eventName: getEventNames(),
      eventDate: getDetectedDate(),
      reviewDate: formatDate(now),
      reviewedAt: now.toISOString(),
      url: `https://app.visionify.ai/events/${getEventId()}`,
    };
  }

  // ---------- disabling the event ----------
  const findButton = (root, re) =>
    [...root.querySelectorAll("button, [role=button]")].find((b) => re.test(clean(b.textContent)) && isVisible(b));

  function setReactValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function findOpenDialog() {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')].filter(isVisible);
    return dialogs.find((d) => d.querySelector("textarea, input[type=text], input:not([type])")) || dialogs[0] || null;
  }

  async function disableEvent(comment) {
    const disableBtn = findButton(document, /^disable$/i);
    if (!disableBtn) {
      if (findButton(document, /^enable$/i)) throw new Error("This event is already disabled. Enable it first if you want to change the reason.");
      throw new Error("No Disable button on this page.");
    }
    disableBtn.click();

    const dialog = await waitFor(findOpenDialog, 5000);
    if (!dialog) throw new Error("The Disable popup didn't open.");

    // Visionify's Disable popup has a "Reason" textarea (.rv-textarea). Any text left over from
    // a previous disable is replaced, so the reason is exactly the chosen comment.
    const field = await waitFor(
      () => dialog.querySelector("textarea.rv-textarea, textarea, input[type=text], input:not([type]), [contenteditable=true]"),
      3000
    );
    if (!field) throw new Error("No reason box in the Disable popup.");
    field.focus();
    const current = () => clean(field.isContentEditable ? field.textContent : field.value);
    for (let attempt = 0; attempt < 3 && current() !== clean(comment); attempt++) {
      if (field.isContentEditable) {
        document.execCommand("selectAll", false);
        document.execCommand("insertText", false, comment);
      } else {
        setReactValue(field, comment);
      }
      await sleep(80); // let the app re-render before checking
    }
    if (current() !== clean(comment)) throw new Error(`Couldn't write "${comment}" into the reason box.`);

    const submit = await waitFor(() => {
      const b = findButton(dialog, /^submit$/i) || findButton(dialog, /^(confirm|disable)$/i);
      return b && !b.disabled && b.getAttribute("aria-disabled") !== "true" ? b : null;
    }, 3000);
    if (!submit) throw new Error("Submit stayed disabled in the popup.");
    submit.click();

    const closed = await waitFor(() => !document.body.contains(dialog) || !isVisible(dialog), 8000);
    if (!closed) throw new Error("The popup is still open after Submit. Check the page.");
  }

  // ---------- main action ----------
  const MAX_SAVED_COMMENTS = 30;

  async function rememberComment(text) {
    const { savedComments = [] } = await getStore(["savedComments"]);
    const list = [text, ...savedComments.filter((c) => c !== text)].slice(0, MAX_SAVED_COMMENTS);
    await setStore({ savedComments: list });
  }

  // customComment: text from the comment bubble; otherwise the default comment (FP) is used.
  async function review(customComment) {
    if (busy || !alive()) return false;
    if (!isEventPage()) {
      toast("error", "Open an event first", "The stamp works on event pages only.");
      return false;
    }

    const info = collectEventInfo();
    info.phi3 = await getPhi3Response(info.eventId); // read before disabling, while the page is unchanged
    if (!info.eventId) {
      toast("error", "Couldn't find the event ID", "Reload the page and try again.");
      return false;
    }

    const { records = [], comment: defaultComment = "FP" } = await getStore(["records", "comment"]);
    const comment = customComment || defaultComment;
    const prior = records.find((r) => r.eventId === info.eventId && r.status === "disabled");
    if (prior && !(await confirmAgain(info.eventId, prior.reviewDate))) return false;

    busy = true;
    setState("working");
    info.comment = comment;
    try {
      await disableEvent(comment);
      info.status = "disabled";
    } catch (err) {
      info.status = "failed";
      info.error = err.message;
    }

    const res = await send({ type: "record:add", record: info });
    busy = false;

    if (info.status === "failed") {
      setState("error");
      toast("error", `#${info.eventId} not disabled`, info.error);
      return false;
    }
    if (customComment) rememberComment(customComment);
    setState("done");
    const where = [info.company, info.site].filter(Boolean).join(", ");
    const sheet = res && res.sync === "synced" ? "Added to Google Sheet." : res && res.sync === "error" ? `Sheet: ${res.syncError}` : "";
    const label = comment.length > 40 ? comment.slice(0, 40) + "…" : comment;
    toast(res && res.sync === "error" ? "warn" : "success", `#${info.eventId} disabled: ${label}`, [where, sheet].filter(Boolean).join("\n"));
    refreshCount();
    return true;
  }

  // Logs the event with a comment and all its details, without disabling it in Visionify.
  async function noteEvent(text) {
    if (busy || !alive()) return false;
    if (!isEventPage()) {
      toast("error", "Open an event first", "Notes work on event pages only.");
      return false;
    }
    const info = collectEventInfo();
    if (!info.eventId) {
      toast("error", "Couldn't find the event ID", "Reload the page and try again.");
      return false;
    }
    busy = true;
    info.phi3 = await getPhi3Response(info.eventId);
    info.comment = text;
    info.status = "noted";
    const res = await send({ type: "record:add", record: info });
    busy = false;
    rememberComment(text);
    const where = [info.company, info.site].filter(Boolean).join(", ");
    const sheet = res && res.sync === "synced" ? "Added to Google Sheet." : res && res.sync === "error" ? `Sheet: ${res.syncError}` : "";
    const label = text.length > 40 ? text.slice(0, 40) + "…" : text;
    toast(res && res.sync === "error" ? "warn" : "success", `#${info.eventId} noted, not disabled: ${label}`, [where, sheet].filter(Boolean).join("\n"));
    return true;
  }

  // ---------- UI ----------
  const FONT = 'ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif';
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    .dock {
      position: fixed; right: 28px; bottom: 28px; z-index: 2147483646;
      display: flex; flex-direction: column; align-items: center; gap: 10px;
      font-family: ${FONT};
    }
    .dock.dragging, .dock.dragging * { cursor: grabbing !important; }

    .fab {
      position: relative; width: ${FAB_SIZE}px; height: ${FAB_SIZE}px;
      display: grid; place-items: center; border: 0; padding: 0; border-radius: 16px;
      background: #1c1b3f; color: #fff; cursor: grab; touch-action: none; user-select: none;
      box-shadow: 0 1px 0 rgba(255,255,255,.08) inset, 0 10px 24px -8px rgba(28,27,63,.55), 0 2px 6px rgba(28,27,63,.25);
      transition: transform .14s ease, background-color .2s ease;
    }
    .fab:hover { transform: translateY(-2px); }
    .fab:focus-visible, .cbtn:focus-visible, .nbtn:focus-visible { outline: 3px solid #8b8cf8; outline-offset: 3px; }
    .seal {
      position: relative; width: 38px; height: 38px; border-radius: 50%; display: grid; place-items: center;
      border: 2px solid #ff5a6a; color: #ff5a6a; font-weight: 800; font-size: 14px; letter-spacing: .5px;
      transform: rotate(-12deg); transition: color .2s, border-color .2s;
    }
    .seal::before { content: ""; position: absolute; inset: 3px; border-radius: 50%; border: 1px dashed rgba(255,90,106,.5); }
    .count {
      position: absolute; top: -7px; right: -7px; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 11px;
      background: #fff; color: #1c1b3f; font: 700 11px/22px ${FONT}; text-align: center;
      box-shadow: 0 0 0 2px #1c1b3f; font-variant-numeric: tabular-nums;
    }
    .count:empty { display: none; }
    .fab.working .seal { border-color: rgba(255,255,255,.25); border-top-color: #fff; color: transparent; animation: spin .8s linear infinite; }
    .fab.working .seal::before { display: none; }
    .fab.done { background: #12805c; }
    .fab.done .seal { border-color: #fff; color: #fff; animation: stamp .45s cubic-bezier(.2,1.6,.4,1); }
    .fab.done .seal::before, .fab.error .seal::before { border-color: rgba(255,255,255,.55); }
    .fab.error { background: #c62839; animation: shake .4s; }
    .fab.error .seal { border-color: #fff; color: #fff; }
    .dock.off .seal, .dock.off .cbtn svg, .dock.off .nbtn svg { opacity: .45; }
    @keyframes spin { to { transform: rotate(348deg); } }
    @keyframes stamp { 0% { transform: rotate(-12deg) scale(1.9); opacity: 0; } 60% { transform: rotate(-12deg) scale(.9); opacity: 1; } 100% { transform: rotate(-12deg) scale(1); } }
    @keyframes shake { 20%,60% { translate: -4px 0; } 40%,80% { translate: 4px 0; } }

    /* Comment bubble: lighter and smaller than the stamp, so the stamp stays the main action */
    .cbtn {
      width: 44px; height: 44px; border-radius: 22px 22px 22px 6px; border: 0; padding: 0;
      display: grid; place-items: center; cursor: grab; touch-action: none; user-select: none;
      background: #fff; color: #1c1b3f;
      box-shadow: 0 0 0 1px #e2e4ee, 0 8px 20px -8px rgba(28,27,63,.45);
      transition: transform .14s ease, background-color .15s, color .15s;
    }
    .cbtn:hover { transform: translateY(-2px); }
    .cbtn[aria-expanded="true"] { background: #1c1b3f; color: #fff; box-shadow: 0 8px 20px -8px rgba(28,27,63,.6); }
    .cbtn svg { width: 20px; height: 20px; }

    /* Note bubble: logs without disabling. Square-ish so it reads as a different kind of action. */
    .nbtn {
      width: 40px; height: 40px; border-radius: 12px; border: 0; padding: 0;
      display: grid; place-items: center; cursor: grab; touch-action: none; user-select: none;
      background: #fff; color: #9a6512;
      box-shadow: 0 0 0 1px #f0dcb4, 0 8px 20px -8px rgba(28,27,63,.4);
      transition: transform .14s ease, background-color .15s, color .15s;
    }
    .nbtn:hover { transform: translateY(-2px); }
    .nbtn[aria-expanded="true"] { background: #9a6512; color: #fff; box-shadow: 0 8px 20px -8px rgba(154,101,18,.6); }
    .nbtn svg { width: 18px; height: 18px; }
    .pop.note .send { background: #1c1b3f; }
    .pop.note .send:hover { background: #3a3966; }
    .pop.note .send:disabled { background: #1c1b3f; }

    /* Comment panel */
    .pop {
      position: fixed; z-index: 2147483647; width: 320px; max-height: min(460px, calc(100vh - 32px));
      display: none; flex-direction: column; background: #fff; color: #1c1b3f; border-radius: 14px;
      box-shadow: 0 0 0 1px #e2e4ee, 0 24px 60px -18px rgba(28,27,63,.5);
      font: 13px/1.45 ${FONT};
    }
    .pop.open { display: flex; animation: pop-in .14s ease-out; }
    @keyframes pop-in { from { opacity: 0; transform: translateY(6px); } }
    .pop-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 14px 16px 10px; }
    .pop-head b { font-size: 14px; font-weight: 700; }
    .pop-head span { color: #676b83; font-size: 12px; font-variant-numeric: tabular-nums; }
    .compose { padding: 0 16px 12px; }
    textarea {
      display: block; width: 100%; min-height: 64px; max-height: 140px; resize: vertical; padding: 9px 11px;
      border: 1px solid #e2e4ee; border-radius: 10px; font: 13px/1.45 ${FONT}; color: #1c1b3f; background: #fff;
    }
    textarea:focus { outline: none; border-color: #8b8cf8; box-shadow: 0 0 0 3px rgba(139,140,248,.25); }
    .compose-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
    .hint { color: #8a8ea3; font-size: 11.5px; }
    .send {
      font: 600 13px ${FONT}; height: 32px; padding: 0 14px; border-radius: 8px; border: 0; cursor: pointer; white-space: nowrap; flex: none;
      background: #c62839; color: #fff;
    }
    .send:hover { background: #a91f30; }
    .send:disabled { opacity: .45; cursor: default; background: #c62839; }
    .send:focus-visible { outline: 3px solid #8b8cf8; outline-offset: 2px; }
    .saved-h { padding: 10px 16px 6px; border-top: 1px solid #f0f1f6; color: #676b83; font-size: 12px; font-weight: 600; }
    .saved { list-style: none; margin: 0; padding: 0 8px 8px; overflow-y: auto; }
    .saved li { display: flex; align-items: center; border-radius: 8px; }
    .saved li:hover { background: #f4f5fa; }
    .use {
      flex: 1; min-width: 0; text-align: left; border: 0; background: none; cursor: pointer; padding: 7px 8px;
      font: 13px/1.4 ${FONT}; color: #1c1b3f; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 8px;
    }
    .use:focus-visible, .del:focus-visible { outline: 2px solid #8b8cf8; outline-offset: -2px; }
    .del {
      flex: none; width: 26px; height: 26px; margin-right: 4px; border: 0; border-radius: 6px; background: none; cursor: pointer;
      color: #8a8ea3; font-size: 16px; line-height: 1; opacity: 0;
    }
    .saved li:hover .del, .del:focus-visible { opacity: 1; }
    .del:hover { background: #fde8eb; color: #c62839; }
    .saved-empty { padding: 4px 16px 14px; color: #8a8ea3; font-size: 12px; }

    .tip {
      position: fixed; z-index: 2147483646; pointer-events: none; opacity: 0; transition: opacity .12s;
      background: #1c1b3f; color: #fff; padding: 6px 10px; border-radius: 8px; white-space: nowrap;
      font: 500 12px/1.3 ${FONT};
    }
    .tip.show { opacity: 1; }
    .tip kbd { font: inherit; opacity: .6; margin-left: 8px; }

    .toast {
      position: fixed; left: 50%; bottom: 28px; z-index: 2147483647; width: max-content; max-width: min(420px, calc(100vw - 32px));
      display: grid; grid-template-columns: 22px 1fr; gap: 10px; align-items: start;
      padding: 12px 16px 12px 12px; border-radius: 12px; background: #1c1b3f; color: #fff;
      box-shadow: 0 16px 40px -12px rgba(28,27,63,.6);
      font: 13px/1.45 ${FONT};
      opacity: 0; transform: translate(-50%, 12px); pointer-events: none; transition: opacity .18s, transform .18s;
    }
    .toast.show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
    .toast .ico { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 12px; }
    .toast.success .ico { background: #12805c; } .toast.error .ico { background: #c62839; } .toast.warn .ico { background: #b7791f; }
    .toast b { display: block; font-weight: 650; }
    .toast .msg { color: #c9cae6; white-space: pre-line; }
    .toast .msg:empty { display: none; }

    .confirm { position: fixed; inset: 0; z-index: 2147483647; display: grid; place-items: center; background: rgba(28,27,63,.35); }
    .card { width: min(360px, calc(100vw - 32px)); background: #fff; color: #1c1b3f; border-radius: 14px; padding: 20px;
      font: 14px/1.5 ${FONT}; box-shadow: 0 24px 60px -16px rgba(28,27,63,.5); }
    .card h2 { margin: 0 0 6px; font-size: 16px; }
    .card p { margin: 0 0 18px; color: #676b83; }
    .row { display: flex; gap: 8px; justify-content: flex-end; }
    .btn { font: 600 13px ${FONT}; padding: 8px 14px; border-radius: 8px; border: 1px solid #e2e4ee; background: #fff; color: #1c1b3f; cursor: pointer; }
    .btn.primary { background: #1c1b3f; border-color: #1c1b3f; color: #fff; }
    .btn:focus-visible { outline: 3px solid #8b8cf8; outline-offset: 2px; }

    @media (prefers-reduced-motion: reduce) { *, *::before { animation: none !important; transition: none !important; } }
  `;

  const COMMENT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M8.5 10.5h7M8.5 14h4.5"/></svg>`;

  const NOTE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/><path d="M9 8h6M9 11.5h4"/></svg>`;

  let ui = null;
  let popMode = "disable"; // "disable" (comment bubble) or "note" (note bubble)

  function mount() {
    if (ui && document.documentElement.contains(ui.host)) return ui;
    const host = document.createElement("div");
    host.id = "event-reviewer-root";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${CSS}</style>
      <div class="dock">
        <button class="nbtn" type="button" aria-label="Note this event without disabling it" aria-haspopup="dialog" aria-expanded="false">${NOTE_ICON}</button>
        <button class="cbtn" type="button" aria-label="Disable with a comment" aria-haspopup="dialog" aria-expanded="false">${COMMENT_ICON}</button>
        <button class="fab" type="button" aria-label="Mark this event as false positive">
          <span class="seal">FP</span><span class="count"></span>
        </button>
      </div>
      <div class="pop" role="dialog" aria-label="Disable with a comment">
        <div class="pop-head"><b class="pop-title">Disable with a comment</b><span class="pop-ev"></span></div>
        <div class="compose">
          <textarea rows="3" maxlength="500" placeholder="Write a comment, or pick a saved one below" aria-label="Comment"></textarea>
          <div class="compose-row">
            <span class="hint">Enter to disable, Shift+Enter for a new line</span>
            <button class="send" type="button" disabled>Disable</button>
          </div>
        </div>
        <div class="saved-h">Saved comments</div>
        <ul class="saved"></ul>
      </div>
      <div class="tip" role="tooltip"></div>
      <div class="toast" role="status" aria-live="polite"><span class="ico"></span><div><b></b><span class="msg"></span></div></div>`;
    document.documentElement.appendChild(host);
    ui = {
      host,
      root,
      dock: root.querySelector(".dock"),
      fab: root.querySelector(".fab"),
      cbtn: root.querySelector(".cbtn"),
      nbtn: root.querySelector(".nbtn"),
      pop: root.querySelector(".pop"),
      text: root.querySelector("textarea"),
      send: root.querySelector(".send"),
      saved: root.querySelector(".saved"),
      tip: root.querySelector(".tip"),
      toast: root.querySelector(".toast"),
    };
    placeDock();
    wireDock();
    wirePop();
    refreshCount();
    return ui;
  }

  function unmount() {
    if (ui) ui.host.remove();
    ui = null;
  }

  function clampDock(x, y) {
    const w = ui.dock.offsetWidth, h = ui.dock.offsetHeight;
    return { x: clamp(x, 8, innerWidth - w - 8), y: clamp(y, 8, innerHeight - h - 8) };
  }

  async function placeDock() {
    const { fabPos } = await getStore(["fabPos"]);
    if (!ui || !fabPos) return;
    const p = clampDock(fabPos.x, fabPos.y);
    const s = ui.dock.style;
    s.left = p.x + "px";
    s.top = p.y + "px";
    s.right = s.bottom = "auto";
  }

  let stateTimer;
  function setState(state) {
    if (!ui) return;
    clearTimeout(stateTimer);
    ui.fab.classList.remove("working", "done", "error");
    if (state !== "idle") ui.fab.classList.add(state);
    ui.fab.setAttribute("aria-busy", String(state === "working"));
    if (state === "done" || state === "error") stateTimer = setTimeout(() => setState("idle"), 1800);
  }

  async function refreshCount() {
    if (!ui) return;
    const { records = [] } = await getStore(["records"]);
    if (!ui) return;
    const today = new Date().toDateString();
    const n = records.filter((r) => r.status === "disabled" && new Date(r.reviewedAt).toDateString() === today).length;
    ui.fab.querySelector(".count").textContent = n ? String(n) : "";
    ui.dock.classList.toggle("off", !isEventPage());
  }

  let toastTimer;
  function toast(kind, title, detail = "") {
    const t = mount().toast;
    t.className = `toast ${kind} show`;
    t.querySelector(".ico").textContent = kind === "success" ? "✓" : "!";
    t.querySelector("b").textContent = title;
    t.querySelector(".msg").textContent = detail;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), kind === "success" ? 3500 : 6000);
  }

  function confirmAgain(eventId, when) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "confirm";
      wrap.innerHTML = `<div class="card" role="alertdialog" aria-modal="true" aria-labelledby="er-h">
        <h2 id="er-h"></h2><p></p>
        <div class="row"><button class="btn" data-v="0">Cancel</button><button class="btn primary" data-v="1">Review again</button></div>
      </div>`;
      wrap.querySelector("h2").textContent = `Review #${eventId} again?`;
      wrap.querySelector("p").textContent = `You already marked this event on ${when}.`;
      const done = (v) => { wrap.remove(); resolve(v); };
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap) done(false);
        else if (e.target.dataset.v) done(e.target.dataset.v === "1");
      });
      wrap.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") done(false); });
      mount().root.appendChild(wrap);
      wrap.querySelector(".primary").focus();
    });
  }

  // ---------- tooltip ----------
  function showTip(target) {
    if (!ui || ui.dock.classList.contains("dragging") || ui.pop.classList.contains("open")) return;
    const id = getEventId();
    const onEvent = isEventPage() && id;
    if (target === ui.cbtn) {
      ui.tip.textContent = onEvent ? `Disable #${id} with a comment` : "Open an event to review it";
    } else if (target === ui.nbtn) {
      ui.tip.textContent = onEvent ? `Note #${id} with a comment (doesn't disable)` : "Open an event to note it";
    } else {
      ui.tip.textContent = onEvent ? `Mark #${id} as false positive` : "Open an event to review it";
      const k = document.createElement("kbd");
      k.textContent = "Alt+Shift+F";
      ui.tip.append(k);
    }
    ui.tip.classList.add("show");
    const r = target.getBoundingClientRect();
    const tw = ui.tip.offsetWidth, th = ui.tip.offsetHeight;
    // Prefer the left side of the dock so the tip never covers the other bubble.
    const left = r.left - tw - 10 >= 8 ? r.left - tw - 10 : r.right + 10;
    ui.tip.style.left = clamp(left, 8, innerWidth - tw - 8) + "px";
    ui.tip.style.top = clamp(r.top + r.height / 2 - th / 2, 8, innerHeight - th - 8) + "px";
  }
  const hideTip = () => ui && ui.tip.classList.remove("show");

  // ---------- dragging (either bubble moves the whole dock) ----------
  function wireDock() {
    const dock = ui.dock;
    let sx, sy, ox, oy, moved = false, down = false;

    const onClick = { fab: () => review(), cbtn: () => togglePop("disable"), nbtn: () => togglePop("note") };

    for (const [name, btn] of [["fab", ui.fab], ["cbtn", ui.cbtn], ["nbtn", ui.nbtn]]) {
      btn.addEventListener("pointerenter", () => showTip(btn));
      btn.addEventListener("pointerleave", hideTip);
      btn.addEventListener("focus", () => showTip(btn));
      btn.addEventListener("blur", hideTip);

      btn.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        down = true;
        moved = false;
        const r = dock.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
        btn.setPointerCapture(e.pointerId);
      });

      btn.addEventListener("pointermove", (e) => {
        if (!down) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (!moved && Math.hypot(dx, dy) < 5) return;
        if (!moved) { moved = true; dock.classList.add("dragging"); hideTip(); }
        const p = clampDock(ox + dx, oy + dy);
        dock.style.left = p.x + "px";
        dock.style.top = p.y + "px";
        dock.style.right = dock.style.bottom = "auto";
        if (ui.pop.classList.contains("open")) placePop();
      });

      btn.addEventListener("pointerup", (e) => {
        if (!down) return;
        down = false;
        btn.releasePointerCapture(e.pointerId);
        dock.classList.remove("dragging");
        if (moved) {
          const r = dock.getBoundingClientRect();
          setStore({ fabPos: { x: r.left, y: r.top } });
        } else {
          hideTip();
          onClick[name]();
        }
      });

      // Enter/Space don't produce pointer events
      btn.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick[name](); }
      });
    }
  }

  // ---------- comment panel ----------
  function placePop() {
    const d = ui.dock.getBoundingClientRect();
    const pw = ui.pop.offsetWidth, ph = ui.pop.offsetHeight;
    const left = d.left - pw - 12 >= 8 ? d.left - pw - 12 : d.right + 12;
    ui.pop.style.left = clamp(left, 8, innerWidth - pw - 8) + "px";
    ui.pop.style.top = clamp(d.bottom - ph, 8, innerHeight - ph - 8) + "px";
  }

  async function renderSaved() {
    const { savedComments = [] } = await getStore(["savedComments"]);
    if (!ui) return;
    const list = ui.saved;
    list.replaceChildren();
    if (!savedComments.length) {
      const li = document.createElement("li");
      li.className = "saved-empty";
      li.textContent = "Comments you use are saved here for next time.";
      list.append(li);
      return;
    }
    for (const c of savedComments) {
      const li = document.createElement("li");
      const use = document.createElement("button");
      use.type = "button";
      use.className = "use";
      use.textContent = c;
      use.title = c;
      use.addEventListener("click", () => {
        ui.text.value = c;
        ui.text.dispatchEvent(new Event("input"));
        ui.send.focus();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "del";
      del.textContent = "×";
      del.setAttribute("aria-label", `Remove saved comment: ${c}`);
      del.addEventListener("click", async () => {
        const { savedComments: cur = [] } = await getStore(["savedComments"]);
        await setStore({ savedComments: cur.filter((x) => x !== c) });
        renderSaved();
      });
      li.append(use, del);
      list.append(li);
    }
  }

  const POP_TEXT = {
    disable: { title: "Disable with a comment", hint: "Enter to disable, Shift+Enter for a new line", send: "Disable" },
    note: { title: "Note without disabling", hint: "Enter to save, Shift+Enter for a new line", send: "Save note" },
  };

  function openPop(mode = "disable") {
    popMode = mode;
    const id = getEventId();
    const t = POP_TEXT[mode];
    ui.pop.querySelector(".pop-ev").textContent = isEventPage() && id ? `#${id}` : "";
    ui.pop.querySelector(".pop-title").textContent = t.title;
    ui.pop.querySelector(".hint").textContent = t.hint;
    ui.send.textContent = t.send;
    ui.pop.setAttribute("aria-label", t.title);
    ui.pop.classList.toggle("note", mode === "note");
    ui.pop.classList.add("open");
    ui.cbtn.setAttribute("aria-expanded", String(mode === "disable"));
    ui.nbtn.setAttribute("aria-expanded", String(mode === "note"));
    hideTip();
    renderSaved().then(() => ui && placePop());
    placePop();
    ui.text.focus();
  }

  function closePop(returnFocus) {
    if (!ui || !ui.pop.classList.contains("open")) return;
    ui.pop.classList.remove("open");
    ui.cbtn.setAttribute("aria-expanded", "false");
    ui.nbtn.setAttribute("aria-expanded", "false");
    if (returnFocus) (popMode === "note" ? ui.nbtn : ui.cbtn).focus();
  }

  // Same bubble again closes the panel; the other bubble switches it to that mode.
  const togglePop = (mode) =>
    ui.pop.classList.contains("open") && popMode === mode ? closePop(false) : openPop(mode);

  async function submitComment() {
    const text = clean(ui.text.value);
    if (!text || busy) return;
    closePop(false);
    const ok = popMode === "note" ? await noteEvent(text) : await review(text);
    if (ok && ui) {
      ui.text.value = "";
      ui.send.disabled = true;
    }
  }

  function wirePop() {
    const { pop, text, send } = ui;
    text.addEventListener("input", () => (send.disabled = !clean(text.value)));
    send.addEventListener("click", submitComment);
    // Keep typing inside the panel from triggering Visionify's own keyboard shortcuts.
    for (const type of ["keydown", "keyup", "keypress"]) pop.addEventListener(type, (e) => e.stopPropagation());
    pop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closePop(true);
      if (e.key === "Enter" && !e.shiftKey && e.target === text) { e.preventDefault(); submitComment(); }
    });
    // Close when clicking anywhere outside the panel and the dock.
    document.addEventListener("pointerdown", (e) => {
      if (!ui || !ui.pop.classList.contains("open")) return;
      const path = e.composedPath();
      if (!path.includes(ui.pop) && !path.includes(ui.dock)) closePop(false);
    }, true);
  }

  // ---------- lifecycle ----------
  async function sync() {
    if (!alive()) return;
    const { enabled = true } = await getStore(["enabled"]);
    if (enabled) mount();
    else unmount();
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.enabled) sync();
    if (changes.fabPos && !changes.fabPos.newValue && ui) {
      const s = ui.dock.style;
      s.left = s.top = "";
      s.right = s.bottom = "";
    }
    if (changes.records) refreshCount();
    if (changes.savedComments && ui && ui.pop.classList.contains("open")) renderSaved();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "review:run") review();
  });

  addEventListener("resize", () => {
    if (!ui) return;
    placeDock();
    if (ui.pop.classList.contains("open")) placePop();
  });

  let lastPath = location.pathname;
  setInterval(() => {
    if (!alive()) return;
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      refreshCount();
      closePop(false);
    }
    sync(); // re-mounts if the app's re-render removed the buttons
  }, 1000);

  sync();
})();

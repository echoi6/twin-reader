// Background service worker: the "post office" between tabs.
// - Forwards a selection in one tab to the tab showing the other edition.
// - When you follow a link to another chapter in one tab, opens the same
//   chapter in the other tab's edition.

const OREILLY = ["https://*.oreilly.com/*"];
const DEFAULTS = { enabled: true, followLinks: true };

function parts(url) {
  try {
    const u = new URL(url);
    const segs = u.pathname.split("/");
    const file = segs.pop();
    return { dir: u.origin + segs.join("/") + "/", file, hash: u.hash };
  } catch {
    return null;
  }
}
const isBook = (url) => /\/library\/view\//.test(url || "");

// Tabs we are currently navigating ourselves, so we don't echo their moves back.
const following = new Map(); // tabId -> expiry time
const isFollowing = (id) => (following.get(id) || 0) > Date.now();
// Highlights waiting for a tab that is still loading its new chapter.
const pending = new Map(); // tabId -> message

async function otherEditionTabs(srcTab, srcUrl) {
  const src = parts(srcUrl);
  const tabs = await chrome.tabs.query({ url: OREILLY });
  let c = tabs.filter((t) => t.id !== srcTab.id && isBook(t.url) && parts(t.url)?.dir !== src?.dir);
  const sameWin = c.filter((t) => t.windowId === srcTab.windowId);
  if (sameWin.length) c = sameWin;
  return c;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  const tab = sender.tab;
  if (!msg || !tab) return;

  // ---- a selection: forward it to the other edition ----
  if (msg.type === "bt-select") {
    if (isFollowing(tab.id)) return; // the tab that is just following along doesn't lead
    (async () => {
      const file = parts(tab.url)?.file;
      const tabs = await chrome.tabs.query({ url: OREILLY });
      const others = tabs.filter((t) => t.id !== tab.id);
      const sameFile = others.filter((t) => file && parts(t.url)?.file === file);
      let targets = sameFile.filter((t) => t.windowId === tab.windowId);
      if (!targets.length) targets = sameFile;
      if (!targets.length) targets = others.filter((t) => t.windowId === tab.windowId);
      for (const t of others) if (isFollowing(t.id) && !targets.includes(t)) targets.push(t);
      for (const t of targets) {
        const out = { ...msg, type: "bt-show" };
        if (isFollowing(t.id)) pending.set(t.id, out); // deliver once it has loaded
        else chrome.tabs.sendMessage(t.id, out).catch(() => {});
      }
    })();
    return;
  }

  // ---- a tab reports its address (on load and whenever it changes) ----
  if (msg.type === "bt-url") {
    (async () => {
      // deliver a highlight that was waiting for this tab to load
      if (pending.has(tab.id)) {
        const out = pending.get(tab.id);
        pending.delete(tab.id);
        setTimeout(() => chrome.tabs.sendMessage(tab.id, out).catch(() => {}), 400);
      }

      const { lastUrls = {} } = await chrome.storage.session.get("lastUrls");
      const prev = lastUrls[tab.id];
      lastUrls[tab.id] = msg.url;
      await chrome.storage.session.set({ lastUrls });

      const s = await chrome.storage.sync.get(DEFAULTS);
      if (!s.enabled || !s.followLinks || !prev || isFollowing(tab.id)) return;
      const a = parts(prev), b = parts(msg.url);
      // only react to moving to another chapter of the same book
      if (!a || !b || !isBook(msg.url) || a.dir !== b.dir || a.file === b.file) return;

      let cands = await otherEditionTabs(tab, prev);
      const onOld = cands.filter((t) => parts(t.url)?.file === a.file);
      if (onOld.length) cands = onOld;
      for (const t of cands) {
        const p = parts(t.url);
        if (!p || p.file === b.file) continue;
        following.set(t.id, Date.now() + 5000);
        chrome.tabs.update(t.id, { url: p.dir + b.file + b.hash });
      }
    })();
  }
});

chrome.tabs.onRemoved.addListener(async (id) => {
  const { lastUrls = {} } = await chrome.storage.session.get("lastUrls");
  delete lastUrls[id];
  chrome.storage.session.set({ lastUrls });
});

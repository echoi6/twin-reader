// Content script: runs inside every O'Reilly page.
// 1. Splits the book text into "blocks" (headings, paragraphs, list items, code...).
// 2. When you select text (or Alt/Option+click), works out which block and
//    which sentence you're on, highlights it, and tells the background worker.
// 3. When the other tab reports a selection, finds the matching block here,
//    highlights it, and scrolls it into view.

(() => {
  const BLOCK_SEL = "h1,h2,h3,h4,h5,h6,p,li,pre,figure,table,blockquote,dt,dd";
  const CONTAINER_SEL = [
    "#sbo-rt-content",
    "#book-content",
    "[data-testid='contentViewer']",
    "article",
    "main",
  ];

  let settings = { enabled: true, autoScroll: true, sentences: true, followLinks: true };
  chrome.storage.sync.get(settings, (s) => (settings = s));
  chrome.storage.onChanged.addListener((changes) => {
    for (const k in changes) settings[k] = changes[k].newValue;
  });

  // ---------- styles ----------
  const style = document.createElement("style");
  style.textContent = `
    .bt-block {
      outline: 3px solid #f5b400 !important;
      outline-offset: 3px;
      background-color: rgba(255, 214, 0, 0.15) !important;
      border-radius: 3px;
    }
    ::highlight(bt-sentence) { background-color: rgba(255, 170, 0, 0.55); }
  `;
  document.documentElement.appendChild(style);

  // ---------- finding the book text ----------
  function getContainer() {
    for (const sel of CONTAINER_SEL) {
      const el = document.querySelector(sel);
      if (el && el.textContent.trim().length > 200) return el;
    }
    return document.body;
  }

  function getBlocks(root) {
    const all = [...root.querySelectorAll(BLOCK_SEL)];
    const set = new Set(all);
    return all.filter((el) => {
      // keep only outermost blocks (a <p> inside an <li> belongs to the <li>)
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (set.has(p)) return false;
      }
      if (el.getClientRects().length === 0) return false; // hidden
      const txt = el.textContent;
      // O'Reilly adds an "AI-translated" notice to translated editions; it has no English twin.
      if (/translation-feedback@oreilly\.com|AI를 사용하여 번역/.test(txt)) return false;
      return txt.trim() || el.matches("pre,figure,table");
    });
  }

  // ---------- matching blocks between editions ----------
  // Counting paragraphs breaks as soon as one edition has one extra or missing
  // block (a notice, a split paragraph, a caption). Instead, each block gets a
  // language-independent "fingerprint", and the two chapters are lined up like
  // a diff (sequence alignment), so one extra block only shifts things locally.

  function category(el) {
    if (/^H[1-6]$/.test(el.tagName)) return "h";
    if (el.tagName === "PRE") return "code";
    if (el.matches("figure,table")) return "media";
    return "text";
  }

  function nearestId(el, root) {
    for (let n = el; n && n !== root; n = n.parentElement) {
      // skip auto-generated ids like "idm45123..." which differ between editions
      if (n.id && !/^id[a-z]?\d{5,}/i.test(n.id)) return n.id;
    }
    return "";
  }

  // Things a translation keeps unchanged: inline code, numbers, Latin-script
  // technical terms (Korean text keeps words like "kubectl", "API", "Pod").
  function tokens(el) {
    const set = new Set();
    el.querySelectorAll("code,kbd,a").forEach((c) => {
      const t = c.textContent.trim().toLowerCase();
      if (t && t.length < 60) set.add(t);
    });
    const text = el.textContent;
    for (const m of text.matchAll(/\d+(?:[.,]\d+)*/g)) set.add(m[0]);
    for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.+#\-]{1,}/g)) set.add(m[0].toLowerCase());
    return [...set];
  }

  function signature(el, root) {
    const c = category(el);
    return {
      c,
      n: el.textContent.replace(/\s+/g, "").length,
      t: tokens(el),
      code: c === "code" ? el.textContent.replace(/\s+/g, " ").trim().slice(0, 300) : "",
      id: nearestId(el, root),
    };
  }

  function similarity(a, b, logRatio, bTokenSets, j, aSet) {
    let s;
    if (a.c === b.c) s = 0.4;
    else if (a.c === "code" || b.c === "code" || a.c === "media" || b.c === "media") s = -1.5;
    else s = -0.4; // heading vs text: possible (e.g. "Note" boxes) but unlikely
    if (a.c === "code" && b.c === "code") s += a.code === b.code ? 3 : 0.5;
    // shared invariant tokens (overlap coefficient)
    const bSet = bTokenSets[j];
    if (aSet.size && bSet.size) {
      let k = 0;
      for (const x of aSet) if (bSet.has(x)) k++;
      s += 2.5 * (k / Math.min(aSet.size, bSet.size));
    }
    // similar length, after allowing for English vs Korean length difference
    if (a.n > 0 && b.n > 0) {
      const d = Math.abs(Math.log(a.n / b.n) - logRatio);
      s += 1.2 * (1 - Math.min(1, d));
    }
    if (a.id && a.id === b.id) s += 1;
    return s;
  }

  // Needleman–Wunsch alignment; returns, for each source block, the matched target index.
  function align(src, dst) {
    const n = src.length, m = dst.length, W = m + 1;
    const GAP = -0.6;
    const totA = src.reduce((x, s) => x + s.n, 0) || 1;
    const totB = dst.reduce((x, s) => x + s.n, 0) || 1;
    const logRatio = Math.log(totA / totB);
    const srcSets = src.map((s) => new Set(s.t));
    const dstSets = dst.map((s) => new Set(s.t));
    const score = new Float32Array((n + 1) * W);
    const back = new Uint8Array((n + 1) * W); // 1 = diag, 2 = up, 3 = left
    for (let i = 1; i <= n; i++) { score[i * W] = i * GAP; back[i * W] = 2; }
    for (let j = 1; j <= m; j++) { score[j] = j * GAP; back[j] = 3; }
    for (let i = 1; i <= n; i++) {
      const a = src[i - 1], aSet = srcSets[i - 1];
      for (let j = 1; j <= m; j++) {
        const d = score[(i - 1) * W + j - 1] + similarity(a, dst[j - 1], logRatio, dstSets, j - 1, aSet);
        const u = score[(i - 1) * W + j] + GAP;
        const l = score[i * W + j - 1] + GAP;
        if (d >= u && d >= l) { score[i * W + j] = d; back[i * W + j] = 1; }
        else if (u >= l) { score[i * W + j] = u; back[i * W + j] = 2; }
        else { score[i * W + j] = l; back[i * W + j] = 3; }
      }
    }
    const map = new Int32Array(n).fill(-1);
    let i = n, j = m;
    while (i > 0 && j > 0) {
      const b = back[i * W + j];
      if (b === 1) { map[i - 1] = j - 1; i--; j--; }
      else if (b === 2) i--;
      else j--;
    }
    return map;
  }

  let alignCache = { key: "", map: null };
  function findMatch(srcSigs, srcIndex, list, root) {
    const dst = list.map((el) => signature(el, root));
    const key = JSON.stringify([srcSigs.length, srcSigs[0], srcSigs[srcSigs.length - 1], dst.length]);
    if (alignCache.key !== key) alignCache = { key, map: align(srcSigs, dst) };
    const map = alignCache.map;
    if (map[srcIndex] >= 0) return list[map[srcIndex]];
    // Source block had no twin (e.g. one paragraph was split in two in the
    // translation). Take the nearest matched block above and below, plus the
    // unmatched target blocks between them, and pick the most similar one.
    let lo = -1, hi = dst.length, loSrc = -1, hiSrc = -1;
    for (let i = srcIndex - 1; i >= 0; i--) if (map[i] >= 0) { lo = map[i]; loSrc = i; break; }
    for (let i = srcIndex + 1; i < map.length; i++) if (map[i] >= 0) { hi = map[i]; hiSrc = i; break; }
    const totA = srcSigs.reduce((x, s) => x + s.n, 0) || 1;
    const totB = dst.reduce((x, s) => x + s.n, 0) || 1;
    const logRatio = Math.log(totA / totB);
    const a = srcSigs[srcIndex], aSet = new Set(a.t);
    const dstSets = dst.map((s) => new Set(s.t));
    let best = -1, bestScore = -Infinity;
    for (let j = Math.max(0, lo); j <= Math.min(dst.length - 1, hi); j++) {
      // If this block is half of a split paragraph, it plus its matched
      // neighbour should together be about as long as the target block.
      let n = a.n;
      if (j === lo && loSrc === srcIndex - 1) n += srcSigs[loSrc].n;
      if (j === hi && hiSrc === srcIndex + 1) n += srcSigs[hiSrc].n;
      const sc = similarity({ ...a, n }, dst[j], logRatio, dstSets, j, aSet);
      if (sc > bestScore) { bestScore = sc; best = j; }
    }
    return best >= 0 ? list[best] : null;
  }

  // ---------- sentences ----------
  function textMap(el) {
    const nodes = [];
    let text = "";
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()); ) {
      nodes.push({ node: n, start: text.length });
      text += n.data;
    }
    return { nodes, text };
  }

  const ABBREV = /\b(e\.g|i\.e|etc|vs|cf|Fig|Mr|Ms|Dr|No)\.$/i;
  function sentenceSpans(text) {
    const spans = [];
    let s = 0;
    const re = /[.!?。！？]+["'”’)\]]*(?=\s|$)/g;
    let m;
    const push = (a, b) => {
      while (a < b && /\s/.test(text[a])) a++;
      while (b > a && /\s/.test(text[b - 1])) b--;
      if (b - a > 1) spans.push([a, b]);
    };
    while ((m = re.exec(text))) {
      const e = m.index + m[0].length;
      if (ABBREV.test(text.slice(Math.max(0, e - 6), e))) continue;
      push(s, e);
      s = e;
    }
    push(s, text.length);
    return spans;
  }

  function rangeFor(nodes, start, end) {
    const pos = (off) => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i].start <= off) {
          return [nodes[i].node, Math.min(off - nodes[i].start, nodes[i].node.data.length)];
        }
      }
      return [nodes[0].node, 0];
    };
    const r = document.createRange();
    r.setStart(...pos(start));
    r.setEnd(...pos(end));
    return r;
  }

  // ---------- highlighting ----------
  function clear() {
    document.querySelectorAll(".bt-block").forEach((x) => x.classList.remove("bt-block"));
    if (window.CSS && CSS.highlights) CSS.highlights.delete("bt-sentence");
  }

  function show(el, sIdx, sCount, scroll) {
    clear();
    el.classList.add("bt-block");
    if (settings.sentences && sIdx >= 0 && window.CSS && CSS.highlights && !el.matches("pre")) {
      const { nodes, text } = textMap(el);
      const spans = sentenceSpans(text);
      // Only highlight a single sentence when both editions split the
      // paragraph into the same number of sentences; otherwise the
      // whole-paragraph outline is the honest answer.
      if (nodes.length && spans.length === sCount && spans[sIdx]) {
        CSS.highlights.set("bt-sentence", new Highlight(rangeFor(nodes, ...spans[sIdx])));
      }
    }
    if (scroll) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function handle(node, range) {
    const root = getContainer();
    const list = getBlocks(root);
    const set = new Set(list);
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    while (el && !set.has(el)) el = el.parentElement;
    if (!el) return;

    let sIdx = -1;
    let sCount = 0;
    if (range && !el.matches("pre")) {
      const spans = sentenceSpans(textMap(el).text);
      const pre = document.createRange();
      pre.selectNodeContents(el);
      try {
        pre.setEnd(range.startContainer, range.startOffset);
        const off = pre.toString().length;
        sIdx = spans.findIndex(([, b]) => off < b);
        if (sIdx === -1) sIdx = spans.length - 1;
        sCount = spans.length;
      } catch {
        sIdx = -1;
      }
    }

    show(el, sIdx, sCount, false);
    chrome.runtime.sendMessage({
      type: "bt-select",
      index: list.indexOf(el),
      sigs: list.map((b) => signature(b, root)),
      sIdx,
      sCount,
    }).catch(() => {});
  }

  // ---------- events ----------
  document.addEventListener("mouseup", (e) => {
    if (!settings.enabled || e.altKey) return;
    setTimeout(() => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const r = sel.getRangeAt(0);
      handle(r.startContainer, r);
    }, 0);
  });

  // Alt+click (Option+click on Mac): match the spot under the cursor without selecting.
  document.addEventListener(
    "click",
    (e) => {
      if (!settings.enabled || !e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      const r = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
      handle(r ? r.startContainer : e.target, r);
    },
    true
  );

  // ---------- following links ----------
  // Report our address on load and whenever it changes (the reader may change
  // chapters without a full page load). The background worker uses this to
  // open the same chapter in the other edition.
  // When the address has a #target (a cross-reference like "see Figure 3-2"),
  // highlight that spot so the other tab jumps to its matching paragraph.
  function highlightHashTarget() {
    if (!location.hash || !settings.enabled || !settings.followLinks) return;
    let id;
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
    let tries = 0;
    const timer = setInterval(() => {
      const el = document.getElementById(id);
      if (!el && ++tries < 15) return;
      clearInterval(timer);
      if (!el) return;
      const list = getBlocks(getContainer());
      const block =
        list.find((b) => b === el || b.contains(el) || el.contains(b)) ||
        list.find((b) => el.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (block) handle(block, null);
    }, 200);
  }

  let lastHref = location.href;
  function onAddress() {
    chrome.runtime.sendMessage({ type: "bt-url", url: location.href }).catch(() => {});
    highlightHashTarget();
  }
  setTimeout(onAddress, 300);
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      onAddress();
    }
  }, 400);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") clear();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "bt-show" || !settings.enabled) return;
    const root = getContainer();
    const list = getBlocks(root);
    if (!list.length) return;
    const target = findMatch(msg.sigs, msg.index, list, root);
    if (target) show(target, msg.sIdx, msg.sCount, settings.autoScroll);
  });
})();

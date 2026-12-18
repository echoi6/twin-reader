const defaults = { enabled: true, autoScroll: true, sentences: true, followLinks: true };

chrome.storage.sync.get(defaults, (s) => {
  for (const k of Object.keys(defaults)) {
    const box = document.getElementById(k);
    box.checked = s[k];
    box.addEventListener("change", () => chrome.storage.sync.set({ [k]: box.checked }));
  }
});

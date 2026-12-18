# Twin Reader

Select text in one O'Reilly tab (for example, the English edition) and the matching paragraph lights up and scrolls into view in the other tab (the Korean edition). When both editions split that paragraph into the same number of sentences, the matching sentence is highlighted too.

## Install (about one minute)
1. Unzip this folder somewhere you'll keep it.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `twin-reader` folder.
5. Reload any O'Reilly tabs you already had open.

## Use
- Open the same chapter in both editions, side by side (Chrome Split View or two windows).
- **Select text** in either tab, or **Alt+click** (Option+click on Mac) without selecting.
- **Esc** clears the highlight.
- **Links follow along:** click a footnote, cross-reference or next-chapter link in either tab and the other tab goes to the same place in its edition, with the matching spot highlighted.
- The toolbar icon has switches for: on/off, auto-scroll of the other tab, and sentence highlighting.
- If you also use Syncroll and the two tabs jump around, turn off "Scroll the other tab".

## How it works
| File | Role |
|---|---|
| `manifest.json` | Tells Chrome what the extension is, which sites it runs on (`*.oreilly.com`), and which files do what. |
| `content.js` | Runs inside each O'Reilly page. Splits the chapter into blocks (headings, paragraphs, list items, code, figures). Detects your selection and highlights matches. |
| `background.js` | Passes messages between tabs. Forwards your selection to the tab showing the other edition, and when one tab moves to another chapter or footnote page, opens the same file in the other edition. |
| `popup.html/.js` | The small settings panel behind the toolbar icon. |

**Matching a paragraph:** the extension first looks for the nearest HTML `id` (translated editions usually keep the same section ids) and counts paragraphs from there. If the ids don't match, it falls back to the paragraph's position in the chapter.

**Matching a sentence:** it splits the paragraph at sentence-ending punctuation. It only highlights a single sentence when both editions have the same number of sentences, so it never points at the wrong one.

## If it doesn't highlight anything
O'Reilly may change its page layout. The book text is found with the selectors in `CONTAINER_SEL` at the top of `content.js`. Right-click the book text → **Inspect**, find the element that wraps the chapter, and add its selector to that list.

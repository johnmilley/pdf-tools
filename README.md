# PDF Tools (offline)

A fast PDF **viewer** with a PDF24-style **toolbox** built in. Everything runs locally — files never leave the device.

One web frontend (`web/`), two ways to run it:

| | How | Gets you |
|---|---|---|
| **Desktop app** (macOS, Windows, Linux) | Tauri shell in `src-tauri/` | Opens `.pdf` files from Finder/Explorer ("Open with", default app), native open/save dialogs, **Save** back over the open file, recent files, print |
| **Browser / phone / tablet** | Open `web/index.html`, or serve `web/` | Works in any modern browser; installable as an offline app (PWA) when served over HTTPS or localhost |

## Viewer

- Continuous scrolling with only visible pages rendered, so large files open fast. Also horizontal, wrapped-grid and single-page modes, plus odd/even spreads.
- **Zoom:** pinch (trackpad or touch), Ctrl/⌘ + scroll around the pointer, double-tap (touch), Ctrl +/−/0, and presets (Automatic, Fit width, Fit page, Actual size, 50–400%).
- **Navigation:** page thumbnails, outline/bookmarks, page-number box (accepts page labels such as "iv"), clickable links with Alt+← back, and keyboard shortcuts (press `?`).
- **Find:** highlights all matches, with match-case and whole-word options.
- **Edit pages from the sidebar:** drag thumbnails to reorder (on touch, long-press then drag), delete, rotate, insert a blank page after the current/selected page, and undo (Ctrl/⌘+Z). Ctrl/⌘- or Shift-click selects several pages; Delete removes them. Outline, forms and metadata are kept.
- Fill in forms; **Draw / sign** and **Add text** annotations with colour, size, undo and redo; Save or Save a copy.
- **Annotations tab** in the sidebar lists every annotation — new ones and those already in the file (from any app) — to jump to or delete. Deletes are undoable.
- **Themes** (⋯ menu): System (black/white, follows OS light/dark), Light, Dark, Ember (the original), Solarized Light/Dark, Nord, Dracula, Gruvbox, Catppuccin Latte/Mocha, Tokyo Night.
- Night mode, rotate view, presentation mode, full screen, print.
- Each document reopens at the page and zoom where you left it.

## Tools

Use **Tools** (or press `T`) to open the drawer. The open document is already loaded. PDF results can be opened straight back in the viewer, or saved.

| Tool | What it does |
|---|---|
| Merge PDF | Combine PDFs in any order |
| Organize pages | Thumbnail view: drag to reorder, rotate, delete, insert blank pages, mix pages from several PDFs |
| Split PDF | Each page, every N pages, or custom ranges |
| Extract pages | Pick pages (`1-3, 7, 10-`, `5-1` for reverse) into a new PDF |
| Delete pages | Remove pages |
| Rotate PDF | Rotate all or selected pages |
| Images to PDF | JPG/PNG/WebP/GIF/BMP → PDF, with page size, orientation, margins (handles phone photo rotation) |
| PDF to images | PNG or JPG at 72–300 DPI |
| Compress / Unlock | Rasterize to JPEG (DPI, quality, grayscale), which also removes passwords/restrictions; or a lossless re-pack |
| Page numbers | Any position, font, start number, `Page {n} of {total}` style text |
| Watermark | Text, angle, opacity, color, centered or tiled |
| Add image / signature | Stamp a PNG/JPG onto pages at a chosen position and size |
| Edit metadata | Title, author, subject, keywords, creator, producer (also under ⋯ → Document properties) |
| Extract text | Text → `.txt` (no OCR) |
| Flatten forms | Bake form fields into the page |

## Running

**Browser:** double-click `web/index.html`. Serving it is faster (PDF.js gets a background worker) and enables offline install:

```bash
npm run serve        # python3 -m http.server 8000 --directory web
```

**Desktop:** needs [Rust](https://rustup.rs) and Node, plus the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS (WebView2 on Windows, which is preinstalled on 10/11; `webkit2gtk-4.1` on Linux).

```bash
npm install
npm run dev          # run the app
npm run build        # installers in src-tauri/target/release/bundle/ (.dmg/.app, .msi/.exe, .deb/.rpm/.AppImage)
npm run icons        # regenerate icons after editing web/icon.svg
```

Build each platform's installer on that platform (or in CI). Unsigned macOS builds need right-click → Open the first time.

## Layout

```
web/                 the whole app — also what the desktop shell embeds
  js/platform.js     the only browser-vs-desktop code (open/save/print/fullscreen/OS file opens)
  js/viewer.js       viewer, zoom gestures, sidebar, find, save, print, presentation
  js/tools.js        the tools and the tool drawer
  js/main.js         toolbar, menus, keyboard, drag & drop, start-up
  js/theme.js        applies the saved theme before first paint (themes are token sets in css/app.css)
  vendor/            pdf.js 3.11.174 (+ viewer components, CMaps, standard fonts), pdf-lib, JSZip
src-tauri/           desktop shell (Rust): file associations, dialogs, narrow file access
```

The desktop side is deliberately narrow. The page can only read PDFs and images, and can only write to files the user picked in a dialog, or opened, in that session.

## Limits

- No OCR, no Office ↔ PDF conversion, and no password *encryption*.
- Encrypted PDFs open in the viewer (it asks for the password). The pdf-lib-based tools can't edit them; run them through Compress/Unlock (rasterize) first.
- "Rasterize" compression makes text unselectable. It suits scans best; on text-only PDFs it can make files larger, and the tool tells you when that happens.
- PDF.js stays on 3.11 because 4.x is ES-module only, which would break opening `index.html` straight from disk. Eval is disabled (`isEvalSupported: false`), which closes CVE-2024-4367.
- Opened from `file://`, PDF.js runs without its worker and can't load CMaps, so CJK text in PDFs without embedded fonts may not show. Serve the folder or use the desktop app.

## Libraries (in `web/vendor/`, MIT/Apache-2.0)

- [pdf-lib](https://pdf-lib.js.org) 1.17.1 — editing/writing PDFs
- [PDF.js](https://mozilla.github.io/pdf.js/) 3.11.174 (legacy build + viewer components) — rendering, text, find, forms, annotations
- [JSZip](https://stuk.github.io/jszip/) 3.10.1 — bundling multi-file results
- [Tauri](https://tauri.app) 2 — desktop shell

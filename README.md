# LilaMD

<img src="Resources/Assets.xcassets/AppIcon.appiconset/icon_256.png" width="128" align="right" alt="LilaMD icon">

A small native Markdown editor for macOS. Open a `.md` file, see it formatted, and edit it right in the
formatted view — the Markdown markers of a block appear only while the cursor is in it (like Typora).

LilaMD does one thing: it opens Markdown files and edits them. It has no vault, no plugins, no sidebar and no settings.

**Version 1.0** — the first App Store release. It works for everyday notes and docs. Read the
[known limitations](#known-limitations) before you use it on files that matter.

## Features

- **Visual mode** (Cmd+1, default): edit in the formatted view. Typing `## ` makes a heading, `- ` a list,
  `> ` a quote, ```` ``` ```` a code block. Cmd+B / Cmd+I / Cmd+K, Cmd+Z / Cmd+Shift+Z.
- **Source mode** (Cmd+2): plain Markdown in a monospaced font.
- GitHub-flavored Markdown: tables, task lists (click to check), code with syntax highlighting, links,
  images next to the file.
- **Faithful to your file**: opening and closing a file does not rewrite it. Editing one paragraph changes
  only that paragraph on disk — untouched blocks keep their original bytes.
- **Tabs in one window.** Every file you open (Finder, Cmd+O, Open Recent, drag and drop) opens as a tab.
  A file that is already open is not opened twice: its tab comes to the front.
- **Start screen** with recent and pinned files, search, and "Restore last session". Turn on "Always reopen my
  tabs" to get your tabs back at every launch.
- **Find in document** (Cmd+F) in both modes. There is no Replace yet.
- **Autosave**, as in Notes: a file is written 2 s after your last edit and when you switch to another app.
  Closing a tab or the window, or quitting, writes the file first and does not ask. Cmd+S saves now.
  Only a new Untitled document with text asks Save / Don't Save / Cancel.
- Picks up changes made to the file by other apps. When you have unsaved edits, it asks before it reloads.
- Light and dark mode follow the system. Works fully offline.

## Install

Requirements: macOS 14 (Sonoma) or later, Apple Silicon or Intel.

### One-line installer (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/drkhwo/lilamd/main/install.sh | bash
```

The script downloads the latest release to `/Applications` (or to `~/Applications` if `/Applications` is not
writable). Run it again to update.

### DMG

1. Download `LilaMD.dmg` from [Releases](https://github.com/drkhwo/lilamd/releases/latest).
2. Open it and drag **LilaMD** to **Applications**.
3. The app is not notarized by Apple, so the first launch is blocked. To allow it:
   - Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to LilaMD.
   - Or run in Terminal: `xattr -dr com.apple.quarantine /Applications/LilaMD.app`

### Make LilaMD the default app for `.md`

In Finder, select any `.md` file and press **Cmd+I**. Under **Open with**, choose **LilaMD**, then click
**Change All…**.

## Usage

| Action | Keys |
|---|---|
| Visual mode / Source mode | Cmd+1 / Cmd+2 |
| Zoom in / out / actual size | Cmd+= / Cmd+- / Cmd+0 |
| Set zoom | 80%, 90%, 100%, 110%, 120%, 150% (View → Zoom) |
| Add / delete a table row; raise / lower a heading level | Option+Cmd+= / Option+Cmd+- |
| Bold / Italic / Link | Cmd+B / Cmd+I / Cmd+K |
| Undo / Redo | Cmd+Z / Cmd+Shift+Z |
| Find / next / previous match / find the selected text | Cmd+F / Cmd+G / Cmd+Shift+G / Cmd+E |
| Open a link | Click (Visual mode); Cmd+click while the caret is inside the link |
| Save / Save As | Cmd+S / Cmd+Shift+S (autosave is on) |
| New tab / Open file / Close tab | Cmd+N / Cmd+O / Cmd+W |
| Next tab / previous tab | Ctrl+Tab or Cmd+Shift+] / Ctrl+Shift+Tab or Cmd+Shift+[ |
| Add / delete a table column | Cmd+Shift+= / Cmd+Shift+- |

To open files from Terminal, add `alias lilamd='open -a LilaMD'` to `~/.zshrc`, then run `lilamd notes.md`.

## Known limitations

- **Tables.** When you change a cell or add a row, only that row changes on disk, but its column padding
  can shift. When you delete a row, or add a row and then edit a cell in the same session, the whole table
  is re-aligned (`|---|` becomes `| --- |`).
- **Wide table cells** wrap at about 360 pt (24em at 100% zoom), so long URLs break inside the cell. A
  column with a long paragraph does not grow wider than that, even if the window has room.
- **New lines you type** use the editor's formatting. For example, a new task item is written as `- [ ] item`.
- **A table at the very top of a file**: in Visual mode you cannot add text above it. Use Source mode (Cmd+2).
- **Headings**: if you select from the start of a heading line, the selection includes the hidden `# `.
  Typing over the selection turns the heading into a paragraph.
- **Large files** (thousands of lines): typing can stall for 0.2–2 s in the first 5–10 s after the file
  opens. After that, typing takes about 25–50 ms per key.
- Files must be UTF-8.
- **No macOS document versions.** There is no Revert To / Browse All Versions, Rename…, Move To…,
  Duplicate or Revert To Saved, and you cannot rename a file by clicking the window title. Use Time Machine or
  git to go back, and Finder to rename or move a file (tab menu → Reveal in Finder).
- **iCloud Drive and network drives are not tested.** LilaMD does not coordinate its writes with sync services.
- A tab cannot be moved to its own window. Links to local files (`other.md`) do not open.
- **Memory with many tabs.** Every tab keeps its own editor in memory (so undo survives tab switches), and
  hidden tabs are not unloaded. 10 tabs with a 6000-line file take about 1.6 GB in WebKit processes
  (about 2.9 GB footprint). Close tabs you do not need.

## Build from source

```bash
brew install xcodegen
git clone https://github.com/drkhwo/lilamd.git && cd lilamd
xcodegen generate
xcodebuild -project MDEditor.xcodeproj -scheme MDEditor -configuration Release -derivedDataPath build/release build
ditto build/release/Build/Products/Release/LilaMD.app /Applications/LilaMD.app
```

- Tests: `xcodebuild -project MDEditor.xcodeproj -scheme MDEditor -derivedDataPath build/dd test`
- Release packages (universal zip and dmg): `scripts/package.sh` → `dist/`
- Design notes and the full test record (in Russian): [docs/DEVELOPMENT.ru.md](docs/DEVELOPMENT.ru.md)

## How it works

LilaMD is a SwiftUI app with one main window and its own tab bar. Each tab has its own `WKWebView`,
created when the tab is first shown. The web view runs
[Vditor](https://github.com/Vanessa219/vditor) 3.11.2 in instant-rendering mode. Vditor and all its
resources are bundled, and the page cannot reach the network. A Swift layer
(`Sources/SourcePreserver.swift`) compares each edit with the text loaded from disk. It writes back the
original bytes of every line you did not change.

## License

MIT — see [LICENSE](LICENSE). Bundled Vditor is MIT-licensed — see
[Resources/vditor/LICENSE](Resources/vditor/LICENSE).

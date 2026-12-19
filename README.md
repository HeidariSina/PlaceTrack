# PlaceTrack

**Hand assembly of PCBs, row by row from the order BOM, one side at a time.**

**Version 0.3.0** (in development) · Windows · Rust + Tauri · works offline · shared database on a network folder for the team

PlaceTrack shows where every part goes on the board, works through your order BOM one row at a time
(top side, then bottom side), and records who placed what.

## New project

**＋ New project** asks for the **project name**, the **board name**, the **board version** and how many
**assemblies** you build of it (one board can be assembled 3 times: each assembly is tracked on its own and can
be renamed to a serial number). Then drop the two files onto their cards, or click a card to browse.

## Two files per project

| File | What it is for | Altium |
|---|---|---|
| **Order BOM** (Excel or CSV) | The assembly list. Every row is one step, exactly as in the file. Rows you merged (e.g. 49.9 Ω and 50 Ω) stay one step. Value, footprint, MPN, order number, notes and every other column are shown while you place the row. | Your ordering BOM, e.g. `BOM_….xlsx` |
| **IPC-2581** | Only the drawing: board outline, pads, silkscreen and where each part sits, top and bottom. | File → Fabrication Outputs → IPC-2581 |

IPC-2581 export settings: **Revision B**, **Metric**, precision **6**, OEMDesignNumberRef **DesignItemID**,
**Distinguish different footprints with the same name** on.

No IPC-2581? Use a Pick and Place file instead (parts are then drawn as boxes).

When you create a project, PlaceTrack compares the two files and tells you which designators are in the BOM but
not on the board, and which parts are on the board but not in the BOM (those are treated as not fitted).
**Plan → Replace BOM…** loads a new version of the order BOM later; parts already placed stay placed.

## Projects and boards

**First page: Projects.** One card per project (ADA, HRT, DORT, …) with its colour, small pictures of its boards,
how many boards, versions and assemblies it holds, how many are in assembly / planned / assembled, progress, the next
target date and open problems. **Add a board straight into a project:** press **＋ Board** on its card, or drag the
order BOM and the IPC-2581 file from Explorer onto the card; the New board dialog opens with the project and both
files already filled in (inside a project, drop the files anywhere on the page). Every board belongs to a project.
Make a project with **＋ New project**; rename it, change its colour or notes, or
delete it with **⋯** (its boards are kept). **Drag** project cards to put them in your order. Boards that are in no
project show below the cards; drag one onto a project to file it there.

**Inside a project: its boards.** A project holds any number of boards, each with its own version and its own number
of assemblies; the same board and version can be there more than once (e.g. a second batch). Board cards are on the
left, grouped in assembly, planned, assembled; click one to see it on the right: the board top and bottom with placed
parts in green, progress, BOM rows, parts per board, assemblies, problems, target date, who does what and recent
activity. Double-click a card (or the board), or press **Assemble ▶**, to open it. **Drag** a board card up or down
to reorder, or onto a project in the bar that appears at the bottom to move it there. Add a board with
**＋ New board**: pick the project (or type a new name), board name, version, number of assemblies, then the order BOM
and the IPC-2581 file.

- **Planned:** set a target date and notes, add one board per serial number, and assign rows to people
  ("rows 1–20 → Sina, 21–40 → Alex"), by range, by ticking rows (Shift-click for a range) or row by row.
- **In assembly:** pick **TOP** or **BOTTOM**, then work down the BOM. The row's parts on that side light up;
  press **Space** when they are placed and PlaceTrack moves to the next row. When a side is finished it offers to
  turn the board over.
- **Assembled:** read-only archive. **Who did what** shows per board and per person which rows they placed,
  and exports a CSV.

### Keys (Assemble)

| Key | Does |
|---|---|
| `↑` `↓` | previous / next row |
| `Space` | mark the row's parts on this side as placed (again: clear) |
| `T` / `B` | top / bottom side |
| `Tab` | step through the parts of the row; then `Space` places just that part |
| `P` | report a problem (with a note) |
| `Ctrl+Z` | undo |
| `F` | fit the board |
| `/` | search |
| double-click a part | toggle it placed |

## Settings

- **You (this PC):** who works at this PC, which side opens first, jump to the next row or stay, designator
  size and labels, side by side view, assembly layer.
- **People (shared):** names and colours; untick "active" for people who left (their work stays in the archive).
- **Rules for everyone (shared):** may people place rows assigned to someone else (allowed / ask first / not
  allowed), and whether a problem needs a note.
- **Database:** where the data is, and switching to a shared one.

## Your data

Like Jarvis, the data lives in its own folder, `DB/`, next to `bin/`, as two databases:

| File | Contents |
|---|---|
| `DB/projects.db` | Projects, boards, BOM rows, parts, assemblies, who placed what, history, people, shared rules |
| `DB/settings.db` | This PC only: who you are, which projects database, your preferences |

A `PlaceTrack.exe` copied anywhere else (for example onto a shared drive) keeps its own `DB` folder right next
to it, so the whole team can start it from the share and work on the same projects. Or keep the exe local and
point **Settings → Database** at a `projects.db` on a network folder (the settings stay on each PC). The database is written in a way that is safe
on a network share, and changes from other PCs show up within a few seconds.

## Build

Needs Rust (`winget install Rustlang.Rustup`) and the Visual Studio C++ Build Tools.

```bash
python build.py
```

Builds `bin/PlaceTrack.exe` (one file) and copies this README next to it. Close PlaceTrack first. Your data in
`data/` is never touched by a build.

Tests: `cd src/rust && cargo test` (reads the samples in `samples/`).

## Project layout

```
src/
  rust/          the app (Tauri): main.rs, handlers.rs (every request from the interface), db.rs (tables),
                 ipc2581.rs (IPC-2581 reader), pnp.rs (order BOM + Pick and Place reader), geom.rs (shapes)
  ui/            the interface: index.html, app.js (screens), board.js (board drawing), style.css
samples/         example files used by the tests
build.py         builds bin/PlaceTrack.exe, never touching your data
bin/             PlaceTrack.exe (not in Git)
data/            your data: placetrack.db (not in Git)
```

## Versions

Still in development.

| Version | Date | Changes |
|---|---|---|
| 0.3.0 | 2026-12-19 | Data in a `DB` folder next to `bin\` as two databases: `projects.db` (projects, boards, who placed what) and `settings.db` (this PC); nothing in %APPDATA% any more; the old `data\placetrack.db` and settings move there on the first start |
| 0.2.4 | 2026-12-19 | The selected button in a button group (Settings, board filter) shows its full border |
| 0.2.3 | 2026-12-19 | Add a board straight into a project: ＋ Board on the project card, or drop the BOM and IPC-2581 files on the card; a new board always needs a project |
| 0.2.2 | 2026-12-19 | BOM notes no longer shown (assembly screen and plan table): the order BOM was already checked, only the components matter |
| 0.2.1 | 2026-12-19 | Projects page first: project cards (ADA, HRT, …) you drag to reorder, each holding boards of any version and number of assemblies; drag boards between projects; breadcrumbs; optional label per board |
| 0.2.0 | 2026-12-19 | New dashboard: board cards with a picture of the board on the left; the chosen project on the right with its board (top and bottom, placed parts in green), progress, BOM rows, parts, assemblies, problems, target date, who does what and recent activity. Note flag removed from BOM rows |
| 0.1.0 | 2026-12-19 | Order BOM (Excel) drives the assembly row by row, IPC-2581 supplies the drawing; TOP / BOTTOM assembly; New project dialog with project name, board name, board version, number of assemblies and drag and drop cards; checks BOM against board (missing parts, extra parts, side differences); one-column home page; Settings (this PC and shared rules); Replace BOM; who did what report and CSV export |

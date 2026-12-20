# PlaceTrack

**Hand assembly of PCBs, row by row from the order BOM, one side at a time.**

**Version 1.1.0** · Windows · Rust + Tauri · works offline · shared database on a network folder for the team

PlaceTrack shows where every part goes on the board, works through your order BOM one row at a time
(top side, then bottom side), and records who placed what.

## New project

**＋ New board** asks for the **project**, the **board name**, the **board version**, the **model** (BB / EM / FM)
and the **serial numbers** of this build, e.g. `1`, `2-3` or `1, 4, 7`: each S/N is one physical board, tracked on
its own. Builds of the same board can come at different times (say an EM with S/N 1, later an FM with S/N 2-3);
the dialog suggests the next free S/N and warns if one is already used. Then drop the two files onto their cards, or click a card to browse.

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
**＋ New board**: pick the project (or type a new name), board name, version, model, serial numbers, then the order BOM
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

**Right-click** a project card or a board card for its menu: open, add a board, rename, generate the report, delete.

**Pin 1 marker**: a cyan dot on pin 1 of ICs, transistors, connectors, diodes, LEDs and polarised caps, taken from
the pad numbers in the IPC-2581 file, so it shows even where the silkscreen dot was removed for solder-mask
clearance. Settings → *Pin 1 marker*: all parts, only the selected row, or off. Two-pin parts get it only when they
are polarised (designator D…/LED…, or diode / LED / tantalum / electrolytic in the BOM).

## More S/N later, each with its purpose

One board design can be built several times for different purposes: say **S/N 1 as EM** now and, after the tests,
**S/N 2-3 as FM**. Right-click the board card → **＋ Add assemblies (S/N)…** (or **＋ Add S/N** on the board, or in
the Plan tab): enter the serial numbers (`2-3`) and choose **BB / EM / FM** for them. Each S/N keeps its own model
(changeable in the Plan tab), placements and KIP-2 form; the reflow class and the report follow the S/N's model.
Switching to an S/N that has not started pops up its own KIP-2 incoming inspection (and then the solder paste); so does its first placed part if you skipped it. Adding S/N to an assembled board puts it back to *planned*; the finished S/N keep their records. Switch between the
S/N with the **Assemblies** row under the board's top bar. Right-click an S/N to rename it, change BB / EM / FM or remove it.

## Photos in the KIP-2 report

**Generate report** first asks for photos (microscope, front / back side …): drop pictures or browse, give each a caption
and the KIP item it belongs to (or *General*). They go on a **Photos** page at the end of the PDF, and the item's
remarks say “Photo 2 (see Photos)”. Photos are copied into `DB\photos\<S/N>\` and stay with that S/N for the next
report; ✕ removes one.

## Backups

Once a day (at start, then checked every 10 minutes) PlaceTrack copies the projects, the PnP library and this PC's
settings into `DB\backups\<date time>\`; the newest 30 are kept. Photos are kept once in `DB\backups\photos\`.
Settings → **Backups**: *Back up now*, *Restore…* (puts the projects and PnP library back; the current state is saved
first as a backup “before restore”) and *Show in Explorer*. With a shared database the backups sit next to it.

## Pick-and-place machine (PnP)

**🤖 PnP library** (top bar) lists what the machine can place: resistors, capacitors and inductors by **value and
size**, other parts by **part number**, with feeder / slot and notes. Enter the size once, as **Imperial** (0402) or
**Metric** (1005); the other is filled in (01005 = 0402 metric, 0402 = 1005, 0603 = 1608, 0805 = 2012, 1206 = 3216,
1210 = 3225 …). Values are read in any usual way: 10k, 4k7, 2.2K, 100n, 100nF, 4.7u, 10R. **From a board** lists the
resistors, caps and inductors of a board that are not in the library yet, with their sizes read from the footprint
(IPC names like `RESC1005…` are metric, `(0402)` or a bare `0603` imperial); one click adds them.

Right after **＋ New board** (before planning), PlaceTrack asks: **Full manual** or **Manual + PnP** (or *Decide later*: then **Start assembly** asks), and shows how many rows and parts would go on the
machine. With PnP, the machine's rows are not assigned to people: the Plan tab shows them as **🤖 PnP machine** (with the feeder), and range or tick assigning skips them (also switchable on the board's page, in the **🤖 Pick and place** box, which also lists the machine rows and the resistors / caps / inductors not in the library yet, with ＋ to add them). With PnP, the BOM list shows the machine's rows first (blue **PnP** chip
with the feeder) and the rows by hand below; machine parts are blue on the board: light blue with a dashed edge while waiting for the machine, solid blue once placed (parts placed by hand stay green). After the machine run,
**🤖 Machine done** marks all machine parts of the side placed, and KIP-2 asks **5a / 11a: check the machine-placed These parts are recorded as placed by the **🤖 PnP machine** (run by whoever pressed the button): *Who did what*, the KIP-2 report and the CSV export show them that way.
parts** before placing by hand. Those two items count only on boards assembled with PnP.

## KIP-2 checklist and report

Every assembly (physical board) has its own **KIP-2** tab: the company checklist EMM-PRJ-KIP-2 on one page —
incoming inspection (1–4 and IC temperature limits), first side (5–9: paste, placement, KIP component check,
reflow, cleaning), second side (10–15). Answer each item **Yes** or **No**; a **No** asks why, and that text goes into
the report as an action item (with responsible and due date). **Start assembly** first asks the incoming inspection
(1–4 and IC temperatures) for the assembly you pick, then the first-side solder paste (5), and opens the board.
While you assemble, the next steps pop up by themselves: when a side is fully placed, *verify → reflow → clean*
(6–9, with a **Reflow done** button), then **Turn the board** and the second side's cleaning and paste (10–11);
after the second side, 12–15. **Later** skips a step; you can answer it in the KIP-2 tab. Placement items show
what PlaceTrack logged (parts placed per side and by whom). The second side is marked *not needed* on one-sided boards; final cleaning always
counts. The reflow profile class follows the board's **model**, chosen when the board is created (BB / Prototype → Class 2, EM → Class 3, FM → Class 4), and can be changed per assembly. Each signature has a date, which starts as the assembly date. Ref is filled in as
`EMM-<project>-KIP-2-<board>`, e.g. `EMM-ADA-KIP-2-AT-C-S-LV`, and can be changed.

In the board's top bar, **KIP-2 needs your input · n** shows how many items are still open (click it to go there); once all are answered it becomes **📄 Generate report**.

**📄 Generate report** (in the KIP-2 tab, and next to Reopen / Open archive once a board is assembled) asks where
to save — the Desktop by default — and writes the filled-in form as an A4 PDF, ready to print and sign.

## Your data

Like Jarvis, the data lives in its own folder, `DB/`, next to `bin/`, as two databases:

| File | Contents |
|---|---|
| `DB/projects.db` | Projects, boards, BOM rows, parts, assemblies, who placed what, history, people, shared rules |
| `DB/pnp.db` | The PnP library: what the pick-and-place machine can place (next to the projects database, so a shared folder shares it too) |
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
| 1.1.0 | 2026-12-20 | License: `LICENSE` (Sina Heidari and EMM own PlaceTrack jointly), shown in **Settings → About → License** |
| 1.0.1 | 2026-12-20 | Who did what, the KIP-2 report and the CSV show parts placed with *Machine done* as placed by the 🤖 PnP machine (and who ran it) |
| 1.0.0 | 2026-12-20 | First release. Daily backups (DB\\backups, newest 30, Restore… in Settings); photos in the KIP-2 report: before the PDF, add pictures per S/N with caption and KIP item, printed on a Photos page and referenced in the item's remarks |
| 0.6.5 | 2026-12-20 | After turning the board for the second side, the row list jumps back to the top and selects the first open row of that side |
| 0.6.4 | 2026-12-20 | Right-click an S/N (Assemblies row or Plan tab): rename, BB / EM / FM, add, remove (at least one S/N stays; not on an assembled board); a new S/N added during assembly asks its incoming inspection right away |
| 0.6.3 | 2026-12-20 | Every S/N gets its own KIP-2 incoming inspection (then solder paste): when you switch to an S/N that has not started, or at its first placed part |
| 0.6.2 | 2026-12-20 | One board, several purposes: BB / EM / FM per S/N; **＋ Add assemblies (S/N)…** (right-click, board bar, Plan) adds S/N later, an assembled board goes back to planned; Assemblies row with S/N tabs to switch; KIP-2 reflow class and report follow the S/N's model; clean dropdown arrows |
| 0.6.1 | 2026-12-20 | Full manual / Manual + PnP asked right after a new board, before planning; machine rows go to the 🤖 PnP machine, not to people (assigning skips them); PnP box on the board page (switch, machine rows, rows missing from the library with ＋); machine-placed parts solid blue, waiting ones light blue dashed, hand-placed stay green |
| 0.6.0 | 2026-12-20 | Pick-and-place machine: PnP library in its own `DB/pnp.db` (value + size, imperial and metric converted both ways, or part number; feeder), add missing parts from a board; at Start assembly choose Full manual or Manual + PnP; machine rows first and blue on the board, **Machine done** button; KIP-2 items 5a / 11a check the machine parts before placing by hand |
| 0.5.0 | 2026-12-20 | Pin 1 marker: a cyan dot on pin 1 of ICs, transistors, connectors and polarised parts, from the pad numbers (shows even without a silkscreen dot); Settings: all parts, selected row or off |
| 0.4.2 | 2026-12-20 | Placing never takes a part off again (↺ Clear or Ctrl+Z do that); not-fitted (DNP) parts shown in purple with a cross; KIP-2 pop-ups don't close on a click beside them; Plan panel fields fit (target date no longer pushes it sideways) |
| 0.4.1 | 2026-12-20 | Serial numbers instead of a number of assemblies (`1`, `2-3`, `1, 4, 7`), next free S/N suggested, duplicates warned; top bar shows **Generate report** when every KIP-2 item is answered, otherwise **KIP-2 needs your input** with the count; model buttons in the Plan tab no longer overflow |
| 0.4.0 | 2026-12-20 | KIP-2 checklist per assembly (one page, Yes/No with reasons, action items) and an A4 PDF report with signature dates; KIP-2 steps pop up during assembly (incoming inspection, solder paste, reflow after each side, second side); board model BB / EM / FM chosen when the board is created, sets the reflow class; right-click menu on project and board cards (delete is there); Start assembly opens the board |
| 0.3.0 | 2026-12-19 | Data in a `DB` folder next to `bin\` as two databases: `projects.db` (projects, boards, who placed what) and `settings.db` (this PC); nothing in %APPDATA% any more; the old `data\placetrack.db` and settings move there on the first start |
| 0.2.4 | 2026-12-19 | The selected button in a button group (Settings, board filter) shows its full border |
| 0.2.3 | 2026-12-19 | Add a board straight into a project: ＋ Board on the project card, or drop the BOM and IPC-2581 files on the card; a new board always needs a project |
| 0.2.2 | 2026-12-19 | BOM notes no longer shown (assembly screen and plan table): the order BOM was already checked, only the components matter |
| 0.2.1 | 2026-12-19 | Projects page first: project cards (ADA, HRT, …) you drag to reorder, each holding boards of any version and number of assemblies; drag boards between projects; breadcrumbs; optional label per board |
| 0.2.0 | 2026-12-19 | New dashboard: board cards with a picture of the board on the left; the chosen project on the right with its board (top and bottom, placed parts in green), progress, BOM rows, parts, assemblies, problems, target date, who does what and recent activity. Note flag removed from BOM rows |
| 0.1.0 | 2026-12-19 | Order BOM (Excel) drives the assembly row by row, IPC-2581 supplies the drawing; TOP / BOTTOM assembly; New project dialog with project name, board name, board version, number of assemblies and drag and drop cards; checks BOM against board (missing parts, extra parts, side differences); one-column home page; Settings (this PC and shared rules); Replace BOM; who did what report and CSV export |

## License

Copyright © 2026 Sina Heidari and Engineering Minds Munich GmbH. Proprietary and confidential; see [`LICENSE`](LICENSE). The license text is also shown in the app under **Settings → About → License…**.

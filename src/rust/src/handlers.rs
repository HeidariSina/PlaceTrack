//! Every request from the interface comes through `dispatch(name, args)` and returns JSON.

use crate::geom::Imported;
use crate::{db, ipc2581, pnp, AppState};
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;

type R = Result<Value, String>;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}
fn now() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}
fn s(a: &Value, k: &str) -> String {
    a.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string()
}
fn i(a: &Value, k: &str) -> Result<i64, String> {
    a.get(k).and_then(|v| v.as_i64()).ok_or_else(|| format!("missing '{k}'"))
}
fn oi(a: &Value, k: &str) -> Option<i64> {
    a.get(k).and_then(|v| v.as_i64())
}
fn ids(a: &Value, k: &str) -> Vec<i64> {
    a.get(k).and_then(|v| v.as_array()).map(|v| v.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default()
}

/// Run a query and turn every row into a JSON object keyed by column name.
fn rows<P: rusqlite::Params>(c: &Connection, sql: &str, p: P) -> Result<Vec<Value>, String> {
    let mut st = c.prepare(sql).map_err(e)?;
    let names: Vec<String> = st.column_names().iter().map(|s| s.to_string()).collect();
    let mut out = vec![];
    let mut rs = st.query(p).map_err(e)?;
    while let Some(r) = rs.next().map_err(e)? {
        let mut m = serde_json::Map::new();
        for (n, name) in names.iter().enumerate() {
            let v = match r.get_ref(n).map_err(e)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(x) => json!(x),
                ValueRef::Real(x) => json!(x),
                ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                ValueRef::Blob(_) => Value::Null,
            };
            m.insert(name.clone(), v);
        }
        out.push(Value::Object(m));
    }
    Ok(out)
}

// ---------------------------------------------------------------- settings (per PC)

/// Per-PC settings (who sits at this PC, which database, personal preferences). They live in
/// DB\settings.db, next to DB\projects.db; the projects database may also be one on a shared folder.
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Settings {
    pub db_path: Option<String>,
    pub user: Option<i64>,
    #[serde(default)]
    pub prefs: Value,
}

fn exe_dir() -> PathBuf {
    std::env::current_exe().ok().and_then(|e| e.parent().map(PathBuf::from)).unwrap_or_else(|| PathBuf::from("."))
}

/// The DB folder: in the project's bin\ it is the ..\DB folder next to bin\; a PlaceTrack.exe anywhere else
/// (e.g. on a shared drive) keeps a "DB" folder right next to it. PLACETRACK_DATA points somewhere else.
pub fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("PLACETRACK_DATA") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    let dir = exe_dir();
    let in_bin = dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin"));
    if in_bin { dir.parent().unwrap_or(&dir).join("DB") } else { dir.join("DB") }
}

/// boards, BOM rows, who placed what …
pub fn default_db() -> PathBuf {
    data_dir().join("projects.db")
}

/// the user's Desktop (also when Windows keeps it in OneDrive)
pub fn desktop_dir() -> PathBuf {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{FOLDERID_Desktop, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
        if let Ok(p) = SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None) {
            let path = p.to_string().ok();
            CoTaskMemFree(Some(p.0 as *const _));
            if let Some(path) = path {
                return PathBuf::from(path);
            }
        }
    }
    std::env::var("USERPROFILE").map(|u| PathBuf::from(u).join("Desktop")).unwrap_or_else(|_| PathBuf::from("."))
}

/// this PC's settings
pub fn settings_db() -> PathBuf {
    data_dir().join("settings.db")
}

pub(crate) fn open_settings() -> Option<Connection> {
    let path = settings_db();
    let _ = std::fs::create_dir_all(path.parent()?);
    let c = Connection::open(&path).ok()?;
    c.execute_batch("PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);").ok()?;
    Some(c)
}

/// Before 0.3.0 the projects were in data\placetrack.db and the settings in %APPDATA%\PlaceTrack\settings.json:
/// move them into the DB folder (once).
pub fn migrate_old_locations() {
    let dir = data_dir();
    let old_dir = dir.parent().map(|p| p.join("data")).filter(|_| dir.file_name().is_some_and(|n| n == "DB"));
    if let Some(old) = old_dir {
        let old_db = old.join("placetrack.db");
        if old_db.exists() && !default_db().exists() {
            let _ = std::fs::create_dir_all(&dir);
            if std::fs::rename(&old_db, default_db()).is_ok() {
                let _ = std::fs::remove_file(old.join("placetrack.db-journal"));
                let _ = std::fs::remove_dir(&old); // only when empty
            }
        }
    }
    let appdata = std::env::var("APPDATA").map(|a| PathBuf::from(a).join("PlaceTrack")).ok();
    if let Some(app) = appdata {
        let json = app.join("settings.json");
        if json.exists() && !settings_db().exists() {
            if let Some(mut set) = std::fs::read_to_string(&json).ok().and_then(|t| serde_json::from_str::<Settings>(&t).ok()) {
                // the old default database was moved above
                if set.db_path.as_deref().is_some_and(|p| p.to_lowercase().replace('/', "\\").ends_with("\\data\\placetrack.db")) {
                    set.db_path = None;
                }
                set.save();
            }
        }
        if settings_db().exists() {
            let _ = std::fs::remove_file(&json);
            let _ = std::fs::remove_dir(&app); // only when empty
        }
    }
}

impl Settings {
    pub fn load() -> Settings {
        let Some(c) = open_settings() else { return Settings::default() };
        let get = |k: &str| c.query_row("SELECT value FROM settings WHERE key = ?1", [k], |r| r.get::<_, String>(0)).ok();
        Settings {
            db_path: get("db_path").filter(|p| !p.is_empty()),
            user: get("user").and_then(|u| u.parse().ok()),
            prefs: get("prefs").and_then(|p| serde_json::from_str(&p).ok()).unwrap_or(Value::Null),
        }
    }
    pub fn save(&self) {
        let Some(c) = open_settings() else { return };
        let put = |k: &str, v: String| c.execute("INSERT OR REPLACE INTO settings(key, value) VALUES(?1, ?2)", params![k, v]);
        let _ = put("db_path", self.db_path.clone().unwrap_or_default());
        let _ = put("user", self.user.map(|u| u.to_string()).unwrap_or_default());
        let _ = put("prefs", if self.prefs.is_null() { "{}".into() } else { self.prefs.to_string() });
    }
    pub fn db_path(&self) -> PathBuf {
        match &self.db_path {
            Some(p) if !p.is_empty() => PathBuf::from(p),
            _ => default_db(),
        }
    }
}

/// once a day: a backup of the projects, the PnP library and this PC's settings
pub fn backup_daily(st: &AppState) {
    let g = st.conn.lock().unwrap();
    if let Some(c) = g.as_ref() {
        if !crate::backup::done_today(c) {
            let _ = crate::backup::make(c, open_settings().as_ref(), "");
        }
    }
}

// ---------------------------------------------------------------- dispatch

pub fn dispatch(st: &AppState, name: &str, a: &Value) -> R {
    match name {
        "settings" => {
            let set = st.settings.lock().unwrap().clone();
            let conn = st.conn.lock().unwrap();
            let err = st.db_error.lock().unwrap().clone();
            Ok(json!({
                "db_path": set.db_path().display().to_string(),
                "db_default": default_db().display().to_string(),
                "is_default": set.db_path() == default_db(),
                "user": set.user,
                "prefs": if set.prefs.is_object() { set.prefs.clone() } else { json!({}) },
                "db_ok": conn.is_some(),
                "db_error": err,
                "version": env!("CARGO_PKG_VERSION"),
                "exe": std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
                "settings_file": settings_db().display().to_string(),
            }))
        }
        "prefs_set" => {
            let mut set = st.settings.lock().unwrap();
            if !set.prefs.is_object() {
                set.prefs = json!({});
            }
            if let (Some(cur), Some(new)) = (set.prefs.as_object_mut(), a.get("prefs").and_then(|v| v.as_object())) {
                for (k, v) in new {
                    cur.insert(k.clone(), v.clone());
                }
            }
            set.save();
            Ok(set.prefs.clone())
        }
        "db_open" | "db_new" | "db_default" => {
            let picked = match name {
                "db_default" => Some(default_db()),
                "db_open" => rfd::FileDialog::new().add_filter("PlaceTrack database", &["db", "sqlite"]).pick_file(),
                _ => rfd::FileDialog::new().add_filter("PlaceTrack database", &["db", "sqlite"]).set_file_name("placetrack.db").save_file(),
            };
            let Some(p) = picked else { return Ok(Value::Null) };
            match db::open(&p) {
                Ok(c) => {
                    *st.conn.lock().unwrap() = Some(c);
                    *st.db_error.lock().unwrap() = None;
                    let mut set = st.settings.lock().unwrap();
                    let changed = set.db_path() != p;
                    set.db_path = if p == default_db() { None } else { Some(p.display().to_string()) };
                    if changed {
                        set.user = None; // people are stored per database
                    }
                    set.save();
                    Ok(json!(p.display().to_string()))
                }
                Err(err) => Err(err),
            }
        }
        // where to save the KIP report: asks, starting on the Desktop
        "report_path" => {
            let name: String = s(a, "name").chars().map(|ch| if "\\/:*?\"<>|".contains(ch) { '_' } else { ch }).collect();
            let picked = rfd::FileDialog::new()
                .set_title("Save the KIP report")
                .add_filter("PDF", &["pdf"])
                .set_directory(desktop_dir())
                .set_file_name(format!("{name}.pdf"))
                .save_file();
            Ok(picked.map(|p| {
                let p = if p.extension().is_some_and(|x| x.eq_ignore_ascii_case("pdf")) { p } else { p.with_extension("pdf") };
                json!(p.display().to_string())
            }).unwrap_or(Value::Null))
        }
        "reveal" => {
            std::process::Command::new("explorer").arg(format!("/select,{}", s(a, "path"))).spawn().map_err(e)?;
            Ok(Value::Null)
        }
        // ------------------------------------------------ license (built into the exe)
        "license" => Ok(json!(include_str!("../../../LICENSE"))),
        // ------------------------------------------------ backups
        "backups" => {
            let g = st.conn.lock().unwrap();
            let c = g.as_ref().ok_or("The database is not open")?;
            let list: Vec<Value> = crate::backup::list(c).into_iter().map(|(n, size)| json!({ "name": n, "size": size })).collect();
            Ok(json!({ "dir": crate::backup::backups_dir(c).display().to_string(), "list": list }))
        }
        "backup_now" => {
            let g = st.conn.lock().unwrap();
            let c = g.as_ref().ok_or("The database is not open")?;
            Ok(json!(crate::backup::make(c, open_settings().as_ref(), "")?))
        }
        "backup_restore" => {
            let name = s(a, "name");
            if name.is_empty() || name.contains(['/', '\\']) || name.contains("..") {
                return Err("Choose a backup".into());
            }
            let db_path = st.settings.lock().unwrap().db_path();
            let mut g = st.conn.lock().unwrap();
            let c = g.as_ref().ok_or("The database is not open")?;
            let src = crate::backup::backups_dir(c).join(&name);
            if !src.join("projects.db").exists() {
                return Err("This backup is incomplete".into());
            }
            crate::backup::make(c, None, "before restore")?; // the current state, in case
            *g = None; // close the database before its file is replaced
            let restored = crate::backup::restore_files(&db_path, &src);
            match db::open(&db_path) {
                Ok(c) => *g = Some(c),
                Err(err) => {
                    *st.db_error.lock().unwrap() = Some(err.clone());
                    return Err(err);
                }
            }
            restored?;
            Ok(Value::Null)
        }
        "open_folder" => {
            let what = s(a, "what");
            let path = match what.as_str() {
                "backups" => st.conn.lock().unwrap().as_ref().map(crate::backup::backups_dir).unwrap_or_else(|| data_dir().join("backups")),
                "data" => st.settings.lock().unwrap().db_path().parent().map(PathBuf::from).unwrap_or_else(data_dir),
                _ => exe_dir(),
            };
            let _ = std::fs::create_dir_all(&path);
            std::process::Command::new("explorer").arg(&path).spawn().map_err(e)?;
            Ok(Value::Null)
        }
        "me_set" => {
            let mut set = st.settings.lock().unwrap();
            set.user = oi(a, "id");
            set.save();
            Ok(Value::Null)
        }
        "pick_files" => {
            let files = rfd::FileDialog::new()
                .set_title(s(a, "title"))
                .add_filter("Pictures", &["jpg", "jpeg", "png", "bmp", "gif", "webp"])
                .pick_files()
                .unwrap_or_default();
            Ok(json!(files.iter().map(|p| p.display().to_string()).collect::<Vec<_>>()))
        }
        "pick_file" => {
            let title = s(a, "title");
            let mut dlg = rfd::FileDialog::new();
            if !title.is_empty() {
                dlg = dlg.set_title(&title);
            }
            if let Some(f) = a.get("filters").and_then(|f| f.as_array()) {
                for flt in f {
                    let n = flt.get("name").and_then(|v| v.as_str()).unwrap_or("Files");
                    let exts: Vec<&str> = flt.get("ext").and_then(|v| v.as_array()).map(|v| v.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
                    dlg = dlg.add_filter(n, &exts);
                }
            }
            Ok(dlg.pick_file().map(|p| json!(p.display().to_string())).unwrap_or(Value::Null))
        }
        _ => {
            let me = st.settings.lock().unwrap().user;
            let mut guard = st.conn.lock().unwrap();
            let c = guard.as_mut().ok_or("The database is not open. Choose a database in Settings.")?;
            with_db(c, me, name, a)
        }
    }
}

fn with_db(c: &mut Connection, me: Option<i64>, name: &str, a: &Value) -> R {
    match name {
        "poll" => Ok(json!(c.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0)).map_err(e)?)),

        // ------------------------------------------------ people
        "users" => Ok(json!(rows(c, "SELECT id, name, color, active FROM users ORDER BY active DESC, name COLLATE NOCASE", [])?)),
        "user_add" => {
            let n = s(a, "name");
            if n.is_empty() {
                return Err("Please enter a name".into());
            }
            let color = if s(a, "color").is_empty() { "#4f9cf9".to_string() } else { s(a, "color") };
            c.execute("INSERT INTO users(name, color) VALUES(?1, ?2)", params![n, color]).map_err(|err| {
                if err.to_string().contains("UNIQUE") { format!("'{n}' already exists") } else { err.to_string() }
            })?;
            Ok(json!(c.last_insert_rowid()))
        }
        "user_update" => {
            let id = i(a, "id")?;
            c.execute(
                "UPDATE users SET name = COALESCE(NULLIF(?2, ''), name), color = COALESCE(NULLIF(?3, ''), color), active = COALESCE(?4, active) WHERE id = ?1",
                params![id, s(a, "name"), s(a, "color"), a.get("active").and_then(|v| v.as_bool()).map(|b| b as i64)],
            )
            .map_err(e)?;
            Ok(Value::Null)
        }

        // ------------------------------------------------ projects
        "projects" => Ok(json!(rows(
            c,
            "SELECT p.id, p.folder_id, p.sort, p.name, p.board_name, p.model, p.mode, p.revision, p.state, p.target_date, p.notes, p.created, p.started, p.finished, p.source_kind,
               (SELECT COUNT(*) FROM parts WHERE project_id = p.id AND dnp = 0) AS nparts,
               (SELECT COUNT(*) FROM parts WHERE project_id = p.id AND dnp = 0 AND side = 1) AS nbottom,
               (SELECT COUNT(*) FROM placements pl JOIN boards b ON b.id = pl.board_id JOIN parts pa ON pa.id = pl.part_id
                  WHERE b.project_id = p.id AND pl.status = 'placed' AND pa.dnp = 0 AND pa.side = 1) AS nplaced_bottom,
               (SELECT COUNT(*) FROM lines WHERE project_id = p.id) AS nlines,
               (SELECT COUNT(*) FROM boards WHERE project_id = p.id) AS nboards,
               (SELECT GROUP_CONCAT(serial, '|') FROM boards WHERE project_id = p.id) AS serials,
               (SELECT GROUP_CONCAT(model, '|') FROM boards WHERE project_id = p.id) AS models,
               (SELECT COUNT(*) FROM placements pl JOIN boards b ON b.id = pl.board_id JOIN parts pa ON pa.id = pl.part_id
                  WHERE b.project_id = p.id AND pl.status = 'placed' AND pa.dnp = 0) AS nplaced,
               (SELECT COUNT(*) FROM placements pl JOIN boards b ON b.id = pl.board_id WHERE b.project_id = p.id AND pl.status = 'problem') AS nproblem,
               (SELECT GROUP_CONCAT(DISTINCT assignee) FROM lines WHERE project_id = p.id AND assignee IS NOT NULL) AS assignees
             FROM projects p ORDER BY p.sort, COALESCE(NULLIF(p.target_date, ''), '9999'), p.id DESC",
            []
        )?)),
        // ------------------------------------------------ projects (folders): each holds boards, versions and assemblies
        "folders" => Ok(json!(rows(c, "SELECT id, name, color, notes, sort, created FROM folders ORDER BY sort, name COLLATE NOCASE", [])?)),
        // ---------------------------------------------------------------- pick-and-place library (pnp.db)
        "pnp_list" => Ok(json!(rows(c, "SELECT id, kind, value, value_num, size_imp, size_met, mpn, feeder, notes, created FROM pnp.items ORDER BY kind, size_met, value_num, value", [])?)),
        "pnp_save" => {
            let kind = s(a, "kind");
            let kind = if ["R", "C", "L", "X"].contains(&kind.as_str()) { kind } else { "X".to_string() };
            let num = a.get("value_num").and_then(|v| v.as_f64());
            let (val, imp, met, mpn) = (s(a, "value"), s(a, "size_imp"), s(a, "size_met"), s(a, "mpn"));
            if kind == "X" && mpn.is_empty() {
                return Err("“Other” parts need a part number".into());
            }
            if kind != "X" && (val.is_empty() || met.is_empty()) {
                return Err("Enter the value and the size".into());
            }
            let note = a.get("notes").and_then(|v| v.as_str()).unwrap_or("").to_string();
            match oi(a, "id") {
                Some(id) => {
                    c.execute(
                        "UPDATE pnp.items SET kind = ?2, value = ?3, value_num = ?4, size_imp = ?5, size_met = ?6, mpn = ?7, feeder = ?8, notes = ?9 WHERE id = ?1",
                        params![id, kind, val, num, imp, met, mpn, s(a, "feeder"), note],
                    )
                    .map_err(e)?;
                    Ok(json!(id))
                }
                None => {
                    c.execute(
                        "INSERT INTO pnp.items(kind, value, value_num, size_imp, size_met, mpn, feeder, notes, created) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                        params![kind, val, num, imp, met, mpn, s(a, "feeder"), note, now()],
                    )
                    .map_err(e)?;
                    Ok(json!(c.last_insert_rowid()))
                }
            }
        }
        "pnp_delete" => {
            c.execute("DELETE FROM pnp.items WHERE id = ?1", [i(a, "id")?]).map_err(e)?;
            Ok(Value::Null)
        }
        "project_mode" => {
            let mode = s(a, "mode");
            let mode = if mode == "pnp" { "pnp" } else { "manual" };
            let id = i(a, "id")?;
            c.execute("UPDATE projects SET mode = ?2 WHERE id = ?1", params![id, mode]).map_err(e)?;
            log(c, id, None, me, "mode", if mode == "pnp" { "assembly: manual + pick and place" } else { "assembly: full manual" })?;
            Ok(Value::Null)
        }
        "folder_add" => {
            let id = folder_id(c, &s(a, "name"), Some(&s(a, "color")))?;
            Ok(json!(id))
        }
        "folder_update" => {
            let n = s(a, "name");
            if n.is_empty() {
                return Err("The project needs a name".into());
            }
            c.execute(
                "UPDATE folders SET name = ?2, color = ?3, notes = ?4 WHERE id = ?1",
                params![i(a, "id")?, n, s(a, "color"), a.get("notes").and_then(|v| v.as_str()).unwrap_or("")],
            )
            .map_err(|err| if err.to_string().contains("UNIQUE") { "A project with this name already exists".to_string() } else { err.to_string() })?;
            Ok(Value::Null)
        }
        "folder_delete" => {
            let id = i(a, "id")?;
            c.execute("UPDATE projects SET folder_id = NULL WHERE folder_id = ?1", [id]).map_err(e)?;
            c.execute("DELETE FROM folders WHERE id = ?1", [id]).map_err(e)?;
            Ok(Value::Null)
        }
        "folder_order" | "project_order" => {
            let table = if name == "folder_order" { "folders" } else { "projects" };
            let ids: Vec<i64> = a.get("ids").and_then(|v| v.as_array()).map(|v| v.iter().filter_map(|x| x.as_i64()).collect()).unwrap_or_default();
            let tx = c.transaction().map_err(e)?;
            for (k, id) in ids.iter().enumerate() {
                tx.execute(&format!("UPDATE {table} SET sort = ?2 WHERE id = ?1"), params![id, k as i64]).map_err(e)?;
            }
            tx.commit().map_err(e)?;
            Ok(Value::Null)
        }
        "project_move" => {
            let id = i(a, "id")?;
            let f = oi(a, "folder_id");
            c.execute("UPDATE projects SET folder_id = ?2 WHERE id = ?1", params![id, f]).map_err(e)?;
            let fname: String = match f {
                Some(f) => c.query_row("SELECT name FROM folders WHERE id = ?1", [f], |r| r.get(0)).map_err(e)?,
                None => "no project".into(),
            };
            log(c, id, None, me, "move", &format!("moved to {fname}"))?;
            Ok(Value::Null)
        }
        // ------------------------------------------------ shared settings (the same for every PC on this database)
        "config" => {
            let mut m = serde_json::Map::new();
            for r in rows(c, "SELECT key, value FROM config", [])? {
                let v: Value = serde_json::from_str(r["value"].as_str().unwrap_or("null")).unwrap_or(Value::Null);
                m.insert(r["key"].as_str().unwrap_or("").to_string(), v);
            }
            Ok(Value::Object(m))
        }
        "config_set" => {
            if let Some(o) = a.get("values").and_then(|v| v.as_object()) {
                for (k, v) in o {
                    c.execute("INSERT OR REPLACE INTO config(key, value) VALUES(?1, ?2)", params![k, v.to_string()]).map_err(e)?;
                }
            }
            Ok(Value::Null)
        }

        // ------------------------------------------------ import: IPC-2581 (drawing) + order BOM (assembly list)
        "import_project" => {
            let ipc = s(a, "ipc");
            let pnp_file = s(a, "pnp");
            let bom = s(a, "bom");
            let (mut im, source, kind) = if !ipc.is_empty() {
                let text = pnp::read_text(&ipc)?;
                let stem = std::path::Path::new(&ipc).file_stem().and_then(|s| s.to_str()).unwrap_or("Board").to_string();
                (ipc2581::parse(&text, &stem)?, ipc, "ipc2581")
            } else if !pnp_file.is_empty() {
                (pnp::import(&pnp_file, None)?, pnp_file, "pnp")
            } else {
                return Err("Choose the IPC-2581 file (or a Pick and Place file)".into());
            };
            if !bom.is_empty() {
                im.bom = pnp::parse_order_bom(&bom)?;
            }
            let check = compare(&im);
            let sides = side_diff(&im);
            let board_name = if s(a, "board_name").is_empty() { im.name.clone() } else { s(a, "board_name") };
            let n = s(a, "name");
            im.name = if n.is_empty() { board_name.clone() } else { n };
            let count = oi(a, "assemblies").unwrap_or(1).clamp(1, 500);
            let id = create_project(c, me, im, &source, kind, &bom)?;
            c.execute("UPDATE projects SET board_name = ?2, revision = ?3, model = ?4 WHERE id = ?1", params![id, board_name, s(a, "revision"), s(a, "model")]).map_err(e)?;
            let folder = match oi(a, "folder_id") {
                Some(f) => Some(f),
                None if !s(a, "folder").is_empty() => Some(folder_id(c, &s(a, "folder"), None)?),
                None => None,
            };
            c.execute("UPDATE projects SET folder_id = ?2 WHERE id = ?1", params![id, folder]).map_err(e)?;
            let ts = now();
            // serial numbers (S/N 2, S/N 3 …) when given, otherwise "Assembly 1, 2 …"
            let serials: Vec<String> = a
                .get("serials")
                .and_then(|v| v.as_array())
                .map(|v| v.iter().filter_map(|x| x.as_str()).map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).take(500).collect())
                .unwrap_or_default();
            c.execute("UPDATE boards SET model = ?2 WHERE project_id = ?1", params![id, s(a, "model")]).map_err(e)?;
            if let Some(first) = serials.first() {
                c.execute("UPDATE boards SET serial = ?2 WHERE project_id = ?1", params![id, first]).map_err(e)?;
                for sn in &serials[1..] {
                    c.execute("INSERT INTO boards(project_id, serial, created, model) VALUES(?1, ?2, ?3, ?4)", params![id, sn, ts, s(a, "model")]).map_err(e)?;
                }
            } else {
                for k in 2..=count {
                    c.execute("INSERT INTO boards(project_id, serial, created) VALUES(?1, ?2, ?3)", params![id, format!("Assembly {k}"), ts]).map_err(e)?;
                }
            }
            Ok(json!({ "id": id, "missing": check.0, "extra": check.1, "sides": sides }))
        }
        "bom_check" => {
            // what an import would find, before anything is saved
            let ipc = s(a, "ipc");
            let bom = s(a, "bom");
            let im = if !ipc.is_empty() {
                ipc2581::parse(&pnp::read_text(&ipc)?, "Board")?
            } else {
                pnp::import(&s(a, "pnp"), None)?
            };
            let lines = if bom.is_empty() { im.bom.clone() } else { pnp::parse_order_bom(&bom)? };
            let im = Imported { bom: lines, ..im };
            let (missing, extra) = compare(&im);
            let sides = side_diff(&im);
            Ok(json!({ "name": im.name, "parts": im.board.parts.len(), "lines": im.bom.len(),
                "top": im.board.parts.iter().filter(|p| p.s == 0).count(), "bottom": im.board.parts.iter().filter(|p| p.s == 1).count(),
                "missing": missing, "extra": extra, "sides": sides }))
        }
        "bom_replace" => {
            // a new version of the order BOM: rows are replaced, placements of the same designators are kept
            let pid = i(a, "project_id")?;
            let path = s(a, "path");
            let bom = pnp::parse_order_bom(&path)?;
            let state: String = c.query_row("SELECT state FROM projects WHERE id = ?1", [pid], |r| r.get(0)).map_err(e)?;
            if state == "done" {
                return Err("This project is archived. Reopen it first.".into());
            }
            let tx = c.transaction().map_err(e)?;
            tx.execute("UPDATE parts SET line_id = NULL WHERE project_id = ?1", [pid]).map_err(e)?;
            tx.execute("DELETE FROM lines WHERE project_id = ?1", [pid]).map_err(e)?;
            let (line_of, _) = insert_lines(&tx, pid, &bom)?;
            let existing: HashMap<String, i64> = rows(&tx, "SELECT id, refdes FROM parts WHERE project_id = ?1", [pid])?
                .into_iter()
                .map(|r| (r["refdes"].as_str().unwrap_or("").to_uppercase(), r["id"].as_i64().unwrap_or(0)))
                .collect();
            for (r, part) in &existing {
                match line_of.get(r) {
                    Some(l) => tx.execute("UPDATE parts SET line_id = ?1, dnp = 0 WHERE id = ?2", params![l, part]).map_err(e)?,
                    None => tx.execute("UPDATE parts SET dnp = 1 WHERE id = ?1", [part]).map_err(e)?,
                };
            }
            for l in &bom {
                for r in &l.refs {
                    if !existing.contains_key(&r.to_uppercase()) {
                        tx.execute("INSERT INTO parts(project_id, line_id, refdes, side, dnp) VALUES(?1, ?2, ?3, ?4, 0)", params![pid, line_of[&r.to_uppercase()], r, side_from_layer(&l.layer)]).map_err(e)?;
                    }
                }
            }
            tx.execute("UPDATE projects SET bom_file = ?2 WHERE id = ?1", params![pid, path]).map_err(e)?;
            let file = std::path::Path::new(&path).file_name().and_then(|f| f.to_str()).unwrap_or("").to_string();
            log(&tx, pid, None, me, "import", &format!("new BOM {file}: {} rows", bom.len()))?;
            tx.commit().map_err(e)?;
            Ok(Value::Null)
        }
        "project" => {
            let id = i(a, "id")?;
            let p = rows(c, "SELECT * FROM projects WHERE id = ?1", [id])?.into_iter().next().ok_or("This project no longer exists")?;
            let geometry: String = c.query_row("SELECT json FROM geometry WHERE project_id = ?1", [id], |r| r.get(0)).optional().map_err(e)?.unwrap_or_else(|| "null".into());
            let geometry: Value = serde_json::from_str(&geometry).unwrap_or(Value::Null);
            Ok(json!({
                "project": p,
                "lines": rows(c, "SELECT id, row_no AS row, part_key, value, description, part_number, footprint, assignee, qty, layer, notes, order_pn, info FROM lines WHERE project_id = ?1 ORDER BY row_no", [id])?,
                "parts": rows(c, "SELECT id, line_id, refdes, side, dnp FROM parts WHERE project_id = ?1 ORDER BY id", [id])?,
                "boards": rows(c, "SELECT id, serial, created, model FROM boards WHERE project_id = ?1 ORDER BY id", [id])?,
                "geometry": geometry,
            }))
        }
        "thumb" => {
            // a light version of the board for the dashboard: outline and part boxes only
            let id = i(a, "id")?;
            let g: Option<String> = c.query_row("SELECT json FROM geometry WHERE project_id = ?1", [id], |r| r.get(0)).optional().map_err(e)?;
            let g: Value = g.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
            let parts: Vec<Value> = g["parts"]
                .as_array()
                .map(|v| {
                    v.iter()
                        .filter_map(|p| {
                            let o = p["o"].as_array()?;
                            let xs: Vec<f64> = o.iter().filter_map(|q| q[0].as_f64()).collect();
                            let ys: Vec<f64> = o.iter().filter_map(|q| q[1].as_f64()).collect();
                            let mn = |v: &[f64]| v.iter().cloned().fold(f64::INFINITY, f64::min);
                            let mx = |v: &[f64]| v.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                            Some(json!([p["r"], p["s"], mn(&xs), mn(&ys), mx(&xs), mx(&ys)]))
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "bbox": g["bbox"], "outline": g["outline"], "parts": parts }))
        }
        "project_update" => {
            let id = i(a, "id")?;
            let n = s(a, "name");
            if n.is_empty() {
                return Err("The project needs a name".into());
            }
            c.execute(
                "UPDATE projects SET name = ?2, revision = ?3, target_date = ?4, notes = ?5, board_name = ?6 WHERE id = ?1",
                params![id, n, s(a, "revision"), s(a, "target_date"), a.get("notes").and_then(|v| v.as_str()).unwrap_or(""), s(a, "board_name")],
            )
            .map_err(e)?;
            if a.get("model").is_some() {
                c.execute("UPDATE projects SET model = ?2 WHERE id = ?1", params![id, s(a, "model")]).map_err(e)?;
            }
            Ok(Value::Null)
        }
        "project_state" => {
            let id = i(a, "id")?;
            let state = s(a, "state");
            let sql = match state.as_str() {
                "planned" => "UPDATE projects SET state = 'planned' WHERE id = ?1",
                "assembly" => "UPDATE projects SET state = 'assembly', started = COALESCE(started, ?2), finished = NULL WHERE id = ?1",
                "done" => "UPDATE projects SET state = 'done', finished = ?2 WHERE id = ?1",
                _ => return Err("Unknown state".into()),
            };
            if state == "planned" {
                c.execute(sql, params![id]).map_err(e)?;
            } else {
                c.execute(sql, params![id, now()]).map_err(e)?;
            }
            log(c, id, None, me, "state", &state)?;
            Ok(Value::Null)
        }
        "project_delete" => {
            let pid = i(a, "id")?;
            let boards: Vec<i64> = c
                .prepare("SELECT id FROM boards WHERE project_id = ?1")
                .and_then(|mut st| st.query_map([pid], |r| r.get(0)).map(|it| it.filter_map(|x| x.ok()).collect()))
                .map_err(e)?;
            c.execute("DELETE FROM projects WHERE id = ?1", [i(a, "id")?]).map_err(e)?;
            crate::backup::forget_board_photos(c, &boards);
            Ok(Value::Null)
        }

        // ------------------------------------------------ photos for the KIP-2 report (DB\\photos\\<board>\\)
        "photos" => crate::backup::photos(c, i(a, "board_id")?),
        "photo_add" => crate::backup::photo_add(c, i(a, "board_id")?, &s(a, "path"), &s(a, "caption"), &s(a, "item")),
        "photo_update" => {
            c.execute("UPDATE photos SET caption = ?2, item = ?3 WHERE id = ?1", params![i(a, "id")?, s(a, "caption"), s(a, "item")]).map_err(e)?;
            Ok(Value::Null)
        }
        "photo_delete" => crate::backup::photo_delete(c, i(a, "id")?).map(|_| Value::Null),
        "photo_data" => crate::backup::photo_data(c, i(a, "id")?),

        // ------------------------------------------------ KIP checklist, one per assembly (physical board)
        "kip" => Ok(json!(rows(c, "SELECT item, answer, note, user_id, ts FROM kip WHERE board_id = ?1", [i(a, "board_id")?])?)),
        "kip_set" => {
            let board = i(a, "board_id")?;
            let item = s(a, "item");
            if item.is_empty() {
                return Err("No checklist item".into());
            }
            let answer = a.get("answer").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let note = a.get("note").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let before: Option<(String, String)> =
                c.query_row("SELECT answer, note FROM kip WHERE board_id = ?1 AND item = ?2", params![board, item], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(e)?;
            if before.as_ref() == Some(&(answer.clone(), note.clone())) {
                return Ok(Value::Null);
            }
            c.execute(
                "INSERT OR REPLACE INTO kip(board_id, item, answer, note, user_id, ts) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![board, item, answer, note, me, now()],
            )
            .map_err(e)?;
            // answers go into the history; the form's own fields (ref, names, …) do not
            if !item.starts_with('_') && before.map(|b| b.0) != Some(answer.clone()) {
                let pid: i64 = c.query_row("SELECT project_id FROM boards WHERE id = ?1", [board], |r| r.get(0)).map_err(e)?;
                let a = if answer.is_empty() { "cleared".to_string() } else { answer.to_uppercase() };
                log(c, pid, Some(board), me, "kip", &format!("KIP-2 item {item}: {a}"))?;
            }
            Ok(Value::Null)
        }

        // ------------------------------------------------ planning
        "assign" => {
            let pid = i(a, "project_id")?;
            let line_ids = ids(a, "line_ids");
            let user = oi(a, "user_id");
            let tx = c.transaction().map_err(e)?;
            let mut rows_done = vec![];
            for l in &line_ids {
                tx.execute("UPDATE lines SET assignee = ?1 WHERE id = ?2 AND project_id = ?3", params![user, l, pid]).map_err(e)?;
                if let Some(r) = tx.query_row("SELECT row_no FROM lines WHERE id = ?1", [l], |r| r.get::<_, i64>(0)).optional().map_err(e)? {
                    rows_done.push(r);
                }
            }
            let who: String = match user {
                Some(u) => tx.query_row("SELECT name FROM users WHERE id = ?1", [u], |r| r.get(0)).optional().map_err(e)?.unwrap_or_default(),
                None => "nobody".into(),
            };
            rows_done.sort();
            log(&tx, pid, None, me, "assign", &format!("rows {} → {}", ranges(&rows_done), who))?;
            tx.commit().map_err(e)?;
            Ok(Value::Null)
        }
        "board_add" => {
            let pid = i(a, "project_id")?;
            let serial = s(a, "serial");
            let serial = if serial.is_empty() {
                // next serial number if the boards use S/N, otherwise Assembly n
                let all: Vec<String> = c.prepare("SELECT serial FROM boards WHERE project_id = ?1").map_err(e)?.query_map([pid], |r| r.get(0)).map_err(e)?.filter_map(|r| r.ok()).collect();
                let sn: Vec<i64> = all.iter().filter_map(|x| x.strip_prefix("S/N ").and_then(|n| n.trim().parse().ok())).collect();
                match sn.iter().max() {
                    Some(m) => format!("S/N {}", m + 1),
                    None => format!("Assembly {}", all.len() + 1),
                }
            } else {
                serial
            };
            c.execute("INSERT INTO boards(project_id, serial, created) VALUES(?1, ?2, ?3)", params![pid, serial, now()]).map_err(e)?;
            let id = c.last_insert_rowid();
            log(c, pid, Some(id), me, "board", &format!("added {serial}"))?;
            Ok(json!(id))
        }
        // more S/N of the same board later, each with its purpose: e.g. S/N 1 EM now, S/N 2-3 FM after the tests
        "boards_add" => {
            let pid = i(a, "project_id")?;
            let model = s(a, "model");
            let serials: Vec<String> = a
                .get("serials")
                .and_then(|v| v.as_array())
                .map(|v| v.iter().filter_map(|x| x.as_str()).map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).take(500).collect())
                .unwrap_or_default();
            if serials.is_empty() {
                return Err("Enter the serial number(s)".into());
            }
            let tx = c.transaction().map_err(e)?;
            let ts = now();
            let mut ids = vec![];
            for sn in &serials {
                tx.execute("INSERT INTO boards(project_id, serial, created, model) VALUES(?1, ?2, ?3, ?4)", params![pid, sn, ts, model]).map_err(e)?;
                ids.push(tx.last_insert_rowid());
            }
            log(&tx, pid, None, me, "board", &format!("added {}{}", serials.join(", "), if model.is_empty() { String::new() } else { format!(" ({model})") }))?;
            // an assembled board gets work again: back to planned, the finished S/N keep their records
            let state: String = tx.query_row("SELECT state FROM projects WHERE id = ?1", [pid], |r| r.get(0)).map_err(e)?;
            if state == "done" {
                tx.execute("UPDATE projects SET state = 'planned', finished = NULL WHERE id = ?1", [pid]).map_err(e)?;
                log(&tx, pid, None, me, "state", "planned")?;
            }
            tx.commit().map_err(e)?;
            Ok(json!({ "ids": ids, "reopened": state == "done" }))
        }
        "board_model" => {
            let id = i(a, "id")?;
            let model = s(a, "model");
            c.execute("UPDATE boards SET model = ?2 WHERE id = ?1", params![id, model]).map_err(e)?;
            let (pid, serial): (i64, String) = c.query_row("SELECT project_id, serial FROM boards WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
            log(c, pid, Some(id), me, "board", &format!("{serial}: model {model}"))?;
            Ok(Value::Null)
        }
        "board_rename" => {
            let serial = s(a, "serial");
            if serial.is_empty() {
                return Err("Please enter a name or serial number".into());
            }
            c.execute("UPDATE boards SET serial = ?2 WHERE id = ?1", params![i(a, "id")?, serial]).map_err(e)?;
            Ok(Value::Null)
        }
        "board_delete" => {
            let id = i(a, "id")?;
            let (pid, serial): (i64, String) = c.query_row("SELECT project_id, serial FROM boards WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(e)?;
            let n: i64 = c.query_row("SELECT COUNT(*) FROM boards WHERE project_id = ?1", [pid], |r| r.get(0)).map_err(e)?;
            if n <= 1 {
                return Err("A project needs at least one board".into());
            }
            c.execute("DELETE FROM boards WHERE id = ?1", [id]).map_err(e)?;
            crate::backup::forget_board_photos(c, &[id]);
            log(c, pid, None, me, "board", &format!("removed {serial}"))?;
            Ok(Value::Null)
        }

        // ------------------------------------------------ assembling
        "placements" => Ok(json!(rows(c, "SELECT part_id, user_id, ts, status, note FROM placements WHERE board_id = ?1", [i(a, "board_id")?])?)),
        "place" => {
            let board = i(a, "board_id")?;
            let status = s(a, "status");
            if !matches!(status.as_str(), "placed" | "problem" | "clear") {
                return Err("Unknown status".into());
            }
            let me = me.ok_or("Choose who you are first (top right)")?;
            let (pid, state): (i64, String) = c
                .query_row("SELECT p.id, p.state FROM boards b JOIN projects p ON p.id = b.project_id WHERE b.id = ?1", [board], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(e)?;
            if state != "assembly" {
                return Err("This project is not in assembly. Start the assembly first.".into());
            }
            let note = s(a, "note");
            let ts = now();
            let tx = c.transaction().map_err(e)?;
            let mut changed = vec![];
            for part in ids(a, "part_ids") {
                let cur: Option<String> = tx.query_row("SELECT status FROM placements WHERE board_id = ?1 AND part_id = ?2", params![board, part], |r| r.get(0)).optional().map_err(e)?;
                let refdes: String = tx.query_row("SELECT refdes FROM parts WHERE id = ?1 AND project_id = ?2", params![part, pid], |r| r.get(0)).map_err(e)?;
                if status == "clear" {
                    if cur.is_some() {
                        tx.execute("DELETE FROM placements WHERE board_id = ?1 AND part_id = ?2", params![board, part]).map_err(e)?;
                        changed.push(refdes);
                    }
                } else if cur.as_deref() != Some(status.as_str()) || !note.is_empty() {
                    tx.execute(
                        "INSERT OR REPLACE INTO placements(board_id, part_id, user_id, ts, status, note) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                        params![board, part, me, ts, status, note],
                    )
                    .map_err(e)?;
                    changed.push(refdes);
                }
            }
            if !changed.is_empty() {
                let mut detail = changed.join(", ");
                if !note.is_empty() {
                    detail = format!("{detail}: {note}");
                }
                log(&tx, pid, Some(board), Some(me), &status, &detail)?;
            }
            tx.commit().map_err(e)?;
            Ok(json!(rows(c, "SELECT part_id, user_id, ts, status, note FROM placements WHERE board_id = ?1", [board])?))
        }

        // ------------------------------------------------ history and reports
        "history" => Ok(json!(rows(
            c,
            "SELECT ev.id, ev.ts, ev.action, ev.detail, ev.user_id, ev.board_id, u.name AS user, b.serial AS board
             FROM events ev LEFT JOIN users u ON u.id = ev.user_id LEFT JOIN boards b ON b.id = ev.board_id
             WHERE ev.project_id = ?1 ORDER BY ev.id DESC LIMIT 2000",
            [i(a, "project_id")?]
        )?)),
        "report" => Ok(json!(rows(
            c,
            "SELECT pl.board_id, pl.part_id, pl.user_id, pl.ts, pl.status, pl.note FROM placements pl JOIN boards b ON b.id = pl.board_id WHERE b.project_id = ?1",
            [i(a, "project_id")?]
        )?)),
        "export_csv" => {
            let pid = i(a, "project_id")?;
            let pname: String = c.query_row("SELECT name FROM projects WHERE id = ?1", [pid], |r| r.get(0)).map_err(e)?;
            let Some(path) = rfd::FileDialog::new().add_filter("CSV", &["csv"]).set_file_name(format!("{pname} - assembly report.csv")).save_file() else {
                return Ok(Value::Null);
            };
            let data = rows(
                c,
                "SELECT b.serial AS board, l.row_no AS row, pa.refdes, l.value, l.description, l.part_number, l.footprint, l.order_pn, l.notes,
                   CASE pa.side WHEN 1 THEN 'Bottom' ELSE 'Top' END AS side, ua.name AS assigned_to,
                   CASE WHEN pa.dnp = 1 THEN 'not fitted' ELSE COALESCE(pl.status, 'open') END AS status,
                   CASE WHEN pl.note = 'pnp' THEN 'PnP machine (' || COALESCE(up.name, '?') || ')' ELSE up.name END AS placed_by,
                   pl.ts AS time, CASE WHEN pl.note = 'pnp' THEN '' ELSE pl.note END AS note
                 FROM boards b JOIN parts pa ON pa.project_id = b.project_id
                 LEFT JOIN lines l ON l.id = pa.line_id
                 LEFT JOIN users ua ON ua.id = l.assignee
                 LEFT JOIN placements pl ON pl.board_id = b.id AND pl.part_id = pa.id
                 LEFT JOIN users up ON up.id = pl.user_id
                 WHERE b.project_id = ?1 ORDER BY b.id, COALESCE(l.row_no, 999999), pa.id",
                [pid],
            )?;
            let cols = ["board", "row", "refdes", "value", "description", "part_number", "footprint", "order_pn", "notes", "side", "assigned_to", "status", "placed_by", "time", "note"];
            let mut w = csv::Writer::from_path(&path).map_err(e)?;
            w.write_record(["Board", "Row", "Designator", "Value", "Description", "Part number", "Footprint", "Order number", "BOM notes", "Side", "Assigned to", "Status", "Placed by", "Time", "Note"]).map_err(e)?;
            for r in &data {
                let rec: Vec<String> = cols
                    .iter()
                    .map(|k| match &r[*k] {
                        Value::Null => String::new(),
                        Value::String(s) => s.clone(),
                        v => v.to_string(),
                    })
                    .collect();
                w.write_record(&rec).map_err(e)?;
            }
            w.flush().map_err(e)?;
            Ok(json!(path.display().to_string()))
        }
        _ => Err(format!("Unknown request '{name}'")),
    }
}

fn log(c: &Connection, project: i64, board: Option<i64>, user: Option<i64>, action: &str, detail: &str) -> Result<(), String> {
    let detail: String = detail.chars().take(4000).collect();
    c.execute(
        "INSERT INTO events(project_id, board_id, user_id, ts, action, detail) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
        params![project, board, user, now(), action, detail],
    )
    .map_err(e)?;
    Ok(())
}

/// [1,2,3,5,7,8] -> "1–3, 5, 7–8"
fn ranges(v: &[i64]) -> String {
    let mut out: Vec<String> = vec![];
    let mut k = 0;
    while k < v.len() {
        let start = v[k];
        let mut end = start;
        while k + 1 < v.len() && v[k + 1] == end + 1 {
            k += 1;
            end = v[k];
        }
        out.push(if start == end { start.to_string() } else { format!("{start}–{end}") });
        k += 1;
    }
    out.join(", ")
}

/// BOM layer text -> side for parts that have no position ("Bottom" only = bottom, anything else = top).
fn side_from_layer(layer: &str) -> i64 {
    let l = layer.to_lowercase();
    if l.contains("bot") && !l.contains("top") { 1 } else { 0 }
}

/// Designators in the BOM with no position on the board, and parts on the board that are not in the BOM.
fn compare(im: &Imported) -> (Vec<String>, Vec<String>) {
    use std::collections::HashSet;
    let on_board: HashSet<String> = im.board.parts.iter().map(|p| p.r.to_uppercase()).collect();
    let in_bom: HashSet<String> = im.bom.iter().flat_map(|l| l.refs.iter().chain(l.dnp.iter())).map(|r| r.to_uppercase()).collect();
    let mut missing: Vec<String> = im.bom.iter().flat_map(|l| l.refs.iter()).filter(|r| !on_board.contains(&r.to_uppercase())).cloned().collect();
    let mut extra: Vec<String> = im.board.parts.iter().map(|p| p.r.clone()).filter(|r| !in_bom.contains(&r.to_uppercase())).collect();
    missing.sort_by_key(|r| crate::geom::ref_key(r));
    extra.sort_by_key(|r| crate::geom::ref_key(r));
    (missing, extra)
}

/// Parts whose side on the board differs from the BOM's Layer column ("Top" only / "Bottom" only).
fn side_diff(im: &Imported) -> Vec<Value> {
    let pos: HashMap<String, u8> = im.board.parts.iter().map(|p| (p.r.to_uppercase(), p.s)).collect();
    let mut out = vec![];
    for l in &im.bom {
        let lay = l.layer.to_lowercase();
        let (top, bot) = (lay.contains("top"), lay.contains("bot"));
        if top == bot {
            continue; // empty, or both sides: nothing to compare
        }
        for r in &l.refs {
            if let Some(&s) = pos.get(&r.to_uppercase()) {
                if (s == 1) != bot {
                    out.push(json!({ "ref": r, "bom": l.layer, "board": if s == 1 { "Bottom" } else { "Top" } }));
                }
            }
        }
    }
    out
}

/// Writes the BOM rows; returns designator (upper case) -> line id for fitted and not-fitted parts.
fn insert_lines(tx: &Connection, pid: i64, bom: &[crate::geom::BomLine]) -> Result<(HashMap<String, i64>, HashMap<String, i64>), String> {
    let mut line_of: HashMap<String, i64> = HashMap::new();
    let mut dnp: HashMap<String, i64> = HashMap::new();
    for (n, l) in bom.iter().enumerate() {
        let info = serde_json::to_string(&l.info.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>()).map_err(e)?;
        tx.execute(
            "INSERT INTO lines(project_id, row_no, part_key, value, description, part_number, footprint, qty, layer, notes, order_pn, info)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![pid, n as i64 + 1, l.key, l.value, l.description, l.part_number, l.footprint, l.qty, l.layer, l.notes, l.order_pn, info],
        )
        .map_err(e)?;
        let lid = tx.last_insert_rowid();
        for r in &l.refs {
            line_of.insert(r.to_uppercase(), lid);
        }
        for r in &l.dnp {
            dnp.insert(r.to_uppercase(), lid);
        }
    }
    Ok((line_of, dnp))
}

/// the project (folder) with this name; made when it does not exist yet
fn folder_id(c: &Connection, name: &str, color: Option<&str>) -> Result<i64, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("The project needs a name".into());
    }
    if let Ok(id) = c.query_row("SELECT id FROM folders WHERE name = ?1", [name], |r| r.get(0)) {
        return Ok(id);
    }
    let n: i64 = c.query_row("SELECT COUNT(*) FROM folders", [], |r| r.get(0)).map_err(e)?;
    const COLORS: [&str; 8] = ["#4f9cf9", "#f97362", "#2ecc71", "#f5c542", "#b07cf6", "#34d1c4", "#ff8fd0", "#ff9f1c"];
    let color = color.filter(|c| c.starts_with('#')).unwrap_or(COLORS[n as usize % COLORS.len()]);
    let sort: i64 = c.query_row("SELECT COALESCE(MAX(sort), -1) + 1 FROM folders", [], |r| r.get(0)).map_err(e)?;
    c.execute("INSERT INTO folders(name, color, sort, created) VALUES(?1, ?2, ?3, ?4)", params![name, color, sort, now()]).map_err(e)?;
    Ok(c.last_insert_rowid())
}

fn create_project(c: &mut Connection, me: Option<i64>, im: Imported, source: &str, kind: &str, bom_file: &str) -> Result<i64, String> {
    let ts = now();
    let geometry = serde_json::to_string(&im.board).map_err(e)?;
    let tx = c.transaction().map_err(e)?;
    tx.execute(
        "INSERT INTO projects(name, state, source_file, source_kind, bom_file, created) VALUES(?1, 'planned', ?2, ?3, ?4, ?5)",
        params![im.name, source, kind, bom_file, ts],
    )
    .map_err(e)?;
    let pid = tx.last_insert_rowid();
    tx.execute("INSERT INTO geometry(project_id, json) VALUES(?1, ?2)", params![pid, geometry]).map_err(e)?;
    let (line_of, dnp) = insert_lines(&tx, pid, &im.bom)?;

    let mut on_board = std::collections::HashSet::new();
    for p in &im.board.parts {
        let k = p.r.to_uppercase();
        on_board.insert(k.clone());
        let (line, is_dnp) = match (line_of.get(&k), dnp.get(&k)) {
            (Some(l), _) => (Some(*l), 0),
            (None, Some(l)) => (Some(*l), 1),
            (None, None) => (None, 1), // on the board but not in the BOM: not fitted
        };
        tx.execute("INSERT INTO parts(project_id, line_id, refdes, side, dnp) VALUES(?1, ?2, ?3, ?4, ?5)", params![pid, line, p.r, p.s, is_dnp]).map_err(e)?;
    }
    // in the BOM but with no position: keep them so nothing is forgotten
    for l in &im.bom {
        for r in &l.refs {
            if !on_board.contains(&r.to_uppercase()) {
                tx.execute(
                    "INSERT INTO parts(project_id, line_id, refdes, side, dnp) VALUES(?1, ?2, ?3, ?4, 0)",
                    params![pid, line_of[&r.to_uppercase()], r, side_from_layer(&l.layer)],
                )
                .map_err(e)?;
            }
        }
    }
    tx.execute("INSERT INTO boards(project_id, serial, created) VALUES(?1, 'Assembly 1', ?2)", params![pid, ts]).map_err(e)?;
    let file = |p: &str| std::path::Path::new(p).file_name().and_then(|f| f.to_str()).unwrap_or(p).to_string();
    let what = if bom_file.is_empty() { file(source) } else { format!("{} + {}", file(source), file(bom_file)) };
    log(&tx, pid, None, me, "import", &format!("{what}: {} parts, {} BOM rows", im.board.parts.len(), im.bom.len()))?;
    tx.commit().map_err(e)?;
    Ok(pid)
}

#[cfg(test)]
mod tests {

    /// old data\placetrack.db and %APPDATA%\PlaceTrack\settings.json move into DB\projects.db and DB\settings.db
    #[test]
    fn moves_old_data_into_db_folder() {
        let root = std::env::temp_dir().join(format!("placetrack-move-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::create_dir_all(root.join("appdata/PlaceTrack")).unwrap();
        std::fs::write(root.join("data/placetrack.db"), b"x").unwrap();
        let old = root.join("data/placetrack.db").display().to_string();
        std::fs::write(root.join("appdata/PlaceTrack/settings.json"), json!({"db_path": old, "user": 3, "prefs": {"labels": false}}).to_string()).unwrap();
        std::env::set_var("PLACETRACK_DATA", root.join("DB"));
        std::env::set_var("APPDATA", root.join("appdata"));

        migrate_old_locations();
        assert!(root.join("DB/projects.db").exists() && !root.join("data").exists(), "projects moved, old folder gone");
        assert!(!root.join("appdata/PlaceTrack").exists(), "old settings folder gone");
        let set = Settings::load();
        assert_eq!(set.user, Some(3));
        assert_eq!(set.db_path, None, "the old default now means the new default");
        assert_eq!(set.db_path(), root.join("DB/projects.db"));
        assert_eq!(set.prefs["labels"], json!(false));

        let mut set = set;
        set.db_path = Some("Z:\\shared\\projects.db".into());
        set.save();
        assert_eq!(Settings::load().db_path.as_deref(), Some("Z:\\shared\\projects.db"));
        migrate_old_locations(); // a second start changes nothing
        assert_eq!(Settings::load().user, Some(3));
        let _ = std::fs::remove_dir_all(&root);
    }
    use super::*;

    #[test]
    fn full_flow() {
        let sample = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg");
        if !std::path::Path::new(sample).exists() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("ah-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut c = db::open(&dir.join("t.db")).unwrap();
        let call = |c: &mut Connection, me: Option<i64>, n: &str, a: Value| with_db(c, me, n, &a).unwrap_or_else(|err| panic!("{n}: {err}"));

        let sina = call(&mut c, None, "user_add", json!({"name": "Sina", "color": "#4f9cf9"})).as_i64().unwrap();
        let x = call(&mut c, None, "user_add", json!({"name": "Alex", "color": "#f97362"})).as_i64().unwrap();
        assert!(with_db(&mut c, None, "user_add", &json!({"name": "sina"})).is_err(), "names are unique");

        let pid = call(&mut c, Some(sina), "import_project", json!({"ipc": sample, "folder": "ADA"}))["id"].as_i64().unwrap();
        // projects (folders): made by name on import, found again by name, boards move between them
        let ada = call(&mut c, Some(sina), "folders", json!({}))[0]["id"].as_i64().unwrap();
        let pid2 = call(&mut c, Some(sina), "import_project", json!({"ipc": sample, "folder": "ada"}))["id"].as_i64().unwrap();
        let hrt = call(&mut c, Some(sina), "folder_add", json!({"name": "HRT"})).as_i64().unwrap();
        assert_eq!(call(&mut c, Some(sina), "folders", json!({})).as_array().unwrap().len(), 2);
        let in_ada = |c: &mut Connection| call(c, Some(sina), "projects", json!({})).as_array().unwrap().iter().filter(|p| p["folder_id"] == json!(ada)).count();
        assert_eq!(in_ada(&mut c), 2);
        call(&mut c, Some(sina), "project_move", json!({"id": pid2, "folder_id": hrt}));
        assert_eq!(in_ada(&mut c), 1);
        call(&mut c, Some(sina), "folder_order", json!({"ids": [hrt, ada]}));
        assert_eq!(call(&mut c, Some(sina), "folders", json!({}))[0]["id"], json!(hrt));
        call(&mut c, Some(sina), "folder_delete", json!({"id": hrt}));
        assert_eq!(call(&mut c, Some(sina), "projects", json!({})).as_array().unwrap().iter().filter(|p| p["folder_id"].is_null()).count(), 1, "boards of a deleted project stay");
        call(&mut c, Some(sina), "project_delete", json!({"id": pid2}));
        let p = call(&mut c, Some(sina), "project", json!({"id": pid}));
        let lines = p["lines"].as_array().unwrap();
        let parts = p["parts"].as_array().unwrap();
        let board = p["boards"][0]["id"].as_i64().unwrap();
        assert_eq!(lines.len(), 4);
        assert_eq!(parts.len(), 5);

        // KIP-2: answers per assembly, a "No" keeps its reason, the form's own fields are not logged
        call(&mut c, Some(sina), "kip_set", json!({"board_id": board, "item": "1", "answer": "yes"}));
        call(&mut c, Some(x), "kip_set", json!({"board_id": board, "item": "3", "answer": "no", "note": "C5012 missing"}));
        call(&mut c, Some(sina), "kip_set", json!({"board_id": board, "item": "_ref", "answer": "EMM-ADA-KIP-2-AT-C-S-LV"}));
        let k = call(&mut c, Some(sina), "kip", json!({"board_id": board}));
        let get = |item: &str| k.as_array().unwrap().iter().find(|r| r["item"] == json!(item)).cloned().unwrap();
        assert_eq!(get("3")["note"], json!("C5012 missing"));
        assert_eq!(get("3")["user_id"], json!(x));
        let h = call(&mut c, Some(sina), "history", json!({"project_id": pid}));
        assert_eq!(h.as_array().unwrap().iter().filter(|e| e["action"] == json!("kip")).count(), 2);

        // plan: rows 1-2 me, 3-4 Alex
        let lid = |n: usize| lines[n]["id"].as_i64().unwrap();
        call(&mut c, Some(sina), "assign", json!({"project_id": pid, "line_ids": [lid(0), lid(1)], "user_id": sina}));
        call(&mut c, Some(sina), "assign", json!({"project_id": pid, "line_ids": [lid(2), lid(3)], "user_id": x}));

        // placing is refused while planned
        let pa = parts[0]["id"].as_i64().unwrap();
        assert!(with_db(&mut c, Some(sina), "place", &json!({"board_id": board, "part_ids": [pa], "status": "placed"})).is_err());
        call(&mut c, Some(sina), "project_state", json!({"id": pid, "state": "assembly"}));
        let r = call(&mut c, Some(sina), "place", json!({"board_id": board, "part_ids": [pa], "status": "placed"}));
        assert_eq!(r.as_array().unwrap().len(), 1);
        let pb = parts[1]["id"].as_i64().unwrap();
        call(&mut c, Some(x), "place", json!({"board_id": board, "part_ids": [pb], "status": "problem", "note": "missing"}));
        let b2 = call(&mut c, Some(sina), "board_add", json!({"project_id": pid, "serial": ""}));
        assert!(b2.as_i64().is_some());

        let list = call(&mut c, None, "projects", json!({}));
        println!("{}", serde_json::to_string_pretty(&list[0]).unwrap());
        assert_eq!(list[0]["nplaced"], 1);
        assert_eq!(list[0]["nproblem"], 1);
        assert_eq!(list[0]["nboards"], 2);
        let hist = call(&mut c, None, "history", json!({"project_id": pid}));
        for h in hist.as_array().unwrap() {
            println!("{} {} {} {}", h["ts"], h["user"], h["action"], h["detail"]);
        }
        let rep = call(&mut c, None, "report", json!({"project_id": pid}));
        assert_eq!(rep.as_array().unwrap().len(), 2);

        // dump for the interface preview
        if let Ok(out) = std::env::var("AH_DUMP") {
            let users = call(&mut c, None, "users", json!({}));
            let pl = call(&mut c, None, "placements", json!({"board_id": board}));
            let p = call(&mut c, None, "project", json!({"id": pid}));
            std::fs::write(out, serde_json::to_string(&json!({"users": users, "projects": list, "project": p, "placements": pl, "history": hist, "report": rep})).unwrap()).unwrap();
        }
        // new project with board name, version and 3 assemblies
        let r = call(&mut c, Some(sina), "import_project", json!({"ipc": sample, "name": "Order 14", "board_name": "", "revision": "Rev C", "assemblies": 3}));
        let p3 = call(&mut c, None, "project", json!({"id": r["id"]}));
        assert_eq!(p3["boards"].as_array().unwrap().len(), 3);
        assert_eq!(p3["boards"][2]["serial"], "Assembly 3");
        assert_eq!(p3["project"]["name"], "Order 14");
        assert_eq!(p3["project"]["revision"], "Rev C");
        assert!(!p3["project"]["board_name"].as_str().unwrap().is_empty(), "board name defaults to the drawing's name");
        call(&mut c, None, "project_delete", json!({"id": r["id"]}));
        call(&mut c, None, "project_delete", json!({"id": pid}));
        let n: i64 = c.query_row("SELECT COUNT(*) FROM parts", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "delete cascades");
        // serial numbers: an EM build with S/N 1, an FM build with S/N 2-3; ＋ adds the next S/N
        let em = call(&mut c, Some(sina), "import_project", json!({"ipc": concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg"), "model": "EM", "serials": ["S/N 1"]}))["id"].as_i64().unwrap();
        let fm = call(&mut c, Some(sina), "import_project", json!({"ipc": concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg"), "model": "FM", "serials": ["S/N 2", "S/N 3"]}))["id"].as_i64().unwrap();
        call(&mut c, Some(sina), "board_add", json!({"project_id": fm, "serial": ""}));
        // PnP library (pnp.db next to the projects database) and the assembly mode
        let r10k = call(&mut c, Some(sina), "pnp_save", json!({"kind": "R", "value": "10k", "value_num": 10000.0, "size_imp": "0402", "size_met": "1005", "feeder": "F3"}));
        call(&mut c, Some(sina), "pnp_save", json!({"kind": "C", "value": "100n", "value_num": 1e-7, "size_imp": "0402", "size_met": "1005"}));
        let lib = call(&mut c, None, "pnp_list", json!({}));
        assert_eq!(lib.as_array().unwrap().len(), 2);
        assert_eq!(lib[1]["size_met"], "1005");
        call(&mut c, Some(sina), "pnp_save", json!({"id": r10k, "kind": "R", "value": "10k", "value_num": 10000.0, "size_imp": "0402", "size_met": "1005", "feeder": "F4"}));
        assert_eq!(call(&mut c, None, "pnp_list", json!({}))[1]["feeder"], "F4");
        assert!(with_db(&mut c, Some(sina), "pnp_save", &json!({"kind": "X", "value": ""})).unwrap_err().contains("part number"));
        call(&mut c, Some(sina), "pnp_delete", json!({"id": r10k}));
        assert_eq!(call(&mut c, None, "pnp_list", json!({})).as_array().unwrap().len(), 1);
        call(&mut c, Some(sina), "project_mode", json!({"id": fm, "mode": "pnp"}));
        let sn = |c: &mut Connection, id: i64| call(c, None, "project", json!({"id": id}))["boards"].as_array().unwrap().iter().map(|b| b["serial"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(sn(&mut c, em), ["S/N 1"]);
        assert_eq!(sn(&mut c, fm), ["S/N 2", "S/N 3", "S/N 4"]);
        // one board, different purposes: S/N 1 EM, later S/N 5-6 FM; an assembled board is planned again
        call(&mut c, Some(sina), "project_state", json!({"id": em, "state": "done"}));
        let r = call(&mut c, Some(sina), "boards_add", json!({"project_id": em, "serials": ["S/N 5", "S/N 6"], "model": "FM"}));
        assert_eq!(r["reopened"], true);
        let pe = call(&mut c, None, "project", json!({"id": em}));
        let models: Vec<&str> = pe["boards"].as_array().unwrap().iter().map(|b| b["model"].as_str().unwrap()).collect();
        assert_eq!(models, ["EM", "FM", "FM"]);
        assert_eq!(pe["project"]["state"], "planned");
        call(&mut c, Some(sina), "board_model", json!({"id": pe["boards"][1]["id"], "model": "BB"}));
        assert_eq!(call(&mut c, None, "project", json!({"id": em}))["boards"][1]["model"], "BB");
        let listed = call(&mut c, None, "projects", json!({}));
        let row = listed.as_array().unwrap().iter().find(|p| p["id"] == fm).unwrap();
        assert_eq!(row["model"], "FM");
        assert_eq!(row["mode"], "pnp");
        assert_eq!(row["serials"], "S/N 2|S/N 3|S/N 4");
        call(&mut c, Some(sina), "project_delete", json!({"id": em}));
        call(&mut c, Some(sina), "project_delete", json!({"id": fm}));
        drop(c);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Preview data for the interface: the ADA sample board (IPC-2581) with its order BOM, 3 assemblies, some
    /// rows assigned and placed. Only runs with AH_DEMO=<output.json>.
    #[test]
    fn demo_dump() {
        let Ok(out) = std::env::var("AH_DEMO") else { return };
        let bom_path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/BOM_ADA_AT-C-S_LV_full.xlsx");
        let ipc = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/ADA AT-C-S LV_PCB.cvg");
        let dir = std::env::temp_dir().join(format!("ah-demo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut c = db::open(&dir.join("t.db")).unwrap();
        let call = |c: &mut Connection, me: Option<i64>, n: &str, a: Value| with_db(c, me, n, &a).unwrap_or_else(|err| panic!("{n}: {err}"));
        let sina = call(&mut c, None, "user_add", json!({"name": "Sina", "color": "#4f9cf9"})).as_i64().unwrap();
        let alex = call(&mut c, None, "user_add", json!({"name": "Alex", "color": "#f97362"})).as_i64().unwrap();
        let check = call(&mut c, None, "bom_check", json!({"ipc": ipc, "bom": bom_path}));
        let pid = call(&mut c, Some(sina), "import_project", json!({"ipc": ipc, "bom": bom_path, "folder": "ADA", "name": "ADA order 2027-01", "board_name": "ADA AT-C-S LV", "revision": "Rev A", "assemblies": 3}))["id"].as_i64().unwrap();
        let p = call(&mut c, None, "project", json!({"id": pid}));
        let lines = p["lines"].as_array().unwrap().clone();
        let ids = |a: usize, b: usize| lines[a..b].iter().map(|l| l["id"].as_i64().unwrap()).collect::<Vec<_>>();
        call(&mut c, Some(sina), "assign", json!({"project_id": pid, "line_ids": ids(0, 20), "user_id": sina}));
        call(&mut c, Some(sina), "assign", json!({"project_id": pid, "line_ids": ids(20, 40), "user_id": alex}));
        call(&mut c, Some(sina), "assign", json!({"project_id": pid, "line_ids": ids(40, 61), "user_id": sina}));
        call(&mut c, Some(sina), "project_state", json!({"id": pid, "state": "assembly"}));
        let board_id = p["boards"][0]["id"].as_i64().unwrap();
        let parts = p["parts"].as_array().unwrap();
        let of_line = |li: usize| parts.iter().filter(|q| q["line_id"] == lines[li]["id"] && q["side"] == 0).map(|q| q["id"].as_i64().unwrap()).collect::<Vec<_>>();
        for li in 0..6 {
            call(&mut c, Some(sina), "place", json!({"board_id": board_id, "part_ids": of_line(li), "status": "placed"}));
        }
        call(&mut c, Some(alex), "place", json!({"board_id": board_id, "part_ids": of_line(21), "status": "placed"}));
        call(&mut c, Some(alex), "place", json!({"board_id": board_id, "part_ids": [of_line(23)[0]], "status": "problem", "note": "pin 3 bent"}));
        // a planned and an archived project for the home page
        let pl = call(&mut c, Some(sina), "import_project", json!({"ipc": concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg")}))["id"].as_i64().unwrap();
        call(&mut c, Some(sina), "project_update", json!({"id": pl, "name": "Adaptor", "revision": "Rev B", "target_date": "2027-01-15", "notes": ""}));
        let old = call(&mut c, Some(sina), "import_project", json!({"ipc": concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg")}))["id"].as_i64().unwrap();
        call(&mut c, Some(sina), "project_update", json!({"id": old, "name": "Adaptor", "revision": "Rev A", "target_date": "", "notes": ""}));
        call(&mut c, Some(sina), "project_state", json!({"id": old, "state": "assembly"}));
        call(&mut c, Some(sina), "project_state", json!({"id": old, "state": "done"}));
        let dump = json!({
            "users": call(&mut c, None, "users", json!({})),
            "projects": call(&mut c, None, "projects", json!({})),
            "project": call(&mut c, None, "project", json!({"id": pid})),
            "placements": call(&mut c, None, "placements", json!({"board_id": board_id})),
            "history": call(&mut c, None, "history", json!({"project_id": pid})),
            "report": call(&mut c, None, "report", json!({"project_id": pid})),
            "check": check,
        });
        std::fs::write(out, serde_json::to_string(&dump).unwrap()).unwrap();
        drop(c);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

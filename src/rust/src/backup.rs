//! Daily backups of the data, and the photos that go into the KIP-2 report.
//!
//! Backups: DB\backups\<date time>\ holds projects.db, pnp.db and this PC's settings.db (copied with
//! SQLite's VACUUM INTO, safe while PlaceTrack is running). Photos never change once added, so they are
//! kept once in DB\backups\photos\ instead of in every backup. The newest 30 backups are kept.

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const KEEP: usize = 30;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// the folder next to the projects database
pub fn data_folder(c: &Connection) -> PathBuf {
    match c.path() {
        Some(p) if !p.is_empty() => Path::new(p).parent().unwrap_or(Path::new(".")).to_path_buf(),
        _ => crate::handlers::data_dir(),
    }
}
pub fn backups_dir(c: &Connection) -> PathBuf {
    data_folder(c).join("backups")
}
pub fn photos_dir(c: &Connection) -> PathBuf {
    data_folder(c).join("photos")
}

/// the backups, newest first: (folder name, total size in bytes)
pub fn list(c: &Connection) -> Vec<(String, u64)> {
    let dir = backups_dir(c);
    let mut out: Vec<(String, u64)> = std::fs::read_dir(&dir)
        .map(|rd| {
            rd.filter_map(|d| d.ok())
                .filter(|d| d.path().join("projects.db").exists())
                .map(|d| {
                    let size = std::fs::read_dir(d.path()).map(|f| f.filter_map(|x| x.ok()).filter_map(|x| x.metadata().ok()).map(|m| m.len()).sum()).unwrap_or(0);
                    (d.file_name().to_string_lossy().to_string(), size)
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

/// is there already a backup from today?
pub fn done_today(c: &Connection) -> bool {
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    list(c).iter().any(|b| b.0.starts_with(&today))
}

fn copy_new_files(from: &Path, to: &Path) -> Result<(), String> {
    let Ok(rd) = std::fs::read_dir(from) else { return Ok(()) };
    for d in rd.filter_map(|d| d.ok()) {
        let (src, dst) = (d.path(), to.join(d.file_name()));
        if src.is_dir() {
            copy_new_files(&src, &dst)?;
        } else if !dst.exists() {
            std::fs::create_dir_all(to).map_err(e)?;
            std::fs::copy(&src, &dst).map_err(e)?;
        }
    }
    Ok(())
}

/// one backup now; `note` is added to the folder name (e.g. "before restore")
pub fn make(c: &Connection, settings: Option<&Connection>, note: &str) -> Result<String, String> {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H%M%S").to_string();
    let name = if note.is_empty() { stamp } else { format!("{stamp} {note}") };
    let dir = backups_dir(c).join(&name);
    std::fs::create_dir_all(&dir).map_err(|err| format!("Could not create {}: {err}", dir.display()))?;
    let into = |conn: &Connection, schema: &str, file: &str| {
        conn.execute(&format!("VACUUM {schema} INTO ?1"), [dir.join(file).to_string_lossy().to_string()]).map_err(|err| format!("Backup of {file} failed: {err}"))
    };
    let r = (|| {
        into(c, "main", "projects.db")?;
        into(c, "pnp", "pnp.db")?;
        if let Some(s) = settings {
            into(s, "main", "settings.db")?;
        }
        copy_new_files(&photos_dir(c), &backups_dir(c).join("photos"))
    })();
    if let Err(err) = r {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(err);
    }
    // keep the newest ones
    for (old, _) in list(c).into_iter().skip(KEEP) {
        let _ = std::fs::remove_dir_all(backups_dir(c).join(old));
    }
    Ok(name)
}

/// put the projects and the PnP library back from a backup (this PC's settings stay as they are).
/// The open connection must be closed first; returns the files to reopen.
pub fn restore_files(db_path: &Path, backup: &Path) -> Result<(), String> {
    for (file, target) in [("projects.db", db_path.to_path_buf()), ("pnp.db", db_path.with_file_name("pnp.db"))] {
        let src = backup.join(file);
        if !src.exists() {
            continue;
        }
        std::fs::copy(&src, &target).map_err(|err| format!("Could not restore {file}: {err}"))?;
        let _ = std::fs::remove_file(target.with_extension("db-journal"));
    }
    let root = backup.parent().unwrap_or(Path::new("."));
    copy_new_files(&root.join("photos"), &db_path.parent().unwrap_or(Path::new(".")).join("photos"))
}

// ---------------------------------------------------------------- photos for the KIP-2 report

pub fn photos(c: &Connection, board: i64) -> Result<Value, String> {
    let dir = photos_dir(c);
    let mut st = c.prepare("SELECT id, file, caption, item, created FROM photos WHERE board_id = ?1 ORDER BY sort, id").map_err(e)?;
    let rows: Vec<Value> = st
        .query_map([board], |r| {
            let file: String = r.get(1)?;
            Ok(json!({ "id": r.get::<_, i64>(0)?, "file": file, "path": dir.join(&file).display().to_string(),
                       "caption": r.get::<_, String>(2)?, "item": r.get::<_, String>(3)?, "created": r.get::<_, String>(4)? }))
        })
        .map_err(e)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(json!(rows))
}

const IMAGE_EXT: [&str; 6] = ["jpg", "jpeg", "png", "bmp", "gif", "webp"];

/// copy a picture into DB\photos\<board>\ and remember it
pub fn photo_add(c: &Connection, board: i64, path: &str, caption: &str, item: &str) -> Result<Value, String> {
    let src = Path::new(path);
    let ext = src.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
    if !IMAGE_EXT.contains(&ext.as_str()) {
        return Err(format!("{} is not a picture (jpg, png, bmp, gif, webp)", src.file_name().unwrap_or_default().to_string_lossy()));
    }
    let size = std::fs::metadata(src).map_err(|err| format!("{}: {err}", src.display()))?.len();
    if size > 40 << 20 {
        return Err("This picture is larger than 40 MB".into());
    }
    let created = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    c.execute(
        "INSERT INTO photos(board_id, file, caption, item, created, sort) VALUES(?1, '', ?2, ?3, ?4, (SELECT COALESCE(MAX(sort), 0) + 1 FROM photos WHERE board_id = ?1))",
        params![board, caption, item, created],
    )
    .map_err(e)?;
    let id = c.last_insert_rowid();
    let stem: String = src.file_stem().unwrap_or_default().to_string_lossy().chars().map(|ch| if ch.is_alphanumeric() || "-_".contains(ch) { ch } else { '_' }).take(60).collect();
    let file = format!("{board}/{id}_{stem}.{ext}");
    let dst = photos_dir(c).join(&file);
    let done = std::fs::create_dir_all(dst.parent().unwrap()).and_then(|_| std::fs::copy(src, &dst));
    if let Err(err) = done {
        let _ = c.execute("DELETE FROM photos WHERE id = ?1", [id]);
        return Err(format!("Could not copy the picture: {err}"));
    }
    c.execute("UPDATE photos SET file = ?2 WHERE id = ?1", params![id, file]).map_err(e)?;
    Ok(json!(id))
}

pub fn photo_delete(c: &Connection, id: i64) -> Result<(), String> {
    let file: Option<String> = c.query_row("SELECT file FROM photos WHERE id = ?1", [id], |r| r.get(0)).ok();
    c.execute("DELETE FROM photos WHERE id = ?1", [id]).map_err(e)?;
    if let Some(f) = file.filter(|f| !f.is_empty()) {
        let _ = std::fs::remove_file(photos_dir(c).join(f));
    }
    Ok(())
}

/// the picture as a data: URL, for the dialog and the report
pub fn photo_data(c: &Connection, id: i64) -> Result<Value, String> {
    let file: String = c.query_row("SELECT file FROM photos WHERE id = ?1", [id], |r| r.get(0)).map_err(e)?;
    let bytes = std::fs::read(photos_dir(c).join(&file)).map_err(|err| format!("The picture is missing: {err}"))?;
    let ext = Path::new(&file).extension().and_then(|x| x.to_str()).unwrap_or("jpg").to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/jpeg",
    };
    Ok(json!(format!("data:{mime};base64,{}", base64(&bytes))))
}

/// the photo folders of boards that are being deleted
pub fn forget_board_photos(c: &Connection, boards: &[i64]) {
    for b in boards {
        let _ = std::fs::remove_dir_all(photos_dir(c).join(b.to_string()));
    }
}

fn base64(d: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(d.len().div_ceil(3) * 4);
    for ch in d.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        for k in 0..4 {
            s.push(if k <= ch.len() { T[(n >> (18 - 6 * k) & 63) as usize] as char } else { '=' });
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    #[test]
    fn base64_matches() {
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"M"), "TQ==");
    }

    #[test]
    fn backup_photos_restore() {
        let dir = std::env::temp_dir().join(format!("pt-backup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("projects.db");
        let c = db::open(&path).unwrap();
        c.execute("INSERT INTO users(name) VALUES('Sina')", []).unwrap();
        c.execute("INSERT INTO projects(name, created) VALUES('ADA', 'now')", []).unwrap();
        c.execute("INSERT INTO boards(project_id, serial, created) VALUES(1, 'S/N 1', 'now')", []).unwrap();
        let pic = dir.join("micro scope.png");
        std::fs::write(&pic, b"\x89PNG fake").unwrap();
        let id = photo_add(&c, 1, &pic.to_string_lossy(), "paste top", "5").unwrap().as_i64().unwrap();
        assert!(photo_add(&c, 1, &dir.join("x.txt").to_string_lossy(), "", "").is_err(), "only pictures");
        let p = photos(&c, 1).unwrap();
        assert_eq!(p[0]["item"], "5");
        assert!(Path::new(p[0]["path"].as_str().unwrap()).exists());
        assert!(photo_data(&c, id).unwrap().as_str().unwrap().starts_with("data:image/png;base64,"));

        let name = make(&c, None, "").unwrap();
        assert!(done_today(&c));
        assert_eq!(list(&c).len(), 1);
        assert!(backups_dir(&c).join("photos/1").read_dir().unwrap().count() == 1, "photos kept once");

        // things go wrong, then restore
        c.execute("DELETE FROM users", []).unwrap();
        photo_delete(&c, id).unwrap();
        drop(c);
        restore_files(&path, &dir.join("backups").join(&name)).unwrap();
        let c = db::open(&path).unwrap();
        assert_eq!(c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert!(Path::new(photos(&c, 1).unwrap()[0]["path"].as_str().unwrap()).exists(), "photo back");
        drop(c);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

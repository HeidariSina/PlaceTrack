//! SQLite storage. The file can sit on a shared network folder so several PCs see the same projects.

use rusqlite::Connection;
use std::path::Path;
use std::time::Duration;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT '#4f9cf9',
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS folders(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  color TEXT NOT NULL DEFAULT '#4f9cf9',
  notes TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  revision TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'planned',
  target_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  source_file TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL DEFAULT '',
  bom_file TEXT NOT NULL DEFAULT '',
  board_name TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  started TEXT,
  finished TEXT);
CREATE TABLE IF NOT EXISTS geometry(
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lines(
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  row_no INTEGER NOT NULL,
  part_key TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  part_number TEXT NOT NULL DEFAULT '',
  footprint TEXT NOT NULL DEFAULT '',
  assignee INTEGER REFERENCES users(id) ON DELETE SET NULL,
  qty TEXT NOT NULL DEFAULT '',
  layer TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  order_pn TEXT NOT NULL DEFAULT '',
  info TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS parts(
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_id INTEGER REFERENCES lines(id) ON DELETE SET NULL,
  refdes TEXT NOT NULL,
  side INTEGER NOT NULL DEFAULT 0,
  dnp INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS boards(
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  serial TEXT NOT NULL,
  created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS placements(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  part_id INTEGER NOT NULL REFERENCES parts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ts TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'placed',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(board_id, part_id));
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  board_id INTEGER,
  user_id INTEGER,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS kip(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  item TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  user_id INTEGER,
  ts TEXT,
  PRIMARY KEY(board_id, item));
CREATE TABLE IF NOT EXISTS photos(
  id INTEGER PRIMARY KEY,
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  file TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS config(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_parts_project ON parts(project_id);
CREATE INDEX IF NOT EXISTS ix_lines_project ON lines(project_id);
CREATE INDEX IF NOT EXISTS ix_boards_project ON boards(project_id);
CREATE INDEX IF NOT EXISTS ix_events_project ON events(project_id, id);
";

pub fn open(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let c = Connection::open(path).map_err(|e| format!("Could not open the database {}: {e}", path.display()))?;
    c.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    // DELETE journal (not WAL) so the file is safe on a network share
    c.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON;").map_err(|e| e.to_string())?;
    c.execute_batch(SCHEMA).map_err(|e| format!("Could not prepare the database: {e}"))?;
    // columns added after 0.1.0 (databases made by 0.1.0 get them here)
    for (table, col, def) in [
        ("lines", "qty", "TEXT NOT NULL DEFAULT ''"),
        ("lines", "layer", "TEXT NOT NULL DEFAULT ''"),
        ("lines", "notes", "TEXT NOT NULL DEFAULT ''"),
        ("lines", "order_pn", "TEXT NOT NULL DEFAULT ''"),
        ("lines", "info", "TEXT NOT NULL DEFAULT '[]'"),
        ("projects", "bom_file", "TEXT NOT NULL DEFAULT ''"),
        ("projects", "board_name", "TEXT NOT NULL DEFAULT ''"),
        ("projects", "model", "TEXT NOT NULL DEFAULT ''"),
        ("projects", "mode", "TEXT NOT NULL DEFAULT ''"),
        ("boards", "model", "TEXT NOT NULL DEFAULT ''"),
        ("projects", "folder_id", "INTEGER REFERENCES folders(id) ON DELETE SET NULL"),
        ("projects", "sort", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        let has: bool = c
            .prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1"))
            .and_then(|mut st| st.exists([col]))
            .map_err(|e| e.to_string())?;
        if !has {
            c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}")).map_err(|e| e.to_string())?;
        }
    }
    // the pick-and-place library: its own database next to this one (pnp.db), so a shared folder shares it too
    let pnp = path.with_file_name("pnp.db");
    c.execute("ATTACH DATABASE ?1 AS pnp", [pnp.to_string_lossy().to_string()])
        .map_err(|e| format!("Could not open the PnP library {}: {e}", pnp.display()))?;
    c.execute_batch(PNP_SCHEMA).map_err(|e| format!("Could not prepare the PnP library: {e}"))?;
    Ok(c)
}

/// What the pick-and-place machine can place. kind: R, C, L or X (other, matched by part number);
/// sizes kept both ways (imperial 0402 = metric 1005); value_num is the value in base units for matching.
const PNP_SCHEMA: &str = "
PRAGMA pnp.journal_mode=DELETE;
CREATE TABLE IF NOT EXISTS pnp.items(
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'X',
  value TEXT NOT NULL DEFAULT '',
  value_num REAL,
  size_imp TEXT NOT NULL DEFAULT '',
  size_met TEXT NOT NULL DEFAULT '',
  mpn TEXT NOT NULL DEFAULT '',
  feeder TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL DEFAULT ''
);
";

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod geom;
mod handlers;
mod ipc2581;
mod pnp;

use std::sync::Mutex;
use tauri::Manager;

pub struct AppState {
    pub conn: Mutex<Option<rusqlite::Connection>>,
    pub settings: Mutex<handlers::Settings>,
    pub db_error: Mutex<Option<String>>,
}

#[tauri::command]
fn api(state: tauri::State<AppState>, name: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    handlers::dispatch(&state, &name, &args)
}

fn drop_js(kind: &str, paths: &[std::path::PathBuf], x: f64, y: f64) -> String {
    let paths: Vec<String> = paths.iter().map(|p| p.display().to_string()).collect();
    format!("window.onFileDrag && window.onFileDrag({}, {}, {x}, {y})", serde_json::json!(kind), serde_json::json!(paths))
}

fn main() {
    handlers::migrate_old_locations();
    let settings = handlers::Settings::load();
    let (conn, err) = match db::open(&settings.db_path()) {
        Ok(c) => (Some(c), None),
        Err(e) => (None, Some(e)),
    };
    tauri::Builder::default()
        .manage(AppState { conn: Mutex::new(conn), settings: Mutex::new(settings), db_error: Mutex::new(err) })
        .invoke_handler(tauri::generate_handler![api])
        .on_window_event(|window, event| {
            // files dragged from Explorer: the page itself can't see their paths, so pass them in
            if let tauri::WindowEvent::DragDrop(ev) = event {
                let js = match ev {
                    tauri::DragDropEvent::Enter { paths, position } => drop_js("enter", paths, position.x, position.y),
                    tauri::DragDropEvent::Over { position } => drop_js("over", &[], position.x, position.y),
                    tauri::DragDropEvent::Drop { paths, position } => drop_js("drop", paths, position.x, position.y),
                    tauri::DragDropEvent::Leave => drop_js("leave", &[], 0.0, 0.0),
                    _ => return,
                };
                if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                    let _ = w.eval(&js);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("could not start PlaceTrack");
}

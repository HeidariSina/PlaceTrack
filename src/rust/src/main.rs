#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup;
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

/// Print the page as it looks in print mode (only the report is visible then) into a PDF file.
#[tauri::command]
async fn print_pdf(window: tauri::WebviewWindow, path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let tx2 = tx.clone();
        window
            .with_webview(move |wv| {
                use webview2_com::Microsoft::Web::WebView2::Win32::*;
                use webview2_com::PrintToPdfCompletedHandler;
                use windows::core::{Interface, HSTRING};
                let start = || -> windows::core::Result<()> {
                    unsafe {
                        let core: ICoreWebView2_7 = wv.controller().CoreWebView2()?.cast()?;
                        let env: ICoreWebView2Environment6 = wv.environment().cast()?;
                        let ps = env.CreatePrintSettings()?;
                        ps.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)?;
                        ps.SetPageWidth(8.27)?; // A4, in inches
                        ps.SetPageHeight(11.69)?;
                        for m in [0.45f64] {
                            ps.SetMarginTop(m)?;
                            ps.SetMarginBottom(m)?;
                            ps.SetMarginLeft(m)?;
                            ps.SetMarginRight(m)?;
                        }
                        ps.SetShouldPrintBackgrounds(true)?;
                        ps.SetShouldPrintHeaderAndFooter(false)?;
                        let done = PrintToPdfCompletedHandler::create(Box::new(move |res, ok| {
                            let _ = tx.send(match res {
                                Ok(()) if ok => Ok(()),
                                Ok(()) => Err("The PDF could not be written (is the file open in another program?)".into()),
                                Err(err) => Err(err.message().to_string()),
                            });
                            Ok(())
                        }));
                        core.PrintToPdf(&HSTRING::from(path.as_str()), &ps, &done)
                    }
                };
                if let Err(err) = start() {
                    let _ = tx2.send(Err(format!("Printing to PDF is not available: {}", err.message())));
                }
            })
            .map_err(|e| e.to_string())?;
        return rx.recv_timeout(std::time::Duration::from_secs(120)).map_err(|_| "Printing to PDF took too long".to_string())?;
    }
    #[allow(unreachable_code)]
    {
        let _ = (window, path);
        Err("PDF reports need Windows".into())
    }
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
        .setup(|app| {
            // a backup of the data once a day (at start, then checked every 10 minutes)
            let h = app.handle().clone();
            std::thread::spawn(move || loop {
                handlers::backup_daily(&h.state::<AppState>());
                std::thread::sleep(std::time::Duration::from_secs(600));
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![api, print_pdf])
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

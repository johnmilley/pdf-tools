//! Desktop shell for the PDF Tools web app.
//!
//! The UI lives in `../web` and runs unchanged in a browser. This side adds what
//! a browser can't: opening files by path (file associations, command line,
//! "Open with…"), native open/save dialogs, saving back over the open file, and
//! printing. Disk access is deliberately narrow — the page can only read PDFs and
//! images, and can only write to paths the user picked in a dialog or opened.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use percent_encoding::percent_decode_str;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const READABLE: &[&str] = &["pdf", "png", "jpg", "jpeg", "webp", "gif", "bmp"];

#[derive(Default)]
struct AppState {
    /// Files handed to us by the OS that the page hasn't picked up yet.
    pending: Mutex<Vec<String>>,
    /// Files the user opened or saved; "Save" may overwrite these.
    writable: Mutex<HashSet<PathBuf>>,
    /// Folders the user chose for "Save all".
    folders: Mutex<HashSet<PathBuf>>,
}

fn has_ext(p: &Path, exts: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| exts.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Queue PDFs for the page and tell it to come and get them. The page pulls
/// rather than receiving a payload so files that arrive before it has loaded
/// aren't lost.
fn queue_files(app: &AppHandle, paths: Vec<PathBuf>) {
    let paths: Vec<String> = paths
        .into_iter()
        .filter(|p| p.is_file() && has_ext(p, &["pdf"]))
        .map(|p| path_string(&p))
        .collect();
    if paths.is_empty() {
        return;
    }
    app.state::<AppState>().pending.lock().unwrap().extend(paths);
    let _ = app.emit("open-files", ());
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn args_to_paths(args: &[String], cwd: &Path) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .map(|a| {
            let p = PathBuf::from(a);
            if p.is_absolute() { p } else { cwd.join(p) }
        })
        .collect()
}

/// Header values are percent-encoded by the page so any file name survives.
fn header(req: &Request<'_>, name: &str) -> Result<String, String> {
    let v = req.headers().get(name).ok_or(format!("missing {name}"))?;
    let v = v.to_str().map_err(|e| e.to_string())?;
    Ok(percent_decode_str(v).decode_utf8_lossy().into_owned())
}

fn body<'a>(req: &'a Request<'_>) -> Result<&'a [u8], String> {
    match req.body() {
        InvokeBody::Raw(b) => Ok(b),
        _ => Err("expected binary data".into()),
    }
}

fn write(path: &Path, data: &[u8]) -> Result<(), String> {
    std::fs::write(path, data).map_err(|e| format!("{}: {e}", path.display()))
}

/// "name.pdf" -> "name (2).pdf" until it doesn't collide.
fn unique(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..)
        .map(|n| path.with_file_name(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

#[tauri::command]
fn take_pending_files(state: State<'_, AppState>) -> Vec<String> {
    std::mem::take(&mut *state.pending.lock().unwrap())
}

#[tauri::command]
async fn read_file(path: String, state: State<'_, AppState>) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    if !has_ext(&p, READABLE) {
        return Err(format!("Not a PDF or image: {path}"));
    }
    let data = std::fs::read(&p).map_err(|e| format!("{path}: {e}"))?;
    if has_ext(&p, &["pdf"]) {
        state.writable.lock().unwrap().insert(p);
    }
    Ok(Response::new(data))
}

#[tauri::command]
async fn open_dialog(app: AppHandle, multiple: bool, images: bool) -> Vec<String> {
    let d = if images {
        app.dialog().file().add_filter("PDFs and images", READABLE)
    } else {
        app.dialog().file().add_filter("PDF", &["pdf"])
    };
    let picked = if multiple {
        d.blocking_pick_files().unwrap_or_default()
    } else {
        d.blocking_pick_file().into_iter().collect()
    };
    picked
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| path_string(&p))
        .collect()
}

/// Save As: ask where, then write. Returns the chosen path, or None if cancelled.
#[tauri::command]
async fn save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let name = header(&request, "name")?;
    let data = body(&request)?;
    let ext = Path::new(&name)
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut d = app.dialog().file().set_file_name(&name);
    if !ext.is_empty() {
        d = d.add_filter(ext.to_uppercase(), &[ext.as_str()]);
    }
    let Some(target) = d.blocking_save_file() else {
        return Ok(None);
    };
    let path = target.into_path().map_err(|e| e.to_string())?;
    write(&path, data)?;
    state.writable.lock().unwrap().insert(path.clone());
    Ok(Some(path_string(&path)))
}

/// Save: overwrite a file the user opened or saved earlier in this session.
#[tauri::command]
async fn overwrite_file(state: State<'_, AppState>, request: Request<'_>) -> Result<(), String> {
    let path = PathBuf::from(header(&request, "path")?);
    if !state.writable.lock().unwrap().contains(&path) {
        return Err("That file wasn't opened in this session — use Save As.".into());
    }
    // Write beside the original then swap, so a failed write can't truncate it.
    let tmp = path.with_extension("pdf.part");
    write(&tmp, body(&request)?)?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

#[tauri::command]
async fn pick_folder(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(f) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let p = f.into_path().map_err(|e| e.to_string())?;
    state.folders.lock().unwrap().insert(p.clone());
    Ok(Some(path_string(&p)))
}

/// Write one file into a folder from `pick_folder`, never overwriting.
#[tauri::command]
async fn write_into_folder(state: State<'_, AppState>, request: Request<'_>) -> Result<String, String> {
    let dir = PathBuf::from(header(&request, "dir")?);
    if !state.folders.lock().unwrap().contains(&dir) {
        return Err("Choose the folder first.".into());
    }
    let name = header(&request, "name")?;
    let file = Path::new(&name).file_name().ok_or("bad file name")?;
    let path = unique(dir.join(file));
    write(&path, body(&request)?)?;
    Ok(path_string(&path))
}

#[tauri::command]
fn print_window(window: WebviewWindow) -> Result<(), String> {
    window.print().map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK's DMA-BUF renderer kills the app on startup on some Linux
    // setups (notably NVIDIA on Wayland) with "Error 71 (Protocol error)
    // dispatching to Wayland display". Turning it off costs nothing noticeable
    // here. It must be set before WebKit starts; a value the user set wins.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: called at the very start of main, before any other threads exist.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }

    let mut builder = tauri::Builder::default();

    // A second launch (e.g. double-clicking another PDF) hands its files to us.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            queue_files(app, args_to_paths(&args, Path::new(&cwd)));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|app| {
            let args: Vec<String> = std::env::args().collect();
            let cwd = std::env::current_dir().unwrap_or_default();
            queue_files(app.handle(), args_to_paths(&args, &cwd));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_pending_files,
            read_file,
            open_dialog,
            save_file,
            overwrite_file,
            pick_folder,
            write_into_folder,
            print_window,
        ])
        .build(tauri::generate_context!())
        .expect("error while starting PDF Tools")
        .run(|_app, _event| {
            // macOS delivers Finder "Open" / file-association launches as an event.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths = urls.into_iter().filter_map(|u| u.to_file_path().ok()).collect();
                queue_files(_app, paths);
            }
        });
}

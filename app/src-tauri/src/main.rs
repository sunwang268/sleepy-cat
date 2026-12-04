// Sleepy Cat — desktop overlay for Windows and macOS (Tauri 2).
//
// One transparent, frameless, always-on-top window covers the work area of the
// main display (everything except the taskbar / Dock), so its bottom edge is the
// floor the cat walks on. The window lets clicks fall through to whatever is
// underneath, except while the cursor is over the cat. A background thread polls
// the cursor, decides click-through, and forwards the cursor to the cat brain.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    chase: bool,
    paused: bool,
    hidden: bool,
    size: String,
    open_at_login: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            chase: false,
            paused: false,
            hidden: false,
            size: "medium".into(),
            open_at_login: true,
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Default)]
struct Shared {
    settings: Settings,
    cat_rect: Option<Rect>,
    dragging: bool,
    ignoring: bool,
    origin: (f64, f64), // window top-left, physical px
    scale: f64,         // window scale factor
    env: Value,
    work_key: String,
}

struct AppState(Arc<Mutex<Shared>>);

struct MenuItems {
    chase: CheckMenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
    hide: CheckMenuItem<Wry>,
    login: CheckMenuItem<Wry>,
    sizes: Vec<(String, CheckMenuItem<Wry>)>,
}

// ---------- settings ----------

fn settings_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("settings.json"))
}

fn load_settings(app: &AppHandle) -> (Settings, bool) {
    let Some(path) = settings_path(app) else {
        return (Settings::default(), true);
    };
    match std::fs::read_to_string(&path) {
        Ok(text) => (serde_json::from_str(&text).unwrap_or_default(), false),
        Err(_) => (Settings::default(), true),
    }
}

fn save_settings(app: &AppHandle, s: &Settings) {
    if let Some(path) = settings_path(app) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(s) {
            let _ = std::fs::write(path, text);
        }
    }
}

fn settings_payload(s: &Settings) -> Value {
    json!({ "chase": s.chase, "paused": s.paused, "hidden": s.hidden })
}

fn size_scale(size: &str) -> f64 {
    match size {
        "small" => 0.5,
        "large" => 1.0,
        _ => 0.75,
    }
}

// ---------- geometry ----------

struct Layout {
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    env: Value,
    key: String,
}

fn compute_layout(win: &WebviewWindow, size: &str) -> Option<Layout> {
    let mon = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())?;
    let scale = mon.scale_factor();
    let full_pos = *mon.position();
    let full = *mon.size();
    let wa = mon.work_area();
    let (mut wx, mut wy, mut ww, mut wh) =
        (wa.position.x, wa.position.y, wa.size.width, wa.size.height);
    if ww == 0 || wh == 0 {
        wx = full_pos.x;
        wy = full_pos.y;
        ww = full.width;
        wh = full.height;
    }
    // Never cover the whole screen: Windows would treat us as a full-screen app.
    if ww == full.width && wh == full.height {
        wh = wh.saturating_sub(1);
    }

    // Which edge holds the taskbar / Dock? (On macOS the top gap is the menu bar.)
    let gap_bottom = (full_pos.y + full.height as i32) - (wy + wh as i32);
    let gap_left = wx - full_pos.x;
    let gap_right = (full_pos.x + full.width as i32) - (wx + ww as i32);
    let gap_top = if cfg!(target_os = "macos") {
        0
    } else {
        wy - full_pos.y
    };
    let mut side = "none";
    let mut best = 0;
    for (name, gap) in [
        ("bottom", gap_bottom),
        ("left", gap_left),
        ("right", gap_right),
        ("top", gap_top),
    ] {
        if gap > best {
            best = gap;
            side = name;
        }
    }

    let cat_scale = size_scale(size);
    let w = ww as f64 / scale;
    let h = wh as f64 / scale;
    let nap_spots = match side {
        "left" => json!([{ "x": 110.0 * cat_scale + 40.0, "y": h, "jitter": 30 }]),
        "right" => json!([{ "x": w - 110.0 * cat_scale - 40.0, "y": h, "jitter": 30 }]),
        "bottom" if cfg!(target_os = "macos") => {
            json!([{ "x": w * 0.27, "y": h, "jitter": 50 }, { "x": w * 0.73, "y": h, "jitter": 50 }])
        }
        "bottom" => json!([{ "x": w - 240.0, "y": h, "jitter": 60 }]),
        _ => {
            json!([{ "x": w - 200.0, "y": h, "jitter": 80 }, { "x": 200.0, "y": h, "jitter": 80 }])
        }
    };
    let env = json!({
        "width": w, "height": h, "floorY": h, "scale": cat_scale,
        "left": 0, "right": w, "napSpots": nap_spots, "dockSide": side
    });
    Some(Layout {
        pos: PhysicalPosition::new(wx, wy),
        size: PhysicalSize::new(ww, wh),
        env,
        key: format!("{wx},{wy},{ww},{wh},{scale},{size}"),
    })
}

fn apply_layout(app: &AppHandle, state: &Arc<Mutex<Shared>>) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let size = state.lock().unwrap().settings.size.clone();
    let Some(l) = compute_layout(&win, &size) else {
        return;
    };
    let _ = win.set_position(l.pos);
    let _ = win.set_size(l.size);
    let origin = win
        .inner_position()
        .map(|p| (p.x as f64, p.y as f64))
        .unwrap_or((l.pos.x as f64, l.pos.y as f64));
    let scale = win.scale_factor().unwrap_or(1.0);
    {
        let mut s = state.lock().unwrap();
        s.origin = origin;
        s.scale = scale;
        s.env = l.env.clone();
        s.work_key = l.key;
    }
    let _ = app.emit("env", l.env);
}

// ---------- cursor polling + click-through ----------

fn spawn_poller(app: AppHandle, state: Arc<Mutex<Shared>>) {
    std::thread::spawn(move || {
        let mut last_check = Instant::now();
        let mut last_sent = (f64::NAN, f64::NAN);
        loop {
            std::thread::sleep(Duration::from_millis(33));
            let Some(win) = app.get_webview_window("main") else {
                continue;
            };

            // Screen resolution / Dock / taskbar changed? Re-fit the window.
            if last_check.elapsed() > Duration::from_secs(3) {
                last_check = Instant::now();
                let (size, key) = {
                    let s = state.lock().unwrap();
                    (s.settings.size.clone(), s.work_key.clone())
                };
                if let Some(l) = compute_layout(&win, &size) {
                    if l.key != key {
                        apply_layout(&app, &state);
                    }
                }
            }

            let Ok(pos) = win.cursor_position() else {
                continue;
            };
            // Copy what we need, then release the lock before touching the window.
            let (origin, scale, rect, dragging, paused, hidden, ignoring) = {
                let s = state.lock().unwrap();
                (
                    s.origin,
                    s.scale,
                    s.cat_rect,
                    s.dragging,
                    s.settings.paused,
                    s.settings.hidden,
                    s.ignoring,
                )
            };
            let scale = if scale > 0.0 { scale } else { 1.0 };
            let x = (pos.x - origin.0) / scale;
            let y = (pos.y - origin.1) / scale;
            let over = rect
                .map(|r| {
                    x >= r.x - 4.0
                        && x <= r.x + r.width + 4.0
                        && y >= r.y - 4.0
                        && y <= r.y + r.height + 4.0
                })
                .unwrap_or(false);
            let want_ignore = !(dragging || (over && !paused && !hidden));
            if want_ignore != ignoring && win.set_ignore_cursor_events(want_ignore).is_ok() {
                state.lock().unwrap().ignoring = want_ignore;
            }
            if (x, y) != last_sent {
                last_sent = (x, y);
                let _ = app.emit("cursor", (x, y));
            }
        }
    });
}

// ---------- commands from the page ----------

#[tauri::command]
fn get_init(state: tauri::State<'_, AppState>) -> Value {
    let s = state.0.lock().unwrap();
    json!({ "env": s.env, "settings": settings_payload(&s.settings) })
}

#[tauri::command]
fn set_cat_rect(state: tauri::State<'_, AppState>, rect: Option<Rect>) {
    state.0.lock().unwrap().cat_rect = rect;
}

#[tauri::command]
fn set_dragging(state: tauri::State<'_, AppState>, held: bool) {
    state.0.lock().unwrap().dragging = held;
}

// ---------- tray / menu bar ----------

fn update_settings(app: &AppHandle, f: impl FnOnce(&mut Settings)) -> Settings {
    let state = app.state::<AppState>().0.clone();
    let snapshot = {
        let mut s = state.lock().unwrap();
        f(&mut s.settings);
        s.settings.clone()
    };
    save_settings(app, &snapshot);
    let _ = app.emit("settings", settings_payload(&snapshot));
    snapshot
}

fn handle_menu(app: &AppHandle, id: &str, items: &MenuItems) {
    let current = app.state::<AppState>().0.lock().unwrap().settings.clone();
    match id {
        "chase" => {
            let s = update_settings(app, |s| s.chase = !current.chase);
            let _ = items.chase.set_checked(s.chase);
        }
        "pause" => {
            let s = update_settings(app, |s| s.paused = !current.paused);
            let _ = items.pause.set_checked(s.paused);
        }
        "hide" => {
            let s = update_settings(app, |s| s.hidden = !current.hidden);
            let _ = items.hide.set_checked(s.hidden);
        }
        "login" => {
            let on = !current.open_at_login;
            let auto = app.autolaunch();
            let _ = if on { auto.enable() } else { auto.disable() };
            update_settings(app, |s| s.open_at_login = on);
            let _ = items.login.set_checked(on);
        }
        "quit" => app.exit(0),
        _ => {
            if let Some(size) = id.strip_prefix("size:") {
                update_settings(app, |s| s.size = size.to_string());
                for (name, item) in &items.sizes {
                    let _ = item.set_checked(name == size);
                }
                let state = app.state::<AppState>().0.clone();
                apply_layout(app, &state);
            } else if let Some(cmd) = id.strip_prefix("cmd:") {
                if current.paused || current.hidden {
                    let s = update_settings(app, |s| {
                        s.paused = false;
                        s.hidden = false;
                    });
                    let _ = items.pause.set_checked(s.paused);
                    let _ = items.hide.set_checked(s.hidden);
                }
                let _ = app.emit("command", cmd.to_string());
            }
        }
    }
}

fn build_tray(app: &AppHandle, s: &Settings) -> tauri::Result<()> {
    let chase = CheckMenuItem::with_id(app, "chase", "Chase cursor", true, s.chase, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", "Pause", true, s.paused, None::<&str>)?;
    let hide = CheckMenuItem::with_id(app, "hide", "Hide cat", true, s.hidden, None::<&str>)?;
    let small = CheckMenuItem::with_id(
        app,
        "size:small",
        "Small",
        true,
        s.size == "small",
        None::<&str>,
    )?;
    let medium = CheckMenuItem::with_id(
        app,
        "size:medium",
        "Medium",
        true,
        s.size == "medium",
        None::<&str>,
    )?;
    let large = CheckMenuItem::with_id(
        app,
        "size:large",
        "Large",
        true,
        s.size == "large",
        None::<&str>,
    )?;
    let size_menu = Submenu::with_items(app, "Size", true, &[&small, &medium, &large])?;
    let nap = MenuItem::with_id(app, "cmd:nap", "Nap now", true, None::<&str>)?;
    let zoomies = MenuItem::with_id(app, "cmd:zoomies", "Zoomies!", true, None::<&str>)?;
    let groom = MenuItem::with_id(app, "cmd:groom", "Groom", true, None::<&str>)?;
    let scratch = MenuItem::with_id(app, "cmd:scratch", "Scratch the edge", true, None::<&str>)?;
    let hunt = MenuItem::with_id(app, "cmd:hunt", "Hunt", true, None::<&str>)?;
    let login = CheckMenuItem::with_id(
        app,
        "login",
        "Open at login",
        true,
        s.open_at_login,
        None::<&str>,
    )?;
    let title = MenuItem::with_id(app, "title", "Sleepy Cat", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Sleepy Cat", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &title, &sep1, &chase, &pause, &hide, &size_menu, &sep2, &nap, &zoomies, &groom,
            &scratch, &hunt, &sep3, &login, &quit,
        ],
    )?;

    let items = MenuItems {
        chase: chase.clone(),
        pause: pause.clone(),
        hide: hide.clone(),
        login: login.clone(),
        sizes: vec![
            ("small".into(), small.clone()),
            ("medium".into(), medium.clone()),
            ("large".into(), large.clone()),
        ],
    };

    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;

    let tray = TrayIconBuilder::with_id("sleepy-cat")
        .icon(icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip("Sleepy Cat")
        .menu(&menu)
        .on_menu_event(move |app, event| handle_menu(app, event.id().as_ref(), &items))
        .build(app)?;
    app.manage(TrayHolder(tray));
    Ok(())
}

struct TrayHolder(#[allow(dead_code)] tauri::tray::TrayIcon<Wry>);

// ---------- app ----------

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = app.emit("command", "hop");
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .manage(AppState(Arc::new(Mutex::new(Shared::default()))))
        .invoke_handler(tauri::generate_handler![
            get_init,
            set_cat_rect,
            set_dragging
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let handle = app.handle().clone();
            let state = app.state::<AppState>().0.clone();
            let (mut settings, first_run) = load_settings(&handle);
            settings.hidden = false; // always come back visible
            {
                let mut s = state.lock().unwrap();
                s.settings = settings.clone();
                s.ignoring = true;
            }
            if let Some(win) = handle.get_webview_window("main") {
                let _ = win.set_ignore_cursor_events(true);
                let _ = win.set_always_on_top(true);
            }
            apply_layout(&handle, &state);

            // The cat comes back after a restart, unless "Open at login" is unticked.
            if first_run || settings.open_at_login {
                let _ = handle.autolaunch().enable();
            }
            if first_run {
                save_settings(&handle, &settings);
            }

            build_tray(&handle, &settings)?;
            spawn_poller(handle.clone(), state);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Sleepy Cat");
}

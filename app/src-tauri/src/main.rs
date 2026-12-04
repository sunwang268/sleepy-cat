// Sleepy Cat — desktop overlay for Windows and macOS (Tauri 2).
//
// One transparent, frameless, always-on-top window covers the work area of the
// main display (everything except the taskbar / Dock), so its bottom edge is the
// floor the cat walks on. The window lets clicks fall through to whatever is
// underneath, except over the cat and its toys. A background thread polls the
// cursor (click-through + cursor events) and the other apps' windows (perches).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod nofocus;
mod windows_list;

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
    laser: bool,
    no_focus: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            chase: false,
            paused: false,
            hidden: false,
            size: "medium".into(),
            open_at_login: true,
            laser: false,
            no_focus: true,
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
    hit_rects: Vec<Rect>, // cat + toys, window CSS px
    dragging: bool,
    ignoring: bool,
    origin: (f64, f64), // window top-left, physical px
    scale: f64,         // window scale factor
    work: (f64, f64),   // window size, CSS px
    env: Value,
    work_key: String,
    own_hwnd: isize, // Windows: our HWND (0 elsewhere)
}

struct AppState(Arc<Mutex<Shared>>);

struct MenuItems {
    chase: CheckMenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
    hide: CheckMenuItem<Wry>,
    login: CheckMenuItem<Wry>,
    no_focus: CheckMenuItem<Wry>,
    lasers: Vec<CheckMenuItem<Wry>>, // tray + right-click menu
    sizes: Vec<(String, CheckMenuItem<Wry>)>,
}

struct ToyMenu(Menu<Wry>);
struct TrayHolder(#[allow(dead_code)] tauri::tray::TrayIcon<Wry>);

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
    json!({ "chase": s.chase, "paused": s.paused, "hidden": s.hidden, "laser": s.laser })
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
        s.work = (l.size.width as f64 / scale, l.size.height as f64 / scale);
        s.env = l.env.clone();
        s.work_key = l.key;
    }
    let _ = app.emit("env", l.env);
}

// ---------- other apps' windows ----------

/// Converts the raw window list to overlay CSS px and drops windows the cat
/// can't use (maximized / full-screen ones).
fn surfaces(own_hwnd: isize, origin: (f64, f64), scale: f64, work: (f64, f64)) -> Vec<Value> {
    let mut out = Vec::new();
    for r in windows_list::list(own_hwnd) {
        let (x, y, w, h) = if cfg!(target_os = "macos") {
            // Points already equal CSS px; only the overlay origin needs converting.
            (r.x - origin.0 / scale, r.y - origin.1 / scale, r.w, r.h)
        } else {
            (
                (r.x - origin.0) / scale,
                (r.y - origin.1) / scale,
                r.w / scale,
                r.h / scale,
            )
        };
        if y < 8.0 {
            continue; // top edge glued to the top of the screen: maximized
        }
        if w > work.0 * 0.95 && h > work.1 * 0.9 {
            continue;
        }
        out.push(
            json!({ "id": r.id, "x": x.round(), "y": y.round(), "w": w.round(), "h": h.round() }),
        );
    }
    out
}

// ---------- cursor polling + click-through ----------

fn spawn_poller(app: AppHandle, state: Arc<Mutex<Shared>>) {
    std::thread::spawn(move || {
        let mut last_check = Instant::now();
        let mut last_windows = Instant::now();
        let mut last_sent = (f64::NAN, f64::NAN);
        let mut last_surfaces: Vec<Value> = Vec::new();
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

            // Copy what we need, then release the lock before touching the window.
            let (
                origin,
                scale,
                work,
                rects,
                dragging,
                paused,
                hidden,
                ignoring,
                own_hwnd,
                no_focus,
            ) = {
                let s = state.lock().unwrap();
                (
                    s.origin,
                    s.scale,
                    s.work,
                    s.hit_rects.clone(),
                    s.dragging,
                    s.settings.paused,
                    s.settings.hidden,
                    s.ignoring,
                    s.own_hwnd,
                    s.settings.no_focus,
                )
            };
            let scale = if scale > 0.0 { scale } else { 1.0 };

            // Other apps' windows, ~6 times a second, sent only when something changed.
            if last_windows.elapsed() > Duration::from_millis(150) {
                last_windows = Instant::now();
                let list = surfaces(own_hwnd, origin, scale, work);
                if list != last_surfaces {
                    let _ = app.emit("surfaces", &list);
                    last_surfaces = list;
                }
            }

            let Ok(pos) = win.cursor_position() else {
                continue;
            };
            let x = (pos.x - origin.0) / scale;
            let y = (pos.y - origin.1) / scale;
            let over = rects.iter().any(|r| {
                x >= r.x - 4.0
                    && x <= r.x + r.width + 4.0
                    && y >= r.y - 4.0
                    && y <= r.y + r.height + 4.0
            });
            let want_ignore = !(dragging || (over && !paused && !hidden));
            if want_ignore != ignoring && win.set_ignore_cursor_events(want_ignore).is_ok() {
                state.lock().unwrap().ignoring = want_ignore;
                // Tauri rewrites the extended style when toggling click-through: re-apply no-activate.
                #[cfg(target_os = "windows")]
                if no_focus {
                    nofocus::apply_windows(own_hwnd);
                }
            }
            let _ = no_focus;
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
fn set_hit_rects(state: tauri::State<'_, AppState>, rects: Vec<Rect>) {
    state.0.lock().unwrap().hit_rects = rects;
}

/// v2 name, kept so an older page still works.
#[tauri::command]
fn set_cat_rect(state: tauri::State<'_, AppState>, rect: Option<Rect>) {
    state.0.lock().unwrap().hit_rects = rect.into_iter().collect();
}

#[tauri::command]
fn set_dragging(state: tauri::State<'_, AppState>, held: bool) {
    state.0.lock().unwrap().dragging = held;
}

/// Right-click on the cat: pop up the toy menu at the cursor.
#[tauri::command]
fn toy_menu(window: WebviewWindow, menu: tauri::State<'_, ToyMenu>) {
    let _ = window.popup_menu(&menu.0);
}

// ---------- menus ----------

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

fn wake_up_cat(app: &AppHandle, items: &MenuItems, current: &Settings) {
    if current.paused || current.hidden {
        let s = update_settings(app, |s| {
            s.paused = false;
            s.hidden = false;
        });
        let _ = items.pause.set_checked(s.paused);
        let _ = items.hide.set_checked(s.hidden);
    }
}

fn handle_menu(app: &AppHandle, id: &str) {
    let items = app.state::<MenuItems>();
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
        "laser" => {
            wake_up_cat(app, &items, &current);
            let s = update_settings(app, |s| s.laser = !current.laser);
            for item in &items.lasers {
                let _ = item.set_checked(s.laser);
            }
        }
        "nofocus" => {
            let s = update_settings(app, |s| s.no_focus = !current.no_focus);
            let _ = items.no_focus.set_checked(s.no_focus);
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
                wake_up_cat(app, &items, &current);
                let _ = app.emit("command", cmd.to_string());
            } else if id.starts_with("toy:") {
                wake_up_cat(app, &items, &current);
                let _ = app.emit("command", id.to_string());
            }
        }
    }
}

fn build_menus(app: &AppHandle, s: &Settings) -> tauri::Result<()> {
    let check = |id: &str, text: &str, on: bool| {
        CheckMenuItem::with_id(app, id, text, true, on, None::<&str>)
    };
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);

    // Tray / menu bar menu.
    let chase = check("chase", "Chase cursor", s.chase)?;
    let pause = check("pause", "Pause", s.paused)?;
    let hide = check("hide", "Hide cat", s.hidden)?;
    let small = check("size:small", "Small", s.size == "small")?;
    let medium = check("size:medium", "Medium", s.size == "medium")?;
    let large = check("size:large", "Large", s.size == "large")?;
    let size_menu = Submenu::with_items(app, "Size", true, &[&small, &medium, &large])?;
    let yarn = item("toy:yarn", "Drop yarn")?;
    let fish = item("toy:fish", "Drop fish")?;
    let laser = check("laser", "Laser pointer", s.laser)?;
    let clear = item("toy:clear", "Put toys away")?;
    let toys_menu = Submenu::with_items(app, "Toys", true, &[&yarn, &fish, &laser, &clear])?;
    let nap = item("cmd:nap", "Nap now")?;
    let zoomies = item("cmd:zoomies", "Zoomies!")?;
    let groom = item("cmd:groom", "Groom")?;
    let scratch = item("cmd:scratch", "Scratch the edge")?;
    let hunt = item("cmd:hunt", "Hunt")?;
    let climb = item("cmd:climb", "Climb a window")?;
    let no_focus = check("nofocus", "Don't steal focus (after restart)", s.no_focus)?;
    let login = check("login", "Open at login", s.open_at_login)?;
    let title = MenuItem::with_id(app, "title", "Sleepy Cat", false, None::<&str>)?;
    let quit = item("quit", "Quit Sleepy Cat")?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let tray_menu = Menu::with_items(
        app,
        &[
            &title, &sep1, &chase, &pause, &hide, &size_menu, &sep2, &toys_menu, &nap, &zoomies,
            &groom, &scratch, &hunt, &climb, &sep3, &no_focus, &login, &quit,
        ],
    )?;

    // Right-click-on-the-cat menu.
    let p_yarn = item("toy:yarn", "Drop yarn")?;
    let p_fish = item("toy:fish", "Drop fish")?;
    let p_laser = check("laser", "Laser pointer", s.laser)?;
    let p_clear = item("toy:clear", "Put toys away")?;
    let toy_menu = Menu::with_items(app, &[&p_yarn, &p_fish, &p_laser, &p_clear])?;

    app.manage(MenuItems {
        chase: chase.clone(),
        pause: pause.clone(),
        hide: hide.clone(),
        login: login.clone(),
        no_focus: no_focus.clone(),
        lasers: vec![laser.clone(), p_laser.clone()],
        sizes: vec![
            ("small".into(), small.clone()),
            ("medium".into(), medium.clone()),
            ("large".into(), large.clone()),
        ],
    });
    app.manage(ToyMenu(toy_menu));

    #[cfg(target_os = "macos")]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    #[cfg(not(target_os = "macos"))]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;

    let tray = TrayIconBuilder::with_id("sleepy-cat")
        .icon(icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip("Sleepy Cat")
        .menu(&tray_menu)
        .build(app)?;
    app.manage(TrayHolder(tray));

    // One handler for both menus.
    app.on_menu_event(|app, event| handle_menu(app, event.id().as_ref()));
    Ok(())
}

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
            set_hit_rects,
            set_cat_rect,
            set_dragging,
            toy_menu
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

                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = win.hwnd() {
                    let raw = hwnd.0 as isize;
                    state.lock().unwrap().own_hwnd = raw;
                    if settings.no_focus {
                        nofocus::apply_windows(raw);
                    }
                }
                #[cfg(target_os = "macos")]
                if settings.no_focus {
                    if let Ok(ns) = win.ns_window() {
                        nofocus::apply_macos(ns);
                    }
                }
            }
            apply_layout(&handle, &state);

            // The cat comes back after a restart, unless "Open at login" is unticked.
            if first_run || settings.open_at_login {
                let _ = handle.autolaunch().enable();
            }
            if first_run {
                save_settings(&handle, &settings);
            }

            build_menus(&handle, &settings)?;
            spawn_poller(handle.clone(), state);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Sleepy Cat");
}

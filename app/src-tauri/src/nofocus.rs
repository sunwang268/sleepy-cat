//! Keeps the overlay from taking keyboard focus when the cat is clicked or dragged,
//! so whatever you were typing in stays active. Raw system calls; on failure we
//! simply keep the default behavior.

/// Windows: mark the overlay as a no-activate tool window.
/// Must be re-applied after Tauri changes the window's extended style (e.g. click-through).
#[cfg(target_os = "windows")]
pub fn apply_windows(hwnd: isize) {
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: isize,
            insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_NOACTIVATE: isize = 0x0800_0000;
    const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    if hwnd == 0 {
        return;
    }
    // SAFETY: plain Win32 style calls on our own top-level window handle.
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
        if want != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
            SetWindowPos(
                hwnd,
                0,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

/// macOS: turn the overlay NSWindow into a non-activating floating panel.
/// Must run on the main thread.
#[cfg(target_os = "macos")]
pub fn apply_macos(ns_window: *mut std::ffi::c_void) {
    use std::ffi::{c_char, c_void};

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn object_setClass(obj: *mut c_void, cls: *mut c_void) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    const NON_ACTIVATING_PANEL: u64 = 1 << 7;
    const CAN_JOIN_ALL_SPACES: u64 = 1 << 0;
    const STATIONARY: u64 = 1 << 4;
    const FULL_SCREEN_AUXILIARY: u64 = 1 << 8;

    if ns_window.is_null() {
        return;
    }
    // SAFETY: standard Objective-C runtime calls on our own NSWindow, on the main thread.
    // objc_msgSend is cast to the exact prototype of each method called (required on arm64).
    unsafe {
        let panel = objc_getClass(b"NSPanel\0".as_ptr() as *const c_char);
        if panel.is_null() {
            return;
        }
        let msg: unsafe extern "C" fn() = objc_msgSend;
        let get_u64: unsafe extern "C" fn(*mut c_void, *mut c_void) -> u64 =
            std::mem::transmute(msg);
        let set_u64: unsafe extern "C" fn(*mut c_void, *mut c_void, u64) = std::mem::transmute(msg);
        let set_bool: unsafe extern "C" fn(*mut c_void, *mut c_void, i8) = std::mem::transmute(msg);
        let sel = |name: &[u8]| sel_registerName(name.as_ptr() as *const c_char);

        object_setClass(ns_window, panel);
        let style = get_u64(ns_window, sel(b"styleMask\0"));
        set_u64(
            ns_window,
            sel(b"setStyleMask:\0"),
            style | NON_ACTIVATING_PANEL,
        );
        set_bool(ns_window, sel(b"setFloatingPanel:\0"), 1);
        set_bool(ns_window, sel(b"setHidesOnDeactivate:\0"), 0);
        set_bool(ns_window, sel(b"setBecomesKeyOnlyIfNeeded:\0"), 1);
        set_u64(
            ns_window,
            sel(b"setCollectionBehavior:\0"),
            CAN_JOIN_ALL_SPACES | STATIONARY | FULL_SCREEN_AUXILIARY,
        );
    }
}
